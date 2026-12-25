"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createAudioDirector, DEFAULT_AUDIO_SETTINGS, type AudioDirector, type AudioSettings } from "@/lib/game/audio/audioDirector";
import { readAudioSettings, writeAudioSettings } from "@/lib/game/audio/settings";
import { AUTOSAVE_INTERVAL_MS, HOTBAR_SLOTS, MAX_HUNGER, MAX_HEARTS, MAX_OXYGEN } from "@/lib/game/config";
import { eventsFor } from "@/lib/game/engine/eventScope";
import { GameEngine } from "@/lib/game/engine/GameEngine";
import type { GameSnapshot } from "@/lib/game/engine/state";
import { createAccumulator } from "@/lib/game/engine/tickDriver";
import { createInputController, type InputController } from "@/lib/game/input/inputController";
import { createTouchInputController, type TouchControlsApi } from "@/lib/game/input/touchInputController";
import { DEFAULT_TOUCH_SETTINGS, readTouchSettings, resolveTouchEnabled, writeTouchSettings, type TouchSettings } from "@/lib/game/input/touchSettings";
import * as inv from "@/lib/game/inventory";
import { getSkinPreset, type SkinId } from "@/lib/game/playerSkins";
import { type Profile, setProfileSkin } from "@/lib/game/profiles";
import { createEmptyArmorEquipment, createInitialInventory } from "@/lib/game/items";
import { eventFeedback } from "@/lib/game/play/eventFeedback";
import { createWorldPersistence } from "@/lib/game/play/persistence";
import { createToaster } from "@/lib/game/play/toaster";
import { RECIPES } from "@/lib/game/recipes";
import { DIMENSION_PROFILES } from "@/lib/game/render/dimensionProfiles";
import { GameRenderer } from "@/lib/game/render/GameRenderer";
import { createMinimapRenderer, type MinimapRenderer } from "@/lib/game/render/minimap";
import type { ArmorSlot, EnchantmentId, Recipe, SaveData } from "@/lib/game/types";
import type { GameMode } from "@/lib/game/gameModes";
import type { Difficulty } from "@/lib/game/difficulties";
import type { WorldMeta } from "@/lib/game/worlds";
import type { NetworkSession } from "@/lib/net/NetworkSession";

/**
 * Thin React shell around the headless GameEngine and the GameRenderer.
 *
 * The engine is created in the canvas mount's callback ref (commit phase) and
 * held in React state; the UI reads it through useSyncExternalStore snapshots
 * and sends intents back as engine commands. The effect below owns everything
 * with a lifecycle: renderer, input listeners, the rAF loop, and autosave.
 */

// Pre-mount snapshot (also the SSR snapshot): the starter loadout at full stats.
const PRE_MOUNT_SNAPSHOT: GameSnapshot = {
  api: null,
  inventory: createInitialInventory(),
  equippedArmor: createEmptyArmorEquipment(),
  selectedSlot: 0,
  gameMode: "survival",
  difficulty: "normal",
  hardcore: false,
  gameOver: false,
  isFlying: false,
  hearts: MAX_HEARTS,
  hunger: MAX_HUNGER,
  oxygen: MAX_OXYGEN,
  daylightPercent: 100,
  passiveCount: 0,
  hostileCount: 0,
  respawnSeconds: 0,
  inventoryOpen: false,
  advancementsOpen: false,
  advancementsUnlocked: 0,
  paused: false,
  debugOpen: false,
  debug: null,
  cameraMode: "first",
  armorPoints: 0,
  capsActive: false,
  sleeping: false,
  craftingStation: null,
  activeVillagerProfession: null,
  container: null,
  boss: null,
  treasure: null,
  victory: false,
  activeEffects: [],
  xpLevel: 0,
  xpProgress: 0
};

const noopSubscribe = () => () => {};

type GameContext = { engine: GameEngine; node: HTMLDivElement };

// Debug/test handle: lets the browser console and the Playwright E2E suite
// inspect the live simulation (single-player client game — nothing to protect).
declare global {
  interface Window {
    __monecraft?: { engine: GameEngine; renderer: GameRenderer; input: InputController; audio: AudioDirector; net?: NetworkSession };
  }
}

/**
 * One mounted game = one world played by one profile. The owning shell remounts
 * this hook (via a React `key` on the world id) to switch worlds, so the
 * per-world save key and the profile are fixed for the hook's lifetime.
 */
export type UseMinecraftGameOptions = {
  world: WorldMeta;
  profile: Profile;
  /**
   * The world's SaveData preloaded by the shell (WorldSaveGate) so the engine
   * boot in the mount callback stays synchronous. Null = fresh world from seed.
   */
  initialSave: SaveData | null;
  /**
   * A connected multiplayer session: its replica engine is mounted instead of
   * constructing one, dispatch routes through it (GameEngine.routeDispatch),
   * local persistence is skipped (the server owns the world), and its
   * pose stream flushes each frame. Absent = classic offline single-player.
   */
  online?: NetworkSession;
  /** Re-read this world from disk by forcing a fresh mount (used by Load/Reset). */
  onReloadWorld: () => void;
  /** Called once there is something to look at: the first frame, or an error panel instead of one. */
  onFirstFrame: () => void;
};

export function useMinecraftGame(opts: UseMinecraftGameOptions) {
  // The shell keys the game by world, session and dimension, so what this mount
  // was given first is what it plays: later renders can't change the world under it.
  const [mount] = useState(opts);
  const { world, online = null } = mount;
  const [ctx, setCtx] = useState<GameContext | null>(null);
  const [locked, setLocked] = useState(false);
  const [toast, setToast] = useState("");
  const [toaster] = useState(() => createToaster(setToast));
  const [persistence] = useState(() =>
    createWorldPersistence({
      worldId: world.id,
      cloudId: world.cloudId,
      serverOwned: online !== null,
      say: toaster.show,
      remount: mount.onReloadWorld
    })
  );
  const [rendererError, setRendererError] = useState<string | null>(null);
  /** Set when an error stopped the game loop; `rewinds` = the state in memory is not to be saved. */
  const [crash, setCrash] = useState<{ rewinds: boolean } | null>(null);
  /** True while the browser has taken the WebGL context away (GPU reset, too many tabs). */
  const [graphicsLost, setGraphicsLost] = useState(false);
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(DEFAULT_AUDIO_SETTINGS);
  // The live input controller — a ref (not a closure capture) so the rAF loop
  // and event drain always act on the current one, which lets a touch/desktop
  // controller swap happen without tearing down the whole renderer effect.
  const inputRef = useRef<InputController | null>(null);
  const [touchSettings, setTouchSettings] = useState<TouchSettings>(DEFAULT_TOUCH_SETTINGS);
  const touchSettingsRef = useRef(touchSettings);
  /** Non-null exactly while a touch controller drives play (the overlay's api). */
  const [touchControls, setTouchControls] = useState<TouchControlsApi | null>(null);
  const minimapNodeRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<AudioDirector | null>(null);
  // The rAF effect must not re-run on volume tweaks — it reads through a ref.
  const audioSettingsRef = useRef(audioSettings);
  const [skinId, setSkinId] = useState<SkinId>(opts.profile.skinId);
  const skinIdRef = useRef(skinId);
  const rendererRef = useRef<GameRenderer | null>(null);

  // Audio is a global preference loaded after mount: render never touches
  // localStorage (SSR), and the setState hops a microtask like the
  // renderer-error report. This effect runs before the renderer effect (ctx is
  // set by a callback ref in a later commit), so the ref is populated by the
  // time either exists. The skin is per-profile and comes in via opts, not here.
  useEffect(() => {
    const stored = readAudioSettings();
    audioSettingsRef.current = stored;
    audioRef.current?.setSettings(stored);
    queueMicrotask(() => setAudioSettings(stored));
  }, []);

  // Same deal as audio: a global preference read after mount, through a ref so
  // the renderer effect (which builds the controller) needs no dependency.
  useEffect(() => {
    const stored = readTouchSettings();
    touchSettingsRef.current = stored;
    queueMicrotask(() => setTouchSettings(stored));
  }, []);

  /**
   * Hot-swaps the live input controller when the resolved touch mode flips —
   * no renderer teardown: the rAF loop and event drain read through inputRef.
   * Drops back to the "tap/double-click to play" gate (setLocked false via
   * release), which is also the honest UX for an input-method change.
   */
  const swapController = useCallback(() => {
    const renderer = rendererRef.current;
    const audio = audioRef.current;
    const engine = ctx?.engine;
    const current = inputRef.current;
    if (!renderer || !audio || !engine || !current) return;
    const enabled = resolveTouchEnabled(touchSettingsRef.current.mode);
    if (enabled === "controls" in current) return; // already the right kind
    current.release();
    current.dispose();
    const onLockChange = (isLocked: boolean) => {
      if (isLocked) audio.unlock();
      setLocked(isLocked);
    };
    const touchInput = enabled ? createTouchInputController({ engine, onLockChange }) : null;
    const next: InputController =
      touchInput ?? createInputController({ canvas: renderer.domElement, engine, onResize: () => renderer.handleResize(), onLockChange });
    inputRef.current = next;
    setTouchControls(touchInput?.controls ?? null);
    if (window.__monecraft) window.__monecraft.input = next;
  }, [ctx]);

  const updateTouchSettings = useCallback(
    (partial: Partial<TouchSettings>) => {
      const next = { ...touchSettingsRef.current, ...partial };
      touchSettingsRef.current = next;
      setTouchSettings(next);
      writeTouchSettings(next);
      swapController();
    },
    [swapController]
  );

  const updateAudioSettings = useCallback((partial: Partial<AudioSettings>) => {
    const next = { ...audioSettingsRef.current, ...partial };
    audioSettingsRef.current = next;
    setAudioSettings(next);
    writeAudioSettings(next);
    audioRef.current?.setSettings(next);
  }, []);

  const updateSkin = useCallback(
    (id: SkinId) => {
      skinIdRef.current = id;
      setSkinId(id);
      setProfileSkin(opts.profile.id, id);
      rendererRef.current?.setPlayerSkin(getSkinPreset(id).palette);
    },
    [opts.profile.id]
  );

  // Callback ref: the engine boots as soon as the canvas mount exists. A ref
  // callback runs during commit, where side effects and setState are legal.
  const attachMount = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) {
        setCtx(null);
        return;
      }
      // Online: the session already holds the synced replica engine. Offline: a
      // saved blob carries its own seed + type + mode + difficulty (engine
      // prefers them); a fresh world boots from the world's stored values. The
      // blob was preloaded by the shell — IndexedDB reads are async, so they
      // can't happen here in the commit-phase callback.
      setCtx({
        engine:
          mount.online?.engine ??
          new GameEngine({
            save: mount.initialSave,
            seed: mount.world.seed,
            worldType: mount.world.worldType,
            gameMode: mount.world.gameMode,
            difficulty: mount.world.difficulty,
            hardcore: mount.world.hardcore
          }),
        node
      });
    },
    [mount]
  );

  // The minimap container mounts independently of the canvas; the rAF loop
  // below picks it up lazily once both exist.
  const attachMinimap = useCallback((node: HTMLDivElement | null) => {
    minimapNodeRef.current = node;
  }, []);

  const engine = ctx?.engine ?? null;
  const subscribe = useMemo(() => engine?.subscribe ?? noopSubscribe, [engine]);
  const getSnapshot = useMemo(() => engine?.getSnapshot ?? (() => PRE_MOUNT_SNAPSHOT), [engine]);
  const getServerSnapshot = useCallback(() => PRE_MOUNT_SNAPSHOT, []);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!ctx) return;
    const { engine: gameEngine, node } = ctx;

    // The renderer is built for the engine's dimension (sky, fog, light floor);
    // swap-on-travel remounts both together, so the pairing can never go stale.
    const created = GameRenderer.create(node, DIMENSION_PROFILES[gameEngine.state.dimension]);
    if (!created.ok) {
      // Microtask: reporting an init failure from inside the effect body
      // would count as a cascading synchronous setState.
      queueMicrotask(() => {
        setRendererError(created.error);
        mount.onFirstFrame();
      });
      return;
    }
    const renderer = created.renderer;
    rendererRef.current = renderer;
    // Before the first rAF, so no frame can ever show the default palette.
    renderer.setPlayerSkin(getSkinPreset(skinIdRef.current).palette);
    if (online) renderer.remotePlayerInfo = (id) => ({ name: online.playerName(id), skinId: null });

    const audio = createAudioDirector();
    audio.setSettings(audioSettingsRef.current);
    audioRef.current = audio;
    const onLockChange = (isLocked: boolean) => {
      // Engaging play is itself a user gesture (pointer-lock click / tap) — a
      // safe unlock point, and it re-resumes a context the browser suspended.
      if (isLocked) audio.unlock();
      setLocked(isLocked);
    };
    const touchEnabled = resolveTouchEnabled(touchSettingsRef.current.mode);
    const touchInput = touchEnabled ? createTouchInputController({ engine: gameEngine, onLockChange }) : null;
    const input: InputController =
      touchInput ?? createInputController({ canvas: renderer.domElement, engine: gameEngine, onResize: () => renderer.handleResize(), onLockChange });
    inputRef.current = input;
    queueMicrotask(() => setTouchControls(touchInput?.controls ?? null));
    // Everything below must reach the controller through the ref, never the
    // `input` closure — after a hot swap the closure points at a disposed one.
    const liveInput = () => inputRef.current ?? input;
    // The touch controller is DOM-free, so the shell covers resize + rotation.
    // Registered unconditionally (a redundant handleResize is idempotent on
    // desktop) so a mid-game controller hot-swap never orphans the listeners.
    const onViewportChange = () => renderer.handleResize();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);

    // Three.js rebuilds itself when the browser gives the context back. Until
    // then the player can't see, so stop the world rather than let them die blind.
    const canvas = renderer.domElement;
    const onContextLost = () => {
      setGraphicsLost(true);
      liveInput().release();
      gameEngine.dispatch({ type: "pause" });
    };
    const onContextRestored = () => setGraphicsLost(false);
    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);

    // Autoplay policy: the AudioContext may only start inside a user gesture.
    // pointerdown matters on touch: touch-action none can suppress the
    // synthetic mousedown the desktop path relies on.
    const unlockAudio = () => audio.unlock();
    document.addEventListener("mousedown", unlockAudio);
    document.addEventListener("keydown", unlockAudio);
    document.addEventListener("pointerdown", unlockAudio);

    const autoSaveId = window.setInterval(() => persistence.save(gameEngine), AUTOSAVE_INTERVAL_MS);
    // The unload flush rides beforeunload + visibilitychange(hidden) +
    // pagehide. flushWrite starts the put synchronously on the warm connection
    // and commits it explicitly (a same-tab reload's boot read then queues
    // behind it). beforeunload matters: it fires before the navigation commits,
    // so its transaction has the most teardown headroom — measured in headless
    // Chromium, the visibilitychange/pagehide flushes alone lose the commit
    // race a large fraction of reloads. Its cost is back/forward-cache
    // eligibility in Firefox/Safari — save durability wins. The other two
    // cover mobile app-switch/close, where beforeunload never fired reliably.
    // Silent: a tab switch shouldn't toast "Saved".
    const flushSave = () => persistence.flush(gameEngine);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushSave();
    };
    window.addEventListener("beforeunload", flushSave);
    window.addEventListener("pagehide", flushSave);
    document.addEventListener("visibilitychange", onVisibilityChange);

    window.__monecraft = { engine: gameEngine, renderer, input: liveInput(), audio, net: online ?? undefined };

    let minimap: MinimapRenderer | null = null;
    let animationFrame = 0;
    let firstFrame = true;
    /** True while the engine is mid-step, when an error may leave it half-updated. */
    let simulating = false;
    // Catch-up stepping (createAccumulator): bounded substeps keep sim time
    // tracking wall time on slow frames — see lib/game/engine/tickDriver.ts.
    const accumulator = createAccumulator({ startMs: performance.now() });
    const frame = () => {
      const now = performance.now();
      simulating = true;
      const frameSeconds = accumulator.advance(now, (dt) => gameEngine.step(dt, liveInput().input));

      // Online: replicated server events (mob deaths, other players' block
      // edits, …) join the local drain so toasts/audio/particles treat them
      // exactly like local ones.
      const local = gameEngine.consumeEvents();
      const events = online ? eventsFor(online.playerId, [...local, ...online.drainEvents()]) : local;
      simulating = false;
      for (const event of events) {
        const feedback = eventFeedback(event, online);
        if (feedback.clearKeys) liveInput().clearKeys();
        if (feedback.freeCursor) liveInput().release();
        if (feedback.swing) renderer.triggerSwing();
        // Hardcore permadeath is permanent — persist it now so closing the tab right
        // after death still reloads the dead world spectating (not a fresh run).
        if (event.type === "gameOver") persistence.saveQuietly(gameEngine);
        // Swap-on-travel: the save flips the player into the other dimension, and the
        // remount reboots the engine there. Online the session swaps engines instead.
        if (event.type === "dimensionTravel") persistence.travel(gameEngine, event.target, event.anchor);
        if (feedback.toast !== undefined) toaster.show(feedback.toast, feedback.toastMs);
        renderer.handleEvent(event, gameEngine.state);
        audio.handleEvent(event);
      }

      online?.afterFrame(now);
      if (!minimap && minimapNodeRef.current) minimap = createMinimapRenderer(minimapNodeRef.current);
      minimap?.sync(gameEngine.state, now);
      renderer.sync(gameEngine.state, now);
      audio.sync(gameEngine.state, frameSeconds);
      renderer.render();
      if (firstFrame) {
        firstFrame = false;
        mount.onFirstFrame();
      }
    };
    /**
     * An error ends the loop: repeating it 60 times a second helps nobody. If it
     * came from drawing or sound, the world itself is fine and the teardown below
     * saves it as usual. If it came from the simulation, the world may be half-way
     * through a change, so the last save must stand: hold back every write that
     * follows (teardown, autosave, page close).
     */
    const stop = (error: unknown) => {
      console.error("the game loop stopped:", error);
      let intact = !simulating;
      try {
        if (intact) gameEngine.serialize();
      } catch {
        intact = false;
      }
      if (!intact) persistence.hold();
      setCrash({ rewinds: !intact });
      mount.onFirstFrame();
    };
    const clock = () => {
      try {
        frame();
      } catch (error) {
        stop(error);
        return;
      }
      animationFrame = requestAnimationFrame(clock);
    };
    animationFrame = requestAnimationFrame(clock);

    return () => {
      // Persist on teardown so progress survives an unmount that fires no
      // page-lifecycle event — most importantly dev Fast Refresh, which remounts
      // the component (losing everything since the last 15s autosave) without a
      // page reload. The write is enqueued, and the remount's gate read is
      // ordered after it by the save store. Load, Reset and travel hold it back:
      // they have already settled what is on disk.
      persistence.close(gameEngine);
      toaster.dispose();
      // The session is NOT disposed here: GameShell owns it (it created it),
      // because online dimension travel remounts this hook around the SAME
      // live socket — disposing on unmount would kill the connection mid-swap.
      // The shell disposes when the screen is left; MinecraftGame, when the
      // game has stopped for good.
      delete window.__monecraft;
      rendererRef.current = null;
      minimap?.dispose();
      cancelAnimationFrame(animationFrame);
      window.clearInterval(autoSaveId);
      window.removeEventListener("beforeunload", flushSave);
      window.removeEventListener("pagehide", flushSave);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("mousedown", unlockAudio);
      document.removeEventListener("keydown", unlockAudio);
      document.removeEventListener("pointerdown", unlockAudio);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      setGraphicsLost(false);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
      audioRef.current = null;
      audio.dispose();
      liveInput().release();
      liveInput().dispose();
      inputRef.current = null;
      setTouchControls(null);
      renderer.dispose();
    };
  }, [ctx, mount, online, persistence, toaster]);

  // Re-entering play goes through the controller's engage() — pointer lock on
  // desktop (which can legitimately reject, e.g. Chrome's cooldown right after
  // Escape; the player just clicks the canvas again), a virtual flag on touch.
  const engageControls = useCallback(() => {
    inputRef.current?.engage();
  }, []);

  return {
    attachMount,
    attachMinimap,
    locked,
    rendererError,
    crash,
    graphicsLost,
    gameMode: snapshot.gameMode,
    difficulty: snapshot.difficulty,
    hardcore: snapshot.hardcore,
    gameOver: snapshot.gameOver,
    giveCreativeItem: (itemId: string) => engine?.dispatch({ type: "creativeGiveItem", itemId }),
    setGameMode: (mode: GameMode) => engine?.dispatch({ type: "setGameMode", mode }),
    setDifficulty: (difficulty: Difficulty) => engine?.dispatch({ type: "setDifficulty", difficulty }),
    selectedSlot: snapshot.selectedSlot,
    setSelectedSlot: (index: number) => engine?.dispatch({ type: "selectSlot", index }),
    capsActive: snapshot.capsActive,
    inventoryOpen: snapshot.inventoryOpen,
    advancementsOpen: snapshot.advancementsOpen,
    // Pulled live from the engine on render (the panel only mounts while open), so
    // play never churns the snapshot with stat values the HUD doesn't show.
    advancementState: () => snapshot.api?.advancementState() ?? { stats: [], unlocked: [] },
    toggleAdvancements: () => engine?.dispatch({ type: "toggleAdvancements" }),
    // Touch play: non-null exactly while the touch controller drives input.
    touchControls,
    engageControls,
    isFlying: snapshot.isFlying,
    pauseNow: () => {
      // Order matters: release() alone must not auto-pause (that chain is
      // desktop pointer-lock-loss behavior), so the explicit dispatch follows.
      inputRef.current?.release();
      engine?.dispatch({ type: "pause" });
    },
    toggleInventory: () => {
      // Mirrors KeyI's DOM-side behavior: drop held intents and leave gameplay
      // capture before the panel opens (both are idempotent no-ops on close).
      inputRef.current?.clearKeys();
      inputRef.current?.release();
      engine?.dispatch({ type: "toggleInventory" });
    },
    toggleCameraView: () => engine?.dispatch({ type: "toggleCameraView" }),
    clearControlKeys: () => inputRef.current?.clearKeys(),
    touchMode: touchSettings.mode,
    updateTouchSettings,
    unstuckNow: () => engine?.dispatch({ type: "unstuck" }),
    inventory: snapshot.inventory,
    equippedArmor: snapshot.equippedArmor,
    armorPoints: snapshot.armorPoints,
    hearts: snapshot.hearts,
    hunger: snapshot.hunger,
    oxygen: snapshot.oxygen,
    daylightPercent: snapshot.daylightPercent,
    passiveCount: snapshot.passiveCount,
    hostileCount: snapshot.hostileCount,
    respawnSeconds: snapshot.respawnSeconds,
    paused: snapshot.paused,
    sleeping: snapshot.sleeping,
    craftingStation: snapshot.craftingStation,
    activeVillagerProfession: snapshot.activeVillagerProfession,
    container: snapshot.container,
    boss: snapshot.boss,
    treasure: snapshot.treasure,
    victory: snapshot.victory,
    activeEffects: snapshot.activeEffects,
    xpLevel: snapshot.xpLevel,
    xpProgress: snapshot.xpProgress,
    debugOpen: snapshot.debugOpen,
    debug: snapshot.debug,
    saveMessage: toast,
    audioSettings,
    updateAudioSettings,
    skinId,
    updateSkin,
    hotbarSlots: HOTBAR_SLOTS,
    recipes: RECIPES,
    maxHearts: MAX_HEARTS,
    maxHunger: MAX_HUNGER,
    maxOxygen: MAX_OXYGEN,
    canCraft: (recipe: Recipe) => inv.canCraft(snapshot.inventory, recipe),
    craft: (recipe: Recipe) => engine?.dispatch({ type: "craft", recipeId: recipe.id }),
    enchant: (id: EnchantmentId) => engine?.dispatch({ type: "enchant", enchant: id }),
    anvilCombine: () => engine?.dispatch({ type: "anvilCombine" }),
    anvilRepair: () => engine?.dispatch({ type: "anvilRepair" }),
    anvilRename: (name: string) => engine?.dispatch({ type: "anvilRename", name }),
    grindstoneStrip: () => engine?.dispatch({ type: "grindstoneStrip" }),
    swapInventorySlots: (from: number, to: number) => engine?.dispatch({ type: "swapSlots", from, to }),
    moveStack: (from: number, to: number) => engine?.dispatch({ type: "moveStack", from, to }),
    toggleEquipArmor: (index: number) => engine?.dispatch({ type: "toggleEquipArmor", index }),
    unequipArmor: (slot: ArmorSlot) => engine?.dispatch({ type: "unequipArmor", slot }),
    resumeNow: () => {
      engine?.dispatch({ type: "resume" });
      engageControls();
    },
    respawnNow: () => engine?.dispatch({ type: "respawn" }),
    dismissVictory: () => engine?.dispatch({ type: "dismissVictory" }),
    saveNow: () => {
      if (online) toaster.show("The server saves online worlds");
      else if (engine) persistence.save(engine);
    },
    loadNow: persistence.load,
    resetNow: persistence.reset,
    /** For leaving a world that is being deleted: the teardown save would bring it back. */
    suppressUnmountSave: persistence.hold
  };
}
