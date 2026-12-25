"use client";

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AudioSettings } from "@/lib/game/audio/audioDirector";
import { readAudioSettings, writeAudioSettings } from "@/lib/game/audio/settings";
import { MAX_HUNGER, MAX_HEARTS, MAX_OXYGEN } from "@/lib/game/config";
import { GameEngine } from "@/lib/game/engine/GameEngine";
import type { GameSnapshot } from "@/lib/game/engine/state";
import type { TouchControlsApi } from "@/lib/game/input/touchInputController";
import { readTouchSettings, writeTouchSettings, type TouchControlsMode } from "@/lib/game/input/touchSettings";
import type { SkinId } from "@/lib/game/playerSkins";
import { type Profile, setProfileSkin } from "@/lib/game/profiles";
import { createEmptyArmorEquipment, createInitialInventory } from "@/lib/game/items";
import type { Crash } from "@/lib/game/play/frameLoop";
import { createGameActions } from "@/lib/game/play/gameActions";
import { createWorldPersistence } from "@/lib/game/play/persistence";
import { startGame, type RunningGame } from "@/lib/game/play/runningGame";
import { createToaster } from "@/lib/game/play/toaster";
import type { SaveData } from "@/lib/game/types";
import type { WorldMeta } from "@/lib/game/worlds";
import type { NetworkSession } from "@/lib/net/NetworkSession";

/**
 * Thin React shell around the headless GameEngine and the game on screen.
 *
 * The engine is created in the canvas mount's callback ref (commit phase) and
 * held in React state; the page reads it through `snapshot` and sends intents
 * back through `actions`. Everything with a lifecycle (renderer, sound, input,
 * frame loop, autosave) belongs to `startGame` in lib/game/play.
 */

// Shown until the engine exists: the starter loadout at full stats.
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
  const { world, profile, online = null } = mount;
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
  const [crash, setCrash] = useState<Crash | null>(null);
  const [graphicsLost, setGraphicsLost] = useState(false);
  /** The on-screen controls to draw; null while keyboard and mouse drive play. */
  const [touchControls, setTouchControls] = useState<TouchControlsApi | null>(null);
  // Browser preferences, except the skin, which belongs to the profile. Reading
  // them while rendering is fine: the shell only mounts a game in the browser.
  const [audioSettings, setAudioSettings] = useState(readAudioSettings);
  const [touchMode, setTouchMode] = useState(() => readTouchSettings().mode);
  const [skinId, setSkinId] = useState<SkinId>(profile.skinId);
  const gameRef = useRef<RunningGame | null>(null);
  const minimapNodeRef = useRef<HTMLDivElement | null>(null);

  const updateTouchMode = (mode: TouchControlsMode) => {
    setTouchMode(mode);
    writeTouchSettings({ mode });
    gameRef.current?.setTouchMode(mode);
  };

  const updateAudioSettings = (partial: Partial<AudioSettings>) => {
    const next = { ...audioSettings, ...partial };
    setAudioSettings(next);
    writeAudioSettings(next);
    gameRef.current?.setAudio(next);
  };

  const updateSkin = (id: SkinId) => {
    setSkinId(id);
    setProfileSkin(profile.id, id);
    gameRef.current?.setSkin(id);
  };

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
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  // An effect event: it starts the game with the settings of that moment, and a
  // later change to them must not start it again.
  const start = useEffectEvent(({ engine, node }: GameContext) =>
    startGame({
      engine,
      online,
      canvasParent: node,
      minimapParent: () => minimapNodeRef.current,
      persistence,
      say: toaster.show,
      settings: { audio: audioSettings, touchMode, skinId },
      callbacks: {
        onLockChange: setLocked,
        onTouchControls: setTouchControls,
        onGraphicsLost: setGraphicsLost,
        onFirstFrame: mount.onFirstFrame,
        onCrash: setCrash
      }
    })
  );

  useEffect(() => {
    if (!ctx) return;
    const started = start(ctx);
    if (!started.ok) {
      // Microtask: reporting an init failure from inside the effect body
      // would count as a cascading synchronous setState.
      queueMicrotask(() => {
        setRendererError(started.error);
        mount.onFirstFrame();
      });
      return;
    }
    const { game } = started;
    gameRef.current = game;
    return () => {
      gameRef.current = null;
      game.stop();
      toaster.dispose();
    };
  }, [ctx, mount, toaster]);

  const actions = useMemo(() => createGameActions((command) => engine?.dispatch(command)), [engine]);

  // Actions that also touch the input. Entering and leaving play go through the
  // controller: pointer lock on desktop, a flag on touch.
  const controls = {
    /** May not take (Chrome refuses the lock right after Escape); the player just clicks again. */
    engage: () => gameRef.current?.input.engage(),
    dropKeys: () => gameRef.current?.input.clearKeys(),
    pause: () => {
      // The release alone must not open the menu (losing the lock does that on
      // desktop only), so the command follows it.
      gameRef.current?.input.release();
      engine?.dispatch({ type: "pause" });
    },
    resume: () => {
      engine?.dispatch({ type: "resume" });
      gameRef.current?.input.engage();
    },
    toggleInventory: () => {
      // What the inventory key does on the DOM side: drop held keys and free the
      // cursor before the panel opens. Neither does anything on the way back.
      gameRef.current?.input.clearKeys();
      gameRef.current?.input.release();
      engine?.dispatch({ type: "toggleInventory" });
    }
  };

  const saves = {
    save: () => {
      if (online) toaster.show("The server saves online worlds");
      else if (engine) persistence.save(engine);
    },
    load: persistence.load,
    reset: persistence.reset,
    /** Before leaving a world that is being deleted: the teardown's save would bring it back. */
    hold: persistence.hold
  };

  return {
    attachMount,
    attachMinimap,
    snapshot,
    actions,
    controls,
    saves,
    locked,
    touchControls,
    toast,
    rendererError,
    crash,
    graphicsLost,
    audioSettings,
    updateAudioSettings,
    touchMode,
    updateTouchMode,
    skinId,
    updateSkin
  };
}
