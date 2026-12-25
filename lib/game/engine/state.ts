import * as THREE from "three";
import { VoxelWorld, type BlockId } from "@/lib/world";
import type { BossTracking } from "@/lib/game/bossTracking";
import type { GameMode } from "@/lib/game/gameModes";
import type { Difficulty } from "@/lib/game/difficulties";
import type {
  DimensionId,
  EffectId,
  EnchantmentId,
  EquippedArmor,
  InventorySlot,
  MobFaction,
  MobKind,
  Profession,
  SaveData,
  VehicleKind
} from "@/lib/game/types";
import type { BlockChangeTracker } from "./blockChanges";
import type { Command } from "./commands";

/** Session-only camera presentation mode; never persisted. Gameplay stays eye-relative in all modes. */
export type CameraMode = "first" | "third-rear" | "third-front";

const CAMERA_MODE_CYCLE: readonly CameraMode[] = ["first", "third-rear", "third-front"];

export function nextCameraMode(mode: CameraMode): CameraMode {
  return CAMERA_MODE_CYCLE[(CAMERA_MODE_CYCLE.indexOf(mode) + 1) % CAMERA_MODE_CYCLE.length];
}

/** Stable player identity within a world. SP uses the single LOCAL_PLAYER_ID; multiplayer uses account ids. */
export type PlayerId = string;
export const LOCAL_PLAYER_ID: PlayerId = "local";

/**
 * Everything that belongs to ONE player: avatar, inventory, vitals,
 * progression, and in-progress activities. `GameState.players` holds one of
 * these per player; single-player is simply the one-entry case. The flat
 * legacy fields on GameState (`state.inventory`, `state.hearts`, …) are
 * accessor aliases onto the primary player (see players.ts) kept for the
 * shell/tests/console — engine systems must take a PlayerState explicitly.
 */
export type PlayerState = {
  id: PlayerId;
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  /** Look direction; the renderer derives the camera from these. Order YXZ. */
  yaw: number;
  pitch: number;
  onGround: boolean;
  /** Per-player mode (a server may host a Creative owner beside Survival guests). Persisted (save v8). */
  gameMode: GameMode;
  /** True while flying (Creative toggle, always on for Spectator). Session-only, never serialized. */
  isFlying: boolean;
  /** This player's hardcore run ended in death (spectator over the dead world). Persisted (save v10). */
  gameOver: boolean;
  inventory: InventorySlot[];
  equippedArmor: EquippedArmor;
  selectedSlot: number;
  hearts: number;
  hunger: number;
  /** Remaining breath, 0..MAX_OXYGEN. Session-only; refills out of water. */
  oxygen: number;
  /** Active status effects → remaining seconds. Persisted (save v6); cleared on death. */
  effects: Map<EffectId, number>;
  /** Banked XP points. Persisted (save v7); NOT cleared on death. */
  xp: number;
  /** Gameplay statistics → running counter. Persisted (save v13); NOT cleared on death. */
  stats: Map<string, number>;
  /** Unlocked advancement ids. Persisted (save v13); NOT cleared on death. */
  advancements: Set<string>;
  isDead: boolean;
  respawnTimer: number;
  /**
   * Bed respawn point (block coords), or null to respawn at a random land
   * point. `dimension` records where the bed stands (absent on pre-nether
   * saves = overworld) — respawn honors it only in the matching dimension,
   * since the same block coords index a different voxel in each world.
   */
  spawnPoint: { x: number; y: number; z: number; dimension?: DimensionId } | null;
  mining: MiningState;
  /** The active fishing cast, or null (session-only). */
  fishing: FishingState | null;
  mountedVehicleId: number | null;
  inventoryOpen: boolean;
  /** True while the advancements & statistics overlay is open. Session-only. */
  advancementsOpen: boolean;
  /** Crafting station whose recipes are unlocked while the inventory is open, or null. */
  craftingStation: "furnace" | "villager" | "brewing" | "enchanting" | "anvil" | "grindstone" | null;
  /** The open villager's trade profession while a "villager" station is up, else null. Session-only. */
  activeVillagerProfession: Profession | null;
  /** Voxel index of the chest open in this player's inventory panel, or null. */
  openContainerIndex: number | null;
  /** In bed, waiting for everyone: the sleep fade engages once ALL eligible players sleep. Session-only. */
  sleeping: boolean;
  /**
   * This player's live continuous input, applied each step. The SP shell feeds
   * the primary player's via step(dt, input); a server stores each client's
   * latest packet here via setPlayerInput. Session-only.
   */
  input: FrameInput;
  /**
   * Server authority only: movement synthesized from this tick's accepted
   * client pose (distance/sprint/jump/landing), consumed by stepPlayer for
   * hunger/stats in place of tickPlayerMotion's result. Session-only.
   */
  remoteMove: { didSprint: boolean; didWalk: boolean; didJump: boolean; didLand: boolean; landImpact: number; horizontalDistance: number } | null;
  timers: PlayerTimers;
};

/** A fresh all-idle FrameInput (per player — mutable, unlike the shared frozen IDLE_INPUT). */
export function createIdleInput(): FrameInput {
  return { move: { forward: false, back: false, left: false, right: false, jump: false, sprint: false, crouch: false }, mineHeld: false };
}

/** Simulation-side mob — no Three.js objects; visuals live in the renderer. */
export type MobState = {
  id: number;
  kind: MobKind;
  hostile: boolean;
  /** Targeting allegiance (set at spawn from FACTION_BY_KIND; a tamed pet becomes "ally"). Persisted (save v14). */
  faction: MobFaction;
  /** Pet owner's PlayerId once tamed; undefined for wild mobs. Persisted (save v14; ids since v17). */
  owner?: PlayerId;
  /** A tamed pet told to stay put (sit/stay) — no follow, wander, or pursuit. Persisted (save v14). */
  sitting?: boolean;
  /** Villager-only: trade profession (drives its trade subset + tint). Persisted (save v15). */
  profession?: Profession;
  /** Session-only: id of the enemy mob this fighter is attacking, or null. Never serialized. */
  targetId: number | null;
  /** Session-only: seconds until the next enemy-mob rescan (throttle). Never serialized. */
  retargetTimer: number;
  /**
   * Session-only: the player whose action last damaged this mob (melee/arrow/spear,
   * or a pet's bite → its owner). Kill credit (loot/XP/advancements) resolves to
   * this player when the mob dies — including via the post-loop sweep, where the
   * direct killer is otherwise lost. Never serialized.
   */
  lastHitByPlayer?: PlayerId;
  hp: number;
  /** Body center (ground + halfHeight), like the old group.position without bob. */
  position: THREE.Vector3;
  direction: THREE.Vector3;
  yaw: number;
  turnTimer: number;
  speed: number;
  /** Speed after aggro/flee multipliers this tick; renderer uses it for gait. */
  moveSpeed: number;
  detectRange: number;
  attackDamage: number;
  attackCooldown: number;
  attackTimer: number;
  halfHeight: number;
  bobSeed: number;
  /** Seconds left "in love" after being fed; pairs with another to breed. */
  fedTimer: number;
  /** Seconds left as a baby; > 0 means a scaled-down, no-drop juvenile. */
  ageTimer: number;
  /** Boss-only: seconds until the next minion summon (session-only, never saved). */
  summonTimer?: number;
  /** Creeper-only: seconds left on a lit fuse (>0 means primed); detonates at 0. Session-only. */
  fuseTimer?: number;
};

/**
 * Simulation-side projectile (arrow) — transient, never serialized, like mobs.
 * Shared by the player's bow, ranged skeletons, and the boss; `fromPlayer` is
 * the hit filter (player arrows hit mobs, mob arrows hit the player).
 */
export type ProjectileState = {
  id: number;
  position: THREE.Vector3;
  /** m/s; gravity-integrated each step. yaw/pitch are derived from it for the renderer. */
  velocity: THREE.Vector3;
  yaw: number;
  pitch: number;
  damage: number;
  knockback: number;
  fromPlayer: boolean;
  /** The player who fired it (bow), for kill credit; undefined for mob arrows. */
  owner?: PlayerId;
  /** Seconds remaining before the arrow despawns mid-air. */
  ttl: number;
  /**
   * Visual/audio family; absent = an ordinary arrow. The scorcher's fireball
   * flies and hits exactly like an arrow — only its look differs. SP-only
   * today (nether mobs never exist in an online world), so it never crosses
   * the wire.
   */
  kind?: "arrow" | "fireball";
};

export type MiningState = {
  /** "x,y,z" of the block being mined, or "" when idle. */
  targetKey: string;
  progress: number;
};

export type ThrownSpearState = {
  id: number;
  itemId: string;
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  damage: number;
  age: number;
  /** The player who threw it, for kill credit. */
  owner?: PlayerId;
  /** Seconds embedded in terrain, or null while still flying. */
  stuckTimer: number | null;
};

/**
 * The one active fishing cast — session-only, never serialized (like projectiles).
 * `timer` counts down to the next state change: while `!biting` it's the wait for a
 * bite; once `biting` it's the reel window before the catch gets away.
 */
export type FishingState = {
  position: THREE.Vector3;
  timer: number;
  biting: boolean;
};

export type VehicleState = {
  id: number;
  kind: VehicleKind;
  position: THREE.Vector3;
  yaw: number;
  rider: PlayerId | null;
  /**
   * Minecart travel speed along its yaw heading (blocks/sec, signed — negative
   * is reversing). Session-only: never serialized, so a parked cart restores at
   * rest, matching SavedVehicle's kind/pose-only shape. Absent on boats.
   */
  speed?: number;
};

/** Throttled (~4 Hz) readout for the F3 overlay; null while the overlay is closed. */
export type DebugInfo = {
  x: number;
  y: number;
  z: number;
  daylight: number;
};

/** Timers scoped to one player's body/activities — live on PlayerState.timers. */
export type PlayerTimers = {
  voidTimer: number;
  regenTimer: number;
  waterExposureTimer: number;
  waterDamageTimer: number;
  /** Seconds of lava burn left; refreshed to LAVA_BURN_SECONDS on contact. */
  lavaBurnTimer: number;
  lavaDamageTimer: number;
  /** Accumulates drowning damage once oxygen is exhausted. */
  drownTimer: number;
  /** Accumulates starvation damage while hunger sits at 0 (difficulty-gated). */
  starvationTimer: number;
  sprintDistanceBudget: number;
  walkDistanceBudget: number;
  jumpBudget: number;
  /** Regeneration-effect heal accumulator — independent of the hunger-gated regenTimer. */
  effectRegenTimer: number;
  /** Poison-effect damage accumulator. */
  effectPoisonTimer: number;
  stuckTimer: number;
  spearThrowCooldown: number;
  /** Seconds until the bow can fire again (instant click-to-fire rate limit). */
  bowCooldownTimer: number;
  /** Seconds spent standing in a portal surface; travel fires at PORTAL_DWELL_SECONDS. */
  portalDwellSeconds: number;
  /** Travel fired (or the player arrived inside a portal) — no re-fire until they step out. */
  portalLatched: boolean;
};

/** World-scoped director/sampler timers — live on GameState.timers. */
export type WorldTimers = {
  hostileSpawnTimer: number;
  aquaticSpawnTimer: number;
  spawnerTimer: number;
  daylightHudTimer: number;
  debugHudTimer: number;
  randomTickTimer: number;
  breedTimer: number;
};

/**
 * The unified view legacy call sites read as `state.timers`: world timers are
 * real properties; player timers are accessor aliases onto the primary
 * player's PlayerTimers (installed by players.ts). New/converted code should
 * read `player.timers` / the world timers directly.
 */
export type GameTimers = WorldTimers & PlayerTimers;

export type WeatherKind = "clear" | "rain" | "snow";
export type WeatherState = { kind: WeatherKind; intensity: number };

/**
 * An in-progress village raid — session-only, never serialized (like the boss).
 * A reload cancels it. Waves of raiders spawn around `center`; once a wave is
 * cleared, `waveTimer` counts down to the next, until all `totalWaves` are beaten.
 */
export type RaidState = {
  center: { x: number; z: number };
  /** Waves spawned so far (0 before the first spawns, up to totalWaves). */
  wavesSpawned: number;
  totalWaves: number;
  /** Seconds until the next wave once the current one is cleared. */
  waveTimer: number;
};

export type GameState = {
  world: VoxelWorld;
  blockChanges: BlockChangeTracker;
  /**
   * Which dimension this engine simulates (swap-on-travel: one live dimension
   * per engine — `world` and every voxel-indexed collection are in ITS space).
   * Fixed for the engine's life; portal travel boots a fresh engine.
   */
  dimension: DimensionId;
  /** Every player in the world, by id. Single-player is the one-entry case. */
  players: Map<PlayerId, PlayerState>;
  /**
   * The player the legacy flat aliases below resolve to: the local player on a
   * client, meaningless on a headless server (which addresses players by id).
   */
  primaryPlayerId: PlayerId;
  // ── Primary-player aliases ─────────────────────────────────────────────────
  // Accessor properties delegating to players.get(primaryPlayerId), installed
  // by players.ts. They keep the shell, tests, and window.__monecraft working
  // unchanged; ENGINE SYSTEMS MUST NOT USE THEM — take a PlayerState param.
  player: PlayerState;
  inventory: InventorySlot[];
  equippedArmor: EquippedArmor;
  selectedSlot: number;
  /** Current game mode. Persisted (save v8); switchable in-game via setGameMode. */
  gameMode: GameMode;
  /** Current difficulty. Persisted (save v9); switchable in-game via setDifficulty. */
  difficulty: Difficulty;
  /** Hardcore world: forces Survival + Hard, locks both switchers, permadeath. Persisted (save v10); immutable. */
  hardcore: boolean;
  /** True once a hardcore run has ended in death — drives the spectator dead-world + Game Over screen. Persisted (save v10). */
  gameOver: boolean;
  /** True while flying (Creative toggle, always on for Spectator). Session-only, never serialized. */
  isFlying: boolean;
  hearts: number;
  hunger: number;
  /** Remaining breath, 0..MAX_OXYGEN. Session-only; refills out of water. */
  oxygen: number;
  /** Active status effects → remaining seconds. Persisted (save v6); cleared on death. */
  effects: Map<EffectId, number>;
  /** Banked XP points (XP_PER_LEVEL points = 1 level). Persisted (save v7); NOT cleared on death. */
  xp: number;
  /** Gameplay statistics → running counter (blocks mined, mobs killed, time played, …). Persisted (save v13); NOT cleared on death. */
  stats: Map<string, number>;
  /** Unlocked advancement ids. Persisted (save v13); NOT cleared on death. */
  advancements: Set<string>;
  isDead: boolean;
  respawnTimer: number;
  inventoryOpen: boolean;
  /** True while the advancements & statistics overlay (L key) is open. Session-only. */
  advancementsOpen: boolean;
  /** Crafting station whose recipes (or the enchanting panel) are unlocked while the inventory is open, or null. */
  craftingStation: "furnace" | "villager" | "brewing" | "enchanting" | "anvil" | "grindstone" | null;
  /** The open villager's trade profession while a "villager" station is up (gates which trades show + craft), else null. Session-only. */
  activeVillagerProfession: Profession | null;
  /** Chest contents (block-entities) keyed by the block's voxel index. */
  containers: Map<number, InventorySlot[]>;
  /** Lit TNT keyed by voxel index → seconds left on its fuse (session-only, never serialized). */
  primedTnt: Map<number, number>;
  /** Voxel index of the chest open in the inventory panel, or null. */
  openContainerIndex: number | null;
  /** Worldgen dungeon chest voxel indices (session; re-derived from the seed each load). */
  dungeonChestIndices: Set<number>;
  /** Worldgen dungeon spawner voxel indices (session; re-derived from the seed each load). */
  dungeonSpawnerIndices: Set<number>;
  /** Worldgen shipwreck chest voxel indices (session; re-derived from the seed each load). */
  shipwreckChestIndices: Set<number>;
  /** Worldgen buried-treasure chest voxel indices (session; re-derived from the seed each load). */
  buriedTreasureChestIndices: Set<number>;
  /** Nether fortress chest voxel indices (session; re-derived from the seed each load — empty in the overworld). */
  fortressChestIndices: Set<number>;
  /** Nether fortress spawner voxel indices (session; re-derived from the seed each load — empty in the overworld). */
  fortressSpawnerIndices: Set<number>;
  /** Buried-treasure chest positions (session; re-derived) — the treasure-map compass targets the nearest unlooted one. */
  treasureSites: Array<{ x: number; y: number; z: number; index: number }>;
  /** Worldgen chests (dungeon/shipwreck/buried) already opened/broken (persisted as `lootedChests`) — gates one-time lazy loot fill. */
  lootedWorldgenChests: Set<number>;
  /** Village center (x,z) sites (session; re-derived from the seed each load) — seed the resident villager population. */
  villageSites: Array<{ x: number; z: number }>;
  /** Frozen simulation behind the pause menu; only commands are processed. */
  paused: boolean;
  debugOpen: boolean;
  debugInfo: DebugInfo | null;
  cameraMode: CameraMode;
  capsActive: boolean;
  mobs: MobState[];
  nextMobId: number;
  thrownSpears: ThrownSpearState[];
  nextThrownSpearId: number;
  /** In-flight arrows (session-only; never serialized). */
  projectiles: ProjectileState[];
  nextProjectileId: number;
  /** The active fishing cast, or null when not fishing (session-only). */
  fishing: FishingState | null;
  vehicles: VehicleState[];
  nextVehicleId: number;
  mountedVehicleId: number | null;
  dayClock: number;
  /** Derived from dayClock every tick; 0.04–1.0. */
  daylight: number;
  daylightPercent: number;
  /** Cosmetic, transient weather (never serialized). Drives precip + sky + audio. */
  weather: WeatherState;
  /** Seconds left in the sleep fade; > 0 freezes the sim until time skips. */
  sleepTimer: number;
  /** Bed respawn point (block coords), or null to respawn at a random land point. */
  spawnPoint: { x: number; y: number; z: number; dimension?: DimensionId } | null;
  mining: MiningState;
  timers: GameTimers;
  /** True once the boss has been defeated — drives the one-shot victory screen (session-only). */
  victory: boolean;
  /** The active village raid, or null. Session-only (a reload cancels it). */
  raid: RaidState | null;
  /**
   * Redstone bookkeeping (session-only, never serialized): the tracked
   * component cells, pressed-button timers, last pass's powered doors, and the
   * fixed-cadence accumulator. Power itself is re-derived from the block grid
   * every pass, so nothing here needs to survive a reload.
   */
  redstone: RedstoneState;
};

export type RedstoneState = {
  /** Voxel indices holding redstone components; self-heals when a cell changes. */
  cells: Set<number>;
  /** Pressed button → seconds until pop-back (the primedTnt pattern). */
  buttonTimers: Map<number, number>;
  /** Lower-half indices of doors powered last pass (edge detection). */
  prevDoorPowered: Set<number>;
  /** Accumulator toward the next fixed-cadence power pass. */
  timer: number;
};

export function createPlayerTimers(): PlayerTimers {
  return {
    voidTimer: 0,
    regenTimer: 0,
    waterExposureTimer: 0,
    waterDamageTimer: 0,
    lavaBurnTimer: 0,
    lavaDamageTimer: 0,
    drownTimer: 0,
    starvationTimer: 0,
    sprintDistanceBudget: 0,
    walkDistanceBudget: 0,
    jumpBudget: 0,
    effectRegenTimer: 0,
    effectPoisonTimer: 0,
    stuckTimer: 0,
    spearThrowCooldown: 0,
    bowCooldownTimer: 0,
    portalDwellSeconds: 0,
    portalLatched: false
  };
}

/**
 * Legacy flat-timers builder: a plain data object satisfying the unified
 * GameTimers view. Used by hand-rolled test states that predate the
 * players-map split; engine code builds createPlayerTimers/createWorldTimers.
 */
export function createTimers(): GameTimers {
  return { ...createPlayerTimers(), ...createWorldTimers() };
}

export function createWorldTimers(): WorldTimers {
  return {
    hostileSpawnTimer: 0,
    aquaticSpawnTimer: 0,
    spawnerTimer: 0,
    daylightHudTimer: 0,
    debugHudTimer: 0,
    randomTickTimer: 0,
    breedTimer: 0
  };
}

/**
 * Movement intents, decoded from key bindings by the input controller. The
 * engine never sees DOM key codes — an abstract intent packet is what a
 * multiplayer client will put on the wire, and what any input source
 * (keyboard, gamepad, replay, network) reduces to.
 */
export type MoveIntents = {
  forward: boolean;
  back: boolean;
  left: boolean;
  right: boolean;
  jump: boolean;
  sprint: boolean;
  crouch: boolean;
};

/** Per-frame continuous input, owned by the input controller. */
export type FrameInput = {
  move: MoveIntents;
  /**
   * Mine button held during gameplay pointer capture. The controller folds
   * pointer-lock state in here, so the engine needs no notion of the cursor.
   */
  mineHeld: boolean;
};

export const IDLE_INPUT: FrameInput = Object.freeze({
  move: Object.freeze({ forward: false, back: false, left: false, right: false, jump: false, sprint: false, crouch: false }),
  mineHeld: false
});

/** The engine surface the UI may touch: intents in, save data out. */
export type GameApi = {
  dispatch(command: Command): void;
  serialize(): SaveData;
  /** Detailed progression read for the advancements overlay — pulled on render, not projected per-frame into the snapshot. */
  advancementState(): { stats: Array<{ id: string; value: number }>; unlocked: string[] };
};

/** Immutable view for the React UI, replaced only when a visible value changes. */
export type GameSnapshot = {
  /** Stable handle for dispatching intents; null until the engine exists. */
  api: GameApi | null;
  inventory: InventorySlot[];
  equippedArmor: EquippedArmor;
  selectedSlot: number;
  /** Current game mode — drives mode-specific HUD (hidden bars, palette, flying indicator). */
  gameMode: GameMode;
  /** Current difficulty — drives the pause-menu picker's active state. */
  difficulty: Difficulty;
  /** Hardcore world — disables the pause-menu mode/difficulty switchers and drives hardcore chrome (withered hearts). */
  hardcore: boolean;
  /** True after a hardcore death — drives the Game Over screen (spectating the dead world). */
  gameOver: boolean;
  /** True while flying — drives the flight indicator. */
  isFlying: boolean;
  hearts: number;
  hunger: number;
  /** Remaining breath, 0..MAX_OXYGEN — drives the bubble bar (hidden when full). */
  oxygen: number;
  daylightPercent: number;
  passiveCount: number;
  hostileCount: number;
  respawnSeconds: number;
  inventoryOpen: boolean;
  /** True while the advancements & statistics overlay is open — gates its backdrop + panel. */
  advancementsOpen: boolean;
  /** Count of unlocked advancements — a low-churn primitive so the snapshot ref bumps on every unlock. */
  advancementsUnlocked: number;
  paused: boolean;
  debugOpen: boolean;
  debug: DebugInfo | null;
  cameraMode: CameraMode;
  /** Total defense points of equipped armor — drives the HUD armor bar. */
  armorPoints: number;
  capsActive: boolean;
  /** True during the sleep fade — drives the fade-to-black overlay. */
  sleeping: boolean;
  /** Open crafting station (gates smelting recipes, or opens the enchanting panel). */
  craftingStation: "furnace" | "villager" | "brewing" | "enchanting" | "anvil" | "grindstone" | null;
  /** The open villager's profession (filters the Trading panel to its offers), or null. */
  activeVillagerProfession: Profession | null;
  /** Contents of the open chest, or null when no chest is open. */
  container: InventorySlot[] | null;
  /** Live boss health and navigation data, or null when no boss is alive — drives the boss HUD. */
  boss: ({ hpPercent: number } & BossTracking) | null;
  /** Bearing/distance to the nearest unlooted buried treasure while a treasure map is held, or null — drives the compass HUD. */
  treasure: BossTracking | null;
  /** True after the boss is defeated — drives the victory screen. */
  victory: boolean;
  /** Active status effects (id + rounded seconds left) — drives the HUD effects readout. Ref-stable between content changes. */
  activeEffects: Array<{ id: EffectId; seconds: number }>;
  /** Current XP level and progress (0–1) toward the next — drives the HUD XP bar. */
  xpLevel: number;
  xpProgress: number;
};

/** One-shot gameplay events for the shell (death screen, audio, ...). */
export type GameEvent =
  | { type: "died" }
  | { type: "gameOver" }
  | { type: "respawned" }
  | { type: "blockBroken"; blockId: BlockId; x: number; y: number; z: number }
  | { type: "blockPlaced"; blockId: BlockId; x: number; y: number; z: number }
  | { type: "playerHurt" }
  | { type: "ateFood" }
  | { type: "drankPotion" }
  | { type: "effectExpired"; effect: EffectId }
  | { type: "xpGained"; amount: number }
  | { type: "jumped" }
  | { type: "landed"; impact: number }
  | { type: "mobAttacked"; kind: MobKind }
  | { type: "mobHit"; kind: MobKind }
  | { type: "mobDied"; kind: MobKind; x: number; y: number; z: number }
  | { type: "mobSpawned"; kind: MobKind; x: number; y: number; z: number }
  | { type: "arrowHit"; x: number; y: number; z: number; target: "block" | "mob" | "player" }
  | { type: "bowFired" }
  | { type: "bossSummoned"; x: number; y: number; z: number }
  | { type: "bossDefeated"; x: number; y: number; z: number }
  | { type: "treasureUnearthed" }
  | { type: "fortressLooted" }
  | { type: "summonFailed" }
  | { type: "explosion"; x: number; y: number; z: number; power: number }
  | { type: "tntPrimed"; x: number; y: number; z: number }
  | { type: "attackSwung" }
  | { type: "sleepStarted" }
  | { type: "sleepDenied"; reason: "daylight" | "hostiles" | "dimension" }
  | { type: "wokeUp" }
  | { type: "playerJoined"; playerId: PlayerId }
  | { type: "playerLeft"; playerId: PlayerId }
  | { type: "tilledSoil" }
  | { type: "plantedSeed" }
  | { type: "plantedSapling" }
  | { type: "usedBoneMeal" }
  | { type: "bucketFilled"; fluid: "water" | "lava" }
  | { type: "bucketEmptied"; fluid: "water" | "lava" }
  | { type: "lavaSolidified" }
  | { type: "portalLit" }
  | { type: "portalDenied"; reason: "online" | "invalidFrame" }
  | { type: "dimensionTravel"; target: DimensionId; anchor: { x: number; y: number; z: number } }
  // Synthesized by the CLIENT session from the wire's playerDim broadcast (never
  // emitted by an engine) — the shell's toast seam for "X entered the Nether".
  | { type: "playerDimension"; playerId: PlayerId; dimension: DimensionId }
  | { type: "fishingCast"; x: number; y: number; z: number }
  | { type: "fishingBite"; x: number; y: number; z: number }
  | { type: "fishingCaught"; items: Array<{ itemId: string; count: number }>; x: number; y: number; z: number }
  | { type: "fishingReeledEmpty" }
  /** The water a bite or a catch throws up: what a friend sees of it, where the two events above are the angler's own. */
  | { type: "fishingSplash"; cause: "bite" | "catch"; x: number; y: number; z: number }
  | { type: "vehiclePlaced"; kind: VehicleKind }
  | { type: "vehiclePlaceFailed" }
  | { type: "vehicleBoarded"; kind: VehicleKind }
  | { type: "detectorToggled"; on: boolean }
  | { type: "openedStation"; station: "furnace" | "villager" | "brewing" | "enchanting" | "anvil" | "grindstone" }
  | { type: "enchanted"; enchant: EnchantmentId }
  | { type: "anvilCombined" }
  | { type: "anvilRepaired" }
  | { type: "anvilRenamed" }
  | { type: "grindstoneStripped" }
  | { type: "openedContainer" }
  | { type: "doorToggled"; open: boolean }
  | { type: "leverToggled"; on: boolean }
  | { type: "buttonPressed" }
  | { type: "plateToggled"; on: boolean }
  | { type: "lampToggled"; on: boolean }
  | { type: "breakBlocked"; reason: "containerFull" }
  | { type: "smelted" }
  | { type: "crafted"; recipeId: string }
  | { type: "advancementUnlocked"; id: string; name: string; playerId?: PlayerId }
  | { type: "mobFed"; kind: MobKind }
  | { type: "mobBred"; kind: MobKind }
  | { type: "mobTamed"; kind: MobKind; x: number; y: number; z: number }
  | { type: "petSitToggled"; kind: MobKind; sitting: boolean }
  | { type: "raidStarted"; totalWaves: number }
  | { type: "raidWaveStarted"; wave: number; totalWaves: number }
  | { type: "raidWon" }
  | { type: "raidLost" }
  | { type: "raidFailed" }
  | { type: "pickedUp"; items: Array<{ itemId: string; count: number }> };

/**
 * A GameEvent stamped with the acting player where one exists. Server rooms
 * attribute every emit (wire-compatible — the tick's `ev` already carries an
 * optional playerId) so a predicting client can tell its own echoes from
 * other players' actions; a local engine leaves events unstamped.
 */
export type AttributedGameEvent = GameEvent & { playerId?: PlayerId };

export type EmitGameEvent = (event: GameEvent) => void;
