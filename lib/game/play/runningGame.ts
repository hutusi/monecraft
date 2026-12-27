import { createAudioDirector, type AudioDirector, type AudioSettings } from "@/lib/game/audio/audioDirector";
import { AUTOSAVE_INTERVAL_MS } from "@/lib/game/config";
import type { GameEngine } from "@/lib/game/engine/GameEngine";
import type { AttributedGameEvent } from "@/lib/game/engine/state";
import { createInputController, type InputController } from "@/lib/game/input/inputController";
import { createTouchInputController, type TouchControlsApi } from "@/lib/game/input/touchInputController";
import { resolveTouchEnabled, type TouchControlsMode } from "@/lib/game/input/touchSettings";
import { getSkinPreset, type SkinId } from "@/lib/game/playerSkins";
import { DIMENSION_PROFILES } from "@/lib/game/render/dimensionProfiles";
import { GameRenderer } from "@/lib/game/render/GameRenderer";
import { createMinimapRenderer, type MinimapRenderer } from "@/lib/game/render/minimap";
import type { NetworkSession } from "@/lib/net/NetworkSession";
import { eventFeedback } from "./eventFeedback";
import { startFrameLoop, type Crash } from "./frameLoop";
import type { WorldPersistence } from "./persistence";
import { createScreenWatch } from "./screenWatch";
import type { Toaster } from "./toaster";

/** The player's own preferences, as they were when the game started; the setters below follow changes. */
export type PlaySettings = { audio: AudioSettings; touchMode: TouchControlsMode; skinId: SkinId };

/** What the page around the canvas has to know. */
export type PlayCallbacks = {
  onLockChange: (locked: boolean) => void;
  /** The on-screen controls to draw, or null while keyboard and mouse drive play. */
  onTouchControls: (controls: TouchControlsApi | null) => void;
  /** The browser took the WebGL context away (GPU reset, too many tabs), or gave it back. */
  onGraphicsLost: (lost: boolean) => void;
  /** There is something to look at: a frame, or a reason why there won't be one. */
  onFirstFrame: () => void;
  onCrash: (crash: Crash) => void;
};

/** An engine on screen: its renderer, sound, input, autosave and frame loop, started and stopped as one. */
export type RunningGame = {
  /** The controller in charge. Changing the touch mode replaces it, so ask each time instead of keeping it. */
  readonly input: InputController;
  setAudio(settings: AudioSettings): void;
  setSkin(id: SkinId): void;
  setTouchMode(mode: TouchControlsMode): void;
  stop(): void;
};

// Debug/test handle: lets the browser console and the Playwright E2E suite
// inspect the live simulation (single-player client game — nothing to protect).
declare global {
  interface Window {
    __monecraft?: { engine: GameEngine; renderer: GameRenderer; readonly input: InputController; audio: AudioDirector; net?: NetworkSession };
  }
}

export function startGame(args: {
  engine: GameEngine;
  /** The connected session `engine` belongs to, or null in single-player. */
  online: NetworkSession | null;
  canvasParent: HTMLElement;
  /** Mounts on its own schedule, so it is looked up until it is there. */
  minimapParent: () => HTMLElement | null;
  persistence: WorldPersistence;
  say: Toaster["show"];
  settings: PlaySettings;
  callbacks: PlayCallbacks;
}): { ok: true; game: RunningGame } | { ok: false; error: string } {
  const { engine, online, persistence, say, settings, callbacks } = args;

  // Built for the engine's dimension (sky, fog, light floor). Travel starts a new
  // game with a new engine, so the pairing can never go stale.
  const created = GameRenderer.create(args.canvasParent, DIMENSION_PROFILES[engine.state.dimension]);
  if (!created.ok) return created;
  const { renderer } = created;
  const setSkin = (id: SkinId) => renderer.setPlayerSkin(getSkinPreset(id).palette);
  setSkin(settings.skinId); // before the first frame, so none can show the default palette
  if (online) renderer.remotePlayerInfo = (id) => ({ name: online.playerName(id), skinId: null });

  const audio = createAudioDirector();
  audio.setSettings(settings.audio);

  // --- Input ---
  const onLockChange = (locked: boolean) => {
    // Engaging play is itself a user gesture (pointer-lock click / tap) — a
    // safe unlock point, and it re-resumes a context the browser suspended.
    if (locked) audio.unlock();
    callbacks.onLockChange(locked);
  };
  const takeControl = (mode: TouchControlsMode): InputController => {
    const touch = resolveTouchEnabled(mode) ? createTouchInputController({ engine, onLockChange }) : null;
    callbacks.onTouchControls(touch?.controls ?? null);
    return touch ?? createInputController({ canvas: renderer.domElement, engine, onResize: () => renderer.handleResize(), onLockChange });
  };
  let input = takeControl(settings.touchMode);

  // --- Browser events; one abort takes them all down ---
  const listeners = new AbortController();
  const { signal } = listeners;
  const canvas = renderer.domElement;
  // The touch controller is DOM-free, so resize and rotation are covered here.
  // Unconditional (a second handleResize is harmless on desktop), so that
  // swapping controllers mid-game never leaves the page without one.
  for (const change of ["resize", "orientationchange"]) window.addEventListener(change, () => renderer.handleResize(), { signal });

  // Three.js rebuilds itself when the browser gives the context back. Until
  // then the player can't see, so stop the world rather than let them die blind.
  canvas.addEventListener(
    "webglcontextlost",
    () => {
      callbacks.onGraphicsLost(true);
      input.release();
      engine.dispatch({ type: "pause" });
    },
    { signal }
  );
  canvas.addEventListener("webglcontextrestored", () => callbacks.onGraphicsLost(false), { signal });

  // Autoplay policy: the AudioContext may only start inside a user gesture.
  // pointerdown matters on touch: touch-action none can suppress the
  // synthetic mousedown the desktop path relies on.
  for (const gesture of ["mousedown", "keydown", "pointerdown"]) document.addEventListener(gesture, () => audio.unlock(), { signal });

  // --- Saving ---
  const autosave = window.setInterval(() => persistence.save(engine), AUTOSAVE_INTERVAL_MS);
  // The unload flush rides beforeunload + visibilitychange(hidden) +
  // pagehide. flushWrite starts the put synchronously on the warm connection
  // and commits it explicitly (a same-tab reload's boot read then queues
  // behind it). beforeunload matters: it fires before the navigation commits,
  // so its transaction has the most teardown headroom — measured in headless
  // Chromium, the visibilitychange/pagehide flushes alone lose the commit
  // race a large fraction of reloads. Its cost is back/forward-cache
  // eligibility in Firefox/Safari — save durability wins. The other two
  // cover mobile app-switch/close, where beforeunload never fired reliably.
  const flush = () => persistence.flush(engine);
  window.addEventListener("beforeunload", flush, { signal });
  window.addEventListener("pagehide", flush, { signal });
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush(), { signal });

  window.__monecraft = {
    engine,
    renderer,
    get input() {
      return input;
    },
    audio,
    net: online ?? undefined
  };

  // --- Frames ---
  const present = (event: AttributedGameEvent) => {
    const feedback = eventFeedback(event, online);
    if (feedback.clearKeys) input.clearKeys();
    if (feedback.swing) renderer.triggerSwing();
    // Hardcore permadeath is permanent — persist it now so closing the tab right
    // after death still reloads the dead world spectating (not a fresh run).
    if (event.type === "gameOver") persistence.saveQuietly(engine);
    // Swap-on-travel: the save flips the player into the other dimension, and the
    // remount boots a new engine there. Online the session swaps engines instead.
    if (event.type === "dimensionTravel") persistence.travel(engine, event.target, event.anchor);
    if (feedback.toast !== undefined) say(feedback.toast, feedback.toastMs);
    renderer.handleEvent(event, engine.state);
    audio.handleEvent(event);
  };

  // The pause command knows the same screens, so losing the lock to one of them
  // doesn't open the menu on top.
  const watchScreens = createScreenWatch(() => {
    input.clearKeys();
    input.release();
  });

  let minimap: MinimapRenderer | null = null;
  const draw = (nowMs: number, seconds: number) => {
    watchScreens(engine.state);
    if (!minimap) {
      const parent = args.minimapParent();
      if (parent) minimap = createMinimapRenderer(parent);
    }
    minimap?.sync(engine.state, nowMs);
    renderer.sync(engine.state, nowMs);
    audio.sync(engine.state, seconds);
    renderer.render();
  };

  const loop = startFrameLoop({
    engine,
    online,
    input: () => input.input,
    present,
    draw,
    onFirstFrame: callbacks.onFirstFrame,
    onCrash(crash) {
      // The page is about to take the canvas away, which stops this game and with it
      // makes a last save. A world caught half-way through a change must not be in it.
      if (crash.rewinds) persistence.hold();
      callbacks.onCrash(crash);
      callbacks.onFirstFrame();
    }
  });

  return {
    ok: true,
    game: {
      get input() {
        return input;
      },
      setAudio: (next) => audio.setSettings(next),
      setSkin,
      setTouchMode(mode) {
        if (resolveTouchEnabled(mode) === "controls" in input) return; // already the right kind
        // Releasing drops back to "tap/double-click to play", which is also
        // the honest thing to show after a change of input method.
        input.release();
        input.dispose();
        input = takeControl(mode);
      },
      stop() {
        // Saves, so progress survives an unmount that fires no page event: leaving
        // for the menu, or a dev Fast Refresh. The write is queued, and the read
        // of a game started after this one is ordered behind it.
        persistence.close(engine);
        // The session is not closed here: travel starts a new game around the SAME
        // live socket. GameShell closes it when the screen is left; MinecraftGame,
        // when the game has stopped for good.
        delete window.__monecraft;
        loop.stop();
        window.clearInterval(autosave);
        listeners.abort();
        callbacks.onGraphicsLost(false);
        minimap?.dispose();
        audio.dispose();
        input.release();
        input.dispose();
        callbacks.onTouchControls(null);
        renderer.dispose();
      }
    }
  };
}
