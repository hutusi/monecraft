import * as THREE from "three";
import { MAX_HEARTS, MAX_HUNGER, MAX_OXYGEN } from "@/lib/game/config";
import { canInteract, mobsThreaten, type GameMode } from "@/lib/game/gameModes";
import { createEmptyArmorEquipment, createInitialInventory } from "@/lib/game/items";
import { restoreGameMode, restoreGameOver } from "@/lib/game/save";
import type { CraftingStation, SavedPlayer } from "@/lib/game/types";
import { createIdleInput, createPlayerTimers } from "./state";
import type { GameState, PlayerId, PlayerState, PlayerTimers, WorldTimers } from "./state";

/**
 * The players map and the legacy alias layer.
 *
 * GameState.players holds one PlayerState per player; single-player is the
 * one-entry case. The flat fields the codebase grew up with (`state.player`,
 * `state.inventory`, `state.hearts`, …) remain available as accessor
 * properties that delegate to the PRIMARY player — installed here — so the
 * React shell, the Playwright suite (window.__monecraft), and existing tests
 * keep working unchanged.
 *
 * The aliases are a permanent convenience for the single-player shell, NOT a
 * transition shim — but ENGINE SYSTEMS MUST NOT USE THEM: a system that reads
 * `state.player` silently acts on "whoever is primary", which is wrong on a
 * server. Systems take the acting PlayerState explicitly.
 */

/** GameState keys aliased 1:1 onto the primary PlayerState (same name, same type). */
const PLAYER_ALIAS_KEYS = [
  "inventory",
  "equippedArmor",
  "selectedSlot",
  "gameMode",
  "isFlying",
  "gameOver",
  "hearts",
  "hunger",
  "oxygen",
  "effects",
  "xp",
  "stats",
  "advancements",
  "isDead",
  "respawnTimer",
  "spawnPoint",
  "mining",
  "fishing",
  "mountedVehicleId",
  "inventoryOpen",
  "advancementsOpen",
  "craftingStation",
  "activeVillagerProfession",
  "openContainerIndex"
] as const satisfies ReadonlyArray<keyof PlayerState & keyof GameState>;

export function getPlayer(state: GameState, id: PlayerId): PlayerState | undefined {
  return state.players.get(id);
}

export function mustGetPlayer(state: GameState, id: PlayerId): PlayerState {
  const player = state.players.get(id);
  if (!player) throw new Error(`Unknown player id: ${id}`);
  return player;
}

export function primaryPlayer(state: GameState): PlayerState {
  return mustGetPlayer(state, state.primaryPlayerId);
}

/**
 * The mode a player enters the world in. Hardcore overrides everything: the run
 * is locked to Survival, and one that already ended in death is spectated, so
 * the dead world is roamable but not playable. Otherwise a saved player keeps
 * their own (possibly switched) mode, and a new one takes what was asked for.
 */
export function resolvePlayerMode(hardcore: boolean, saved: SavedPlayer | null, requested: GameMode = "survival"): Pick<PlayerState, "gameMode" | "gameOver"> {
  if (saved && restoreGameOver({ hardcore }, saved)) return { gameMode: "spectator", gameOver: true };
  if (hardcore) return { gameMode: "survival", gameOver: false };
  return { gameMode: saved ? restoreGameMode(saved) : requested, gameOver: false };
}

/** A player as they first enter a world: full bars, the starter kit, nothing open. */
export function createPlayerState(id: PlayerId, spawn: { x: number; y: number; z: number }, mode: Pick<PlayerState, "gameMode" | "gameOver">): PlayerState {
  return {
    id,
    position: new THREE.Vector3(spawn.x, spawn.y, spawn.z),
    velocity: new THREE.Vector3(),
    yaw: 0,
    pitch: 0,
    onGround: false,
    gameMode: mode.gameMode,
    isFlying: mode.gameMode === "spectator", // Spectator is always airborne
    gameOver: mode.gameOver,
    inventory: createInitialInventory(),
    equippedArmor: createEmptyArmorEquipment(),
    selectedSlot: 0,
    hearts: MAX_HEARTS,
    hunger: MAX_HUNGER,
    oxygen: MAX_OXYGEN,
    effects: new Map(),
    xp: 0,
    stats: new Map(),
    advancements: new Set(),
    isDead: false,
    respawnTimer: 0,
    spawnPoint: null,
    mining: { targetKey: "", progress: 0 },
    fishing: null,
    mountedVehicleId: null,
    inventoryOpen: false,
    advancementsOpen: false,
    craftingStation: null,
    activeVillagerProfession: null,
    openContainerIndex: null,
    sleeping: false,
    input: createIdleInput(),
    remoteMove: null,
    timers: createPlayerTimers()
  };
}

/**
 * Closes whatever the player has open over the game: their inventory and, with
 * it, the station, trades or chest that opened it. The one place that knows the
 * full set, so no caller can leave one of them behind.
 */
export function closePanels(player: PlayerState): void {
  player.inventoryOpen = false;
  player.craftingStation = null;
  player.activeVillagerProfession = null;
  player.openContainerIndex = null;
}

/** Each screen that wants the cursor, and whether it is in front of this player now. Always in the same order. */
export function screensUp(state: GameState, player: PlayerState): boolean[] {
  return [player.inventoryOpen, player.advancementsOpen, player.isDead, player.gameOver, state.victory];
}

export function hasScreenUp(state: GameState, player: PlayerState): boolean {
  return screensUp(state, player).includes(true);
}

/** Whether a player can act on the world right now: alive, awake, nothing open in front of them, and not a spectator. */
export function canAct(state: GameState, player: PlayerState): boolean {
  return !player.isDead && !player.inventoryOpen && state.sleepTimer <= 0 && canInteract(player.gameMode);
}

/** Whether a player is working at this station: its panel is open to them and they can still use it. */
export function isUsingStation(player: PlayerState, station: CraftingStation): boolean {
  return !player.isDead && canInteract(player.gameMode) && player.craftingStation === station;
}

/**
 * True while the open panel belongs to something in the world (a station, a
 * villager, a chest) rather than being the player's own inventory. Online that
 * is what the server knows about: it opens these, the client only its own.
 */
export function hasWorldPanel(player: PlayerState): boolean {
  return player.craftingStation !== null || player.openContainerIndex !== null;
}

/**
 * Nearest player (any mode) to a world XZ position, or null with no players.
 * The proximity anchor for flee/follow/interest behavior. Single-player: the
 * one player — exactly the old `state.player` reads.
 */
export function nearestPlayerTo(state: GameState, x: number, z: number): PlayerState | null {
  let best: PlayerState | null = null;
  let bestSq = Infinity;
  for (const player of state.players.values()) {
    const dx = player.position.x - x;
    const dz = player.position.z - z;
    const d = dx * dx + dz * dz;
    if (d < bestSq) {
      bestSq = d;
      best = player;
    }
  }
  return best;
}

/**
 * True when every player who COULD sleep is in bed — the gate for the sleep
 * fade. Dead players and spectators don't count against the night skip (a
 * spectator can't reach a bed; a dead player is about to respawn anyway).
 * Single-player: the one player climbing into bed satisfies it immediately.
 */
export function allEligiblePlayersSleeping(state: GameState): boolean {
  let sleepers = 0;
  for (const player of state.players.values()) {
    if (player.isDead || player.gameMode === "spectator") continue;
    if (!player.sleeping) return false;
    sleepers += 1;
  }
  return sleepers > 0;
}

/**
 * Nearest player hostiles may hunt — Creative/Spectator players aren't a
 * threat target (mobsThreaten), so they're skipped. Null when nobody is
 * huntable (or the world is empty, e.g. an idle server room).
 */
export function nearestTargetablePlayer(state: GameState, x: number, z: number): PlayerState | null {
  let best: PlayerState | null = null;
  let bestSq = Infinity;
  for (const player of state.players.values()) {
    if (player.isDead) continue; // don't let mobs hunt a corpse over nearby live players
    if (!mobsThreaten(player.gameMode)) continue;
    const dx = player.position.x - x;
    const dz = player.position.z - z;
    const d = dx * dx + dz * dz;
    if (d < bestSq) {
      bestSq = d;
      best = player;
    }
  }
  return best;
}

/**
 * The world-level fields of GameState — what the engine constructor actually
 * builds as data. The per-player flat fields (plus `player` and the player
 * half of `timers`) are installed as accessors by installPlayerAliases.
 */
export type GameStateBase = Omit<GameState, (typeof PLAYER_ALIAS_KEYS)[number] | "player" | "timers"> & {
  timers: WorldTimers;
};

/**
 * Installs the primary-player accessor aliases onto a base state and returns
 * it as the full GameState. `state.timers` is augmented in place: world timers
 * remain data properties, player timers become accessors onto the primary
 * player's PlayerTimers.
 */
export function installPlayerAliases(base: GameStateBase): GameState {
  const state = base as unknown as GameState;

  Object.defineProperty(state, "player", {
    get: () => primaryPlayer(state),
    enumerable: true,
    configurable: true
  });

  for (const key of PLAYER_ALIAS_KEYS) {
    Object.defineProperty(state, key, {
      get: () => primaryPlayer(state)[key],
      set: (value) => {
        (primaryPlayer(state) as Record<typeof key, unknown>)[key] = value;
      },
      enumerable: true,
      configurable: true
    });
  }

  // World timers stay real properties; every player timer becomes an alias. The
  // keys come from the timers themselves, so a new one can't be left out.
  for (const key of Object.keys(createPlayerTimers()) as Array<keyof PlayerTimers>) {
    Object.defineProperty(state.timers, key, {
      get: () => primaryPlayer(state).timers[key],
      set: (value) => {
        (primaryPlayer(state).timers as Record<typeof key, unknown>)[key] = value;
      },
      enumerable: true,
      configurable: true
    });
  }

  return state;
}
