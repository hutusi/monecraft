import { GameEngine, type DispatchOptions } from "@/lib/game/engine/GameEngine";
import { MAX_OXYGEN } from "@/lib/game/config";
import type { Command } from "@/lib/game/engine/commands";
import { isGameMode } from "@/lib/game/gameModes";
import { createMobPoseHistory, MELEE_REWIND_MAX_TICKS } from "./mobHistory";
import { createFixedTicker, TICK_SECONDS, type FixedTicker } from "@/lib/game/engine/tickDriver";
import {
  restorePlayerDimension,
  serializeEffects,
  serializeEquippedArmor,
  inventorySlotsSnapshot,
  serializeMobs,
  serializeContainers,
  serializeLootedChests,
  serializeStats
} from "@/lib/game/save";
import type { DimensionId, DimensionSection, SavedPlayer, SaveData } from "@/lib/game/types";
import { eventsFor } from "@/lib/game/engine/eventScope";
import { hasWorldPanel } from "@/lib/game/engine/players";
import type { PlayerState } from "@/lib/game/engine/state";
import { encodeServerMessage, gzipWorldSync, qAng, qPos } from "@/lib/net/codec";
import {
  CLOSE_KICKED,
  CLOSE_ROOM_FULL,
  CLOSE_SERVER_SHUTDOWN,
  CLOSE_SLOW_CLIENT,
  PROTOCOL_VERSION,
  ROOM_CAPACITY,
  type ClientMessage,
  type MobPose,
  type OpenPanel,
  type PlayerPose,
  type ProjectilePose,
  type RosterEntry,
  type SelfDelta,
  type ServerMessage,
  type TickMessage,
  type VehiclePose,
  type WorldSync
} from "@/lib/net/protocol";
import type { TicketClaims } from "@/lib/net/tickets";
import type { Persistence, WorldRecord } from "./persistence";

/**
 * One world room: an authoritative GameEngine **per active dimension** (a
 * "shard" — the overworld always; others as needed) on one fixed 20 Hz
 * ticker, fed by client poses/commands and broadcasting per-tick deltas
 * scoped to each client's dimension. Sockets are abstracted as ClientSink so
 * the whole class unit-tests with fakes; only index.ts binds it to real Bun
 * WebSockets.
 */

export type ClientSink = {
  send(data: string | Uint8Array): void;
  close(code: number, reason?: string): void;
  bufferedAmount(): number;
};

/**
 * One dimension's simulation + its per-dimension replication state. Every
 * voxel-indexed or entity-keyed structure lives here because ids and
 * coordinates only mean anything inside one engine's space — sharing a mob
 * shadow or lag-comp history across dimensions would resolve hits against
 * the wrong world.
 */
type DimensionShard = {
  dimension: DimensionId;
  engine: GameEngine;
  /** Per-tick mob positions for melee lag compensation (see handleMessage "cmd"). */
  mobHistory: ReturnType<typeof createMobPoseHistory>;
  mobShadow: Map<number, { x: number; y: number; z: number; hp: number }>;
  vehicleShadow: Map<number, { x: number; y: number; z: number; yaw: number; riderId: string | null }>;
  /** Count of live arrows broadcast last tick — drives one trailing empty `prj` frame so the client prunes the last one. */
  lastProjectileCount: number;
};

/** The per-tick broadcast data gathered from one shard, fanned out to that shard's clients only. */
type ShardTickData = {
  events: ReturnType<GameEngine["consumeEvents"]>;
  blocks: Array<[number, number]>;
  mobPoses: MobPose[];
  vehiclePoses: VehiclePose[];
  projectilePoses: ProjectilePose[];
  includeProjectiles: boolean;
};

type ClientConn = {
  playerId: string;
  name: string;
  skinId: string | null;
  role: "owner" | "member";
  /** Which dimension shard this client lives in (drives all tick fan-out + input routing). */
  dimension: DimensionId;
  /** A tick went by without its frame. Nothing repeats what that one carried, so the next frame comes with a whole worldSync. */
  missedFrame: boolean;
  sink: ClientSink;
  /** Highest pose seq applied (stale/replayed packets drop). */
  poseSeq: number;
  /** Tick of the last accepted pose (drives the clamp's elapsed time). */
  lastPoseTick: number;
  /** Per-second message budgets (reset each second-boundary tick). */
  budget: { cmd: number; chat: number; attack: number; resync: number };
  /** Sustained-backpressure strikes toward a slow-client kick. */
  slowStrikes: number;
  /** Shadow of the last self-delta sent (reference/primitive compares). */
  shadow: {
    inventory: unknown;
    equippedArmor: unknown;
    selectedSlot: number;
    hearts: number;
    hunger: number;
    oxygen: number;
    xp: number;
    isDead: boolean;
    respawnSeconds: number;
    gameMode: string;
    sleeping: boolean;
    effectsKey: string;
    mountedVehicleId: number | null;
    advancementsSize: number;
    statsSig: string;
    /** The panel as last sent. Null: no telling what their screen shows, so the next tick says. */
    panelKey: string | null;
  } | null;
  /** The open chest's slots as last sent (replaced on every move, so a reference compare finds a change). Null: no chest open. */
  containerShadow: unknown;
};

/** What this player has open in the world, or null. */
function openPanelOf(player: PlayerState): OpenPanel | null {
  if (!hasWorldPanel(player)) return null;
  return { station: player.craftingStation, profession: player.activeVillagerProfession, container: player.openContainerIndex };
}

/** Knobs only tests turn. */
export type RoomOptions = {
  /** Entries kept in the replay log. */
  commandLogSize?: number;
  /** A smaller footprint than the real 512x512, which takes most of a second to generate. */
  worldSize?: { x: number; y: number; z: number };
};

/**
 * Stats the client accrues on its own (recordTick runs on the replica), so they
 * never travel in the SelfDelta — only the event-driven counters the replica
 * can't derive (kills, blocks mined, crafts) sync.
 */
const CLIENT_LOCAL_STATS = new Set(["play_time", "distance_walked"]);

const PERSIST_INTERVAL_TICKS = 20 * 60; // 60s
const KEYFRAME_INTERVAL_TICKS = 20 * 5; // 5s
const MAX_FAILED_TICKS = 20; // 1s of nothing but errors
const DAY_INTERVAL_TICKS = 20; // 1s
const POSE_CHECKPOINT_TICKS = 20; // 1s — log pose anchors between commands
const MOB_DEADBAND_SQ = 0.05 * 0.05;
const BACKPRESSURE_SOFT_BYTES = 256 * 1024;
const BACKPRESSURE_KICK_BYTES = 1024 * 1024;
const BACKPRESSURE_KICK_STRIKES = 100; // ~5s of sustained >1MB at 20Hz
const DEFAULT_COMMAND_LOG_SIZE = 4096;
/**
 * How long an EMPTY nether shard lingers before it is persisted and dropped
 * (its ~40 MB engine freed). Long enough that a quick there-and-back doesn't
 * thrash worldgen; short enough that an abandoned nether doesn't hold memory.
 */
const DEFAULT_NETHER_SHARD_LINGER_MS = 60_000;
/**
 * Per-second cap on attack commands per client. Far above honest clicking,
 * but with lag-compensated rewind an unbounded rate would let a scripted
 * client sweep a mob's whole 900 ms position trail with varied view stamps.
 */
const MELEE_ATTACKS_PER_SECOND = 12;
/** Full-shard resends per second. A real desync needs one; this bounds a spam loop's gzip cost. */
const RESYNC_PER_SECOND = 3;

/**
 * One entry in a room's replay log: a dispatched command (with its claimed eye
 * pose, plus the v3 view stamp when present) or a periodic pose anchor. Replay
 * ignores `view` — attack-replay fidelity was already approximate (1 s pose
 * anchors); it's recorded for offline diagnosis of rewind disputes.
 */
export type CommandLogEntry =
  | { tick: number; playerId: string; dim?: DimensionId; cmd: Command; pose: { x: number; y: number; z: number; yaw: number; pitch: number }; view?: number }
  | { tick: number; playerId: string; dim?: DimensionId; pose: { x: number; y: number; z: number; yaw: number; pitch: number } };

/** A room's replay log plus the world constants needed to reconstruct it offline (see server/scripts/replay.ts). */
export type RoomLogDump = {
  worldId: string;
  seed: number;
  worldType: string;
  difficulty: string;
  hardcore: boolean;
  tick: number;
  entries: CommandLogEntry[];
};

export class Room {
  readonly worldId: string;
  /** The dimension shards this room simulates (the overworld always exists). */
  private readonly shards = new Map<DimensionId, DimensionShard>();
  private readonly clients = new Map<string, ClientConn>();
  /** Persisted slices of players who left (merged into the stored save). */
  private readonly offlinePlayers = new Map<string, SavedPlayer>();
  private readonly persistence: Persistence;
  private ticker: FixedTicker | null = null;
  private tickCount = 0;
  /** Consecutive ticks that threw (see guardedTick). */
  private failedTicks = 0;
  /**
   * Marks state a store must not miss. It is NOT the whole trigger: an occupied
   * room persists on the interval regardless (see tick()), because only five
   * mutations ever set this and a live session changes far more than that.
   */
  private dirtySinceStore = false;
  /** The in-flight store, and whether one more is owed after it. See persist(). */
  private storing: Promise<void> | null = null;
  private storeAgain = false;
  /** A store is due — the interval came round, or one was refused while ticks failed: the next good tick starts it. */
  private storeOwed = false;
  /**
   * The nether's world half from an evicted shard, re-emitted by composeSave
   * until a new shard (whose boot save carries it) supersedes it. The
   * OVERWORLD engine's own pass-through (`foreignDimensions`) is captured at
   * ITS boot and goes stale the moment a nether engine runs — this room-level
   * override is what keeps nether builds alive across shard lifecycles.
   */
  private dormantNether: DimensionSection | undefined;
  /** Wall-clock ms since the nether shard emptied of players (linger-evict clock), or null while occupied/absent. */
  private netherEmptySinceMs: number | null = null;
  private readonly netherLingerMs = Number.parseInt(process.env.NETHER_SHARD_LINGER_MS ?? "", 10) || DEFAULT_NETHER_SHARD_LINGER_MS;
  /** Wall-clock ms when the room became empty (idle-eviction clock), or null while occupied. */
  emptySinceMs: number | null;
  /** p95-ish diagnostics: the slowest tick of the last window. */
  private slowestTickMs = 0;
  /**
   * Total bytes sent downstream (monotonic); diagnostics reports the delta
   * since its last read. Counts PRE-compression payload sizes — Bun exposes
   * no per-send compressed size, so with permessage-deflate negotiated the
   * real wire usage is smaller than `kbOutPerSec` suggests (documented in
   * tuning.md; check Fly egress metrics for wire-accurate numbers).
   */
  private bytesOut = 0;
  private lastDiagBytes = 0;
  private lastDiagTick = 0;
  /** Rolling replay log: recent commands + pose anchors (ring-bounded). */
  private readonly commandLog: CommandLogEntry[] = [];
  private readonly commandLogSize: number;
  private readonly worldSize: RoomOptions["worldSize"];

  constructor(
    record: WorldRecord,
    persistence: Persistence,
    private readonly now: () => number = () => Date.now(),
    options: RoomOptions = {}
  ) {
    this.worldId = record.id;
    this.persistence = persistence;
    this.commandLogSize = options.commandLogSize ?? (Number.parseInt(process.env.COMMAND_LOG_SIZE ?? "", 10) || DEFAULT_COMMAND_LOG_SIZE);
    this.worldSize = options.worldSize;
    this.shards.set(
      "overworld",
      this.makeShard(
        "overworld",
        new GameEngine({
          save: record.save,
          seed: record.seed,
          worldType: record.worldType as never,
          difficulty: record.difficulty as never,
          hardcore: record.hardcore,
          // Explicit: without the override the engine falls back to the
          // save's FIRST player slice, and a world persisted while everyone
          // was in the nether would boot its "overworld" shard as a nether
          // engine — corrupting both world halves on the next persist.
          dimension: "overworld",
          authority: "server",
          headless: true,
          bootPlayer: false,
          worldSize: this.worldSize
        })
      )
    );
    for (const saved of record.save?.players ?? []) this.offlinePlayers.set(saved.id, saved);
    this.emptySinceMs = this.now();
  }

  /** The overworld shard's engine — the room's anchor world (registry checks, replay constants, tests). */
  get engine(): GameEngine {
    return this.overworld.engine;
  }

  private get overworld(): DimensionShard {
    return this.shards.get("overworld")!;
  }

  private shardOf(conn: ClientConn): DimensionShard {
    return this.shards.get(conn.dimension) ?? this.overworld;
  }

  private makeShard(dimension: DimensionId, engine: GameEngine): DimensionShard {
    return { dimension, engine, mobHistory: createMobPoseHistory(), mobShadow: new Map(), vehicleShadow: new Map(), lastProjectileCount: 0 };
  }

  /**
   * The shard for a dimension, booting its engine on first demand (a portal
   * travel or a join-in-nether). Construction is synchronous — one worldgen
   * pass, no light bake (headless) — a one-time hitch on the shared tick
   * thread, same class as a room load. The boot save is the composed CURRENT
   * world so the new engine sees the freshest nether section and difficulty.
   */
  private ensureShard(dimension: DimensionId): DimensionShard {
    const existing = this.shards.get(dimension);
    if (existing) return existing;
    const base = this.overworld.engine;
    const shard = this.makeShard(
      dimension,
      new GameEngine({
        save: this.composeSave(),
        dimension,
        authority: "server",
        headless: true,
        bootPlayer: false,
        worldSize: this.worldSize
      })
    );
    this.shards.set(dimension, shard);
    this.netherEmptySinceMs = null;
    // Mirror world time immediately (the save carried it, but be explicit).
    shard.engine.state.dayClock = base.state.dayClock;
    return shard;
  }

  /**
   * The whole world as one save: the overworld engine's serialize (its own
   * top-level world half) with the LIVE nether shard's section and players
   * layered on — or the dormant section from an evicted shard. Overrides the
   * overworld engine's boot-captured pass-through, which is stale by now (the
   * drift-trap comment on `dormantNether`).
   */
  private composeSave(): SaveData {
    const save = this.overworld.engine.serialize();
    const nether = this.shards.get("nether");
    if (nether) {
      const netherSave = nether.engine.serialize();
      const section = netherSave.dimensions?.nether;
      if (section) save.dimensions = { ...save.dimensions, nether: section };
      save.players = [...save.players, ...netherSave.players];
    } else if (this.dormantNether) {
      save.dimensions = { ...save.dimensions, nether: this.dormantNether };
    }
    return save;
  }

  /**
   * The travel handoff: moves a player between dimension shards. The slice
   * crosses whole (inventory, xp, effects — serializePlayer/addPlayer are the
   * same machinery leave/join use); position is replaced by the target-side
   * arrival portal, latched so they don't immediately bounce back. Mobs
   * (pets included) and vehicles stay behind — they are dimension state.
   *
   * A trip that fails is the traveler's alone: it neither fails the tick nor
   * costs them anything. What is likeliest to fail (booting the target world,
   * building the portal) runs before they are touched, so they simply stay. From
   * there until they are seated, their slice sits with the offline players, where
   * a save and a rejoin both look.
   */
  private travelPlayer(playerId: string, from: DimensionShard, target: DimensionId, anchor: { x: number; y: number; z: number }): void {
    const conn = this.clients.get(playerId);
    if (!conn || conn.dimension !== from.dimension) return; // left or already handed off
    try {
      const shard = this.ensureShard(target);
      const arrival = shard.engine.ensureArrival(anchor);
      const slice = from.engine.removePlayer(playerId);
      if (!slice) return;
      this.offlinePlayers.set(playerId, slice);
      const player = shard.engine.addPlayer({ id: playerId, restore: slice });
      this.offlinePlayers.delete(playerId);
      this.arrive(conn, shard, player, arrival);
    } catch (error) {
      console.error(`room ${this.worldId}: ${playerId}'s trip to the ${target} failed:`, error);
      if (from.engine.state.players.has(playerId)) return; // never left
      conn.sink.close(1011, "travel failed"); // retryable: rejoining seats them from the slice
      this.leave(playerId);
    }
  }

  /** The traveler is seated in the target engine: put them in the portal and tell everyone. */
  private arrive(conn: ClientConn, shard: DimensionShard, player: PlayerState, pos: { x: number; y: number; z: number }): void {
    player.position.set(pos.x + 0.5, pos.y, pos.z + 0.5);
    player.velocity.set(0, 0, 0);
    player.onGround = false;
    // Arriving INSIDE a portal: latch the dwell or the return trip fires in 3s.
    player.timers.portalLatched = true;
    player.timers.portalDwellSeconds = 0;
    conn.dimension = shard.dimension;
    conn.lastPoseTick = this.tickCount;
    this.dirtySinceStore = true;
    shard.engine.recordArrival(conn.playerId, pos);
    // `dim` first (the client swaps its replica), then the world to fill it with.
    conn.sink.send(encodeServerMessage({ t: "dim", dimension: shard.dimension, tick: this.tickCount, dayClock: shard.engine.state.dayClock }));
    this.sendWorldSync(conn);
    this.broadcast({ t: "playerDim", id: conn.playerId, dimension: shard.dimension });
  }

  /**
   * The client's whole world as of now; everything it held before is replaced.
   * Snapshot and send are one step, so the frames before and after it leave no
   * gap: ticks run back to back after a stall, and one of them slipping in
   * between would be in neither.
   */
  private sendWorldSync(conn: ClientConn): void {
    const bytes = gzipWorldSync(this.buildWorldSync(this.shardOf(conn)));
    this.bytesOut += bytes.length;
    conn.sink.send(bytes);
    conn.missedFrame = false;
    conn.shadow = null; // full SelfDelta with the next tick
    conn.containerShadow = null; // and the open chest with it
  }

  /**
   * Persist-and-drop an empty nether shard after the linger window: the ~40 MB
   * engine is the price of an OCCUPIED nether, not a visited-once one. The
   * section survives as `dormantNether` (and in the stored save); the next
   * travel reboots the shard from it.
   */
  private sweepNetherShard(): void {
    const shard = this.shards.get("nether");
    if (!shard) return;
    let occupied = false;
    for (const conn of this.clients.values()) if (conn.dimension === "nether") occupied = true;
    if (occupied) {
      this.netherEmptySinceMs = null;
      return;
    }
    if (this.netherEmptySinceMs === null) {
      this.netherEmptySinceMs = this.now();
      return;
    }
    if (this.now() - this.netherEmptySinceMs < this.netherLingerMs) return;
    this.dormantNether = shard.engine.serialize().dimensions?.nether ?? this.dormantNether;
    this.shards.delete("nether");
    this.netherEmptySinceMs = null;
    this.dirtySinceStore = true;
  }

  /** Starts the 20 Hz ticker (the registry calls this once after construction). `onFault`: the simulation keeps throwing — drop this room. */
  start(onFault: () => void = () => {}): void {
    this.ticker = createFixedTicker({ onTick: (dt) => this.guardedTick(dt, onFault), now: () => this.now() });
  }

  /**
   * One tick that can't take its neighbours down: the timer callback is shared
   * process-wide ground, and an escaping throw would exit the process with every
   * other room in it. An isolated failure costs one tick; a run of them means
   * this world's state is broken, and the room is handed back to be dropped.
   */
  private guardedTick(dt: number, onFault: () => void): void {
    if (this.failedTicks >= MAX_FAILED_TICKS) return; // already faulted; a catch-up burst may still be draining
    try {
      this.tick(dt);
    } catch (error) {
      for (const conn of this.clients.values()) conn.missedFrame = true;
      this.failedTicks += 1;
      if (this.failedTicks === 1) console.error(`room ${this.worldId} tick ${this.tickCount} failed:`, error);
      if (this.failedTicks === MAX_FAILED_TICKS) onFault();
    }
  }

  playerCount(): number {
    return this.clients.size;
  }

  diagnostics(): { worldId: string; players: number; tick: number; slowestTickMs: number; kbOutPerSec: number } {
    // Bandwidth over the window since the last read (not a lifetime average).
    const windowTicks = Math.max(1, this.tickCount - this.lastDiagTick);
    const windowBytes = this.bytesOut - this.lastDiagBytes;
    this.lastDiagTick = this.tickCount;
    this.lastDiagBytes = this.bytesOut;
    return {
      worldId: this.worldId,
      players: this.clients.size,
      tick: this.tickCount,
      slowestTickMs: Math.round(this.slowestTickMs * 100) / 100,
      kbOutPerSec: Math.round((windowBytes / 1024 / (windowTicks * TICK_SECONDS)) * 10) / 10
    };
  }

  /** The replay log + world constants (admin-only; drives server/scripts/replay.ts). */
  logDump(): RoomLogDump {
    return {
      worldId: this.worldId,
      seed: this.engine.state.world.seed,
      worldType: this.engine.worldTypeName,
      difficulty: this.engine.state.difficulty,
      hardcore: this.engine.state.hardcore,
      tick: this.tickCount,
      entries: [...this.commandLog]
    };
  }

  private recordLog(entry: CommandLogEntry): void {
    this.commandLog.push(entry);
    if (this.commandLog.length > this.commandLogSize) this.commandLog.splice(0, this.commandLog.length - this.commandLogSize);
  }

  /** Admits a verified ticket onto a socket: joins the engine and syncs the world. False: refused. */
  async join(claims: TicketClaims, sink: ClientSink): Promise<boolean> {
    // A reconnecting member already owns a slot — only a genuinely NEW player
    // counts against capacity, so a dropped socket can always come back.
    const reconnecting = this.clients.has(claims.sub);
    if (!reconnecting && this.clients.size >= ROOM_CAPACITY) {
      sink.close(CLOSE_ROOM_FULL, "room full");
      return false;
    }
    // A reconnect replaces the old socket (the stale one is closed silently).
    const replaced = this.clients.get(claims.sub);
    replaced?.sink.close(CLOSE_KICKED, "replaced by a new connection");
    this.clients.delete(claims.sub);

    const restore = this.offlinePlayers.get(claims.sub) ?? null;
    // Seat the player where their slice left them — a player who left (or was
    // kicked) in the nether rejoins there, booting the shard if needed. One whose
    // old socket was still open never left: they have no slice, and are standing
    // in the world that connection was in.
    const shard = this.ensureShard(restore ? restorePlayerDimension(restore) : (replaced?.dimension ?? "overworld"));
    // First-time joiners take the WORLD's game mode from the ticket (the web
    // app owns that row; this server may have no database). A returning
    // player's slice outranks it inside addPlayer's restore.
    const player = shard.engine.addPlayer({ id: claims.sub, ...(isGameMode(claims.gm) ? { gameMode: claims.gm } : {}), restore });
    this.offlinePlayers.delete(claims.sub);
    this.dirtySinceStore = true;

    const conn: ClientConn = {
      playerId: claims.sub,
      name: claims.name,
      skinId: claims.skinId,
      role: claims.role,
      dimension: shard.dimension,
      missedFrame: false,
      sink,
      poseSeq: -1,
      lastPoseTick: this.tickCount,
      budget: { cmd: 0, chat: 0, attack: 0, resync: 0 },
      slowStrikes: 0,
      shadow: null,
      containerShadow: null
    };
    this.clients.set(claims.sub, conn);
    this.emptySinceMs = null;

    sink.send(
      encodeServerMessage({
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        playerId: claims.sub,
        worldId: this.worldId,
        seed: shard.engine.state.world.seed,
        worldType: shard.engine.worldTypeName,
        difficulty: shard.engine.state.difficulty,
        hardcore: shard.engine.state.hardcore,
        dayClock: shard.engine.state.dayClock,
        tick: this.tickCount,
        role: claims.role,
        dimension: conn.dimension,
        players: this.roster()
      })
    );
    this.sendWorldSync(conn);
    this.broadcast({ t: "playerJoined", player: this.rosterEntry(player, conn) }, claims.sub);
    return true;
  }

  /** Owner-initiated eject: close the socket with a fatal code so the client won't retry, then leave. Returns false if not present. */
  kick(playerId: string): boolean {
    const conn = this.clients.get(playerId);
    if (!conn) return false;
    conn.sink.close(CLOSE_KICKED, "removed by the world owner");
    this.leave(playerId);
    return true;
  }

  /**
   * Removes a player (socket closed or kicked); persists their slice into the
   * offline set. `sink` scopes the leave to one SOCKET: a reconnect replaces
   * the old conn before the old socket's close event fires, and that stale
   * close must not tear down the fresh session it no longer owns. No sink
   * (a kick, shutdown) always removes.
   */
  leave(playerId: string, sink?: ClientSink): void {
    const conn = this.clients.get(playerId);
    if (!conn) return;
    if (sink && conn.sink !== sink) return; // a replaced socket's late close
    this.clients.delete(playerId);
    // Remove from THEIR shard — the slice self-stamps its dimension, so a
    // player who leaves in the nether rejoins there.
    const saved = this.shardOf(conn).engine.removePlayer(playerId);
    if (saved) this.offlinePlayers.set(playerId, saved);
    this.dirtySinceStore = true;
    this.broadcast({ t: "playerLeft", id: playerId });
    if (this.clients.size === 0) this.emptySinceMs = this.now();
  }

  /** One validated client frame. */
  async handleMessage(playerId: string, message: ClientMessage): Promise<void> {
    const conn = this.clients.get(playerId);
    if (!conn) return;
    switch (message.t) {
      case "pose": {
        // The travel race guard: a frame in flight when this player's
        // dimension swapped describes the world they LEFT — drop it silently
        // (a forcePose here would fight the client's own swap-in-progress).
        if (message.d !== conn.dimension) return;
        if (message.seq <= conn.poseSeq) return; // stale or replayed
        conn.poseSeq = message.seq;
        const shard = this.shardOf(conn);
        const elapsed = Math.max(1, this.tickCount - conn.lastPoseTick) * TICK_SECONDS;
        const { accepted } = shard.engine.applyRemotePose(playerId, message, elapsed);
        shard.engine.setPlayerInput(playerId, { move: message.move, mineHeld: message.mineHeld });
        if (accepted) {
          conn.lastPoseTick = this.tickCount;
        } else {
          const player = shard.engine.state.players.get(playerId);
          // A mounted player's position is server-owned and streamed via the
          // self-delta; don't fight that with forcePose (the reject there is
          // "ignore the stream", not "you desynced"). Only correct real desync.
          if (player && player.mountedVehicleId === null) {
            conn.sink.send(
              encodeServerMessage({
                t: "forcePose",
                x: player.position.x,
                y: player.position.y,
                z: player.position.z,
                yaw: player.yaw,
                pitch: player.pitch
              })
            );
          }
        }
        return;
      }
      case "cmd": {
        // Same travel race guard as the pose stream: a command aimed in the
        // world the sender just left must not raycast into this one.
        if (message.d !== conn.dimension) return;
        if (conn.budget.cmd >= 60) return; // per-second flood guard
        conn.budget.cmd += 1;
        if (message.cmd.type === "attack") {
          if (conn.budget.attack >= MELEE_ATTACKS_PER_SECOND) return;
          conn.budget.attack += 1;
        }
        // Room-wide settings are the owner's call, not any member's.
        if ((message.cmd.type === "setDifficulty" || message.cmd.type === "setGameMode") && conn.role !== "owner") return;
        const shard = this.shardOf(conn);
        // Apply the claimed pose (same clamps as the stream) so the command's
        // raycast happens from where the client actually stood/aimed.
        const elapsed = Math.max(1, this.tickCount - conn.lastPoseTick) * TICK_SECONDS;
        const { accepted } = shard.engine.applyRemotePose(
          playerId,
          { ...message.pose, onGround: shard.engine.state.players.get(playerId)?.onGround ?? false },
          elapsed
        );
        // Advance the pose clock on an accepted cmd pose too — otherwise a
        // client sending only cmds lets `elapsed` grow and inflate the clamp.
        if (accepted) conn.lastPoseTick = this.tickCount;
        this.recordLog({
          tick: this.tickCount,
          playerId,
          dim: conn.dimension,
          cmd: message.cmd,
          pose: message.pose,
          ...(message.view !== undefined ? { view: message.view } : {})
        });
        // The owner's difficulty is WORLD state: mirror it into every other
        // shard so e.g. Peaceful despawns hostiles in the nether too.
        if (message.cmd.type === "setDifficulty") {
          for (const other of this.shards.values()) {
            if (other !== shard) other.engine.setWorldDifficulty(message.cmd.difficulty);
          }
        }
        // Melee lag compensation: a stamped attack rewinds TARGET SELECTION to
        // the tick the attacker was rendering, clamped into the rewind window.
        // Everything degrades to live behavior: unstamped/future/too-stale
        // stamps, mobs without history (spawned since), non-attack commands.
        // The history ring is the SHARD's — ids/positions only mean anything
        // inside one dimension's space.
        let opts: DispatchOptions | undefined;
        if (message.cmd.type === "attack" && message.view !== undefined) {
          const viewTick = Math.round(message.view / (TICK_SECONDS * 1000));
          const rewindTick = Math.min(this.tickCount, Math.max(viewTick, this.tickCount - MELEE_REWIND_MAX_TICKS));
          if (rewindTick < this.tickCount) {
            opts = { mobPosOf: (mob) => shard.mobHistory.positionAt(rewindTick, mob.id) ?? mob.position };
          }
        }
        shard.engine.dispatch(message.cmd, playerId, opts);
        // The client closed its panel before telling us, but a tick already on its
        // way may open it there again, and they may reopen it before our next one.
        // Whichever it was, the next tick states what is open, so both sides agree.
        if (message.cmd.type === "closePanels") {
          if (conn.shadow) conn.shadow.panelKey = null;
          conn.containerShadow = null;
        }
        return;
      }
      case "chat": {
        if (conn.budget.chat >= 3) return;
        conn.budget.chat += 1;
        this.broadcast({ t: "chat", from: playerId, name: conn.name, text: message.text });
        return;
      }
      case "ping": {
        conn.sink.send(encodeServerMessage({ t: "pong", id: message.id, tMs: message.tMs, serverTick: this.tickCount }));
        return;
      }
      case "resync": {
        this.resync(conn);
        return;
      }
      case "kick": {
        // Owner-only, re-checked against the signed ticket role (same gate as the
        // owner-wide settings). Can't kick yourself; kick() no-ops on a stranger.
        if (conn.role !== "owner" || message.targetId === playerId) return;
        this.kick(message.targetId);
        return;
      }
      case "hello":
        return; // already admitted; ignore
    }
  }

  /**
   * Repairs a replica that may have drifted: the client asked, or missed a frame.
   * Budgeted like cmd/chat/attack: each one serializes and gzips the whole shard
   * diff on the 20 Hz tick every room in the process shares, so neither a spam
   * loop nor a tick that keeps failing may stack them. A couple per second is
   * plenty for a genuine recovery; past that it waits for the next second.
   */
  private resync(conn: ClientConn): void {
    if (conn.budget.resync >= RESYNC_PER_SECOND) return;
    conn.budget.resync += 1;
    this.sendWorldSync(conn);
  }

  /**
   * Terminal drain: QUIESCE first, then persist. The room must be frozen before
   * its final snapshot — stop the ticker and move every live player to an offline
   * slice — or the ticker keeps advancing and clients keep sending during the DB
   * write, and those changes (an XP gain, a block edit) never make the snapshot.
   * (Idle eviction is the opposite order — persist while live so a join gets the
   * live room — but there the room is empty, so there is nothing to quiesce.)
   */
  async shutdown(): Promise<void> {
    // One more tick decides whether a failure just now was a hiccup, or everyone
    // here would lose the minute since the last save to it.
    if (this.failedTicks > 0) this.guardedTick(TICK_SECONDS, () => {});
    this.stop();
    await this.persist();
  }

  /** Stops the tick loop and closes every socket — no persist (the caller owns that). */
  stop(code: number = CLOSE_SERVER_SHUTDOWN, reason = "server restarting"): void {
    this.ticker?.stop();
    for (const conn of this.clients.values()) conn.sink.close(code, reason);
    for (const playerId of [...this.clients.keys()]) this.leave(playerId);
  }

  /**
   * Stops for good without a final save: the simulation is broken, so its state
   * isn't worth keeping, and refuseWhileFailing sees to that. A store already
   * under way was composed before that and is left to finish; this resolves once
   * it has, because until then the database still holds the older world.
   */
  async abandon(code: number, reason: string): Promise<void> {
    const storing = this.storing;
    try {
      this.stop(code, reason);
    } finally {
      await storing?.catch(() => {}); // whoever asked for it reports it
    }
  }

  /**
   * Persists the full world, coalescing with any store already in flight.
   *
   * One store runs at a time: composing + gzipping a whole world is expensive,
   * and two overlapping UPDATEs race with no version guard — the loser is
   * silently overwritten, and out of order the OLDER snapshot can be the one
   * that lands. A request made mid-store queues exactly one follow-up (a third
   * would compose the same state again), so the awaited promise always resolves
   * on a store that saw the caller's state. That is what lets shutdown() await
   * this and be sure the final state is down. Rejects when there was no such
   * store: the write failed, or ticks are failing (see refuseWhileFailing).
   */
  async persist(): Promise<void> {
    if (this.storing) {
      this.storeAgain = true;
      return this.storing;
    }
    this.refuseWhileFailing(); // before this counts as a store others can join
    this.storing = (async () => {
      try {
        do {
          this.storeAgain = false;
          await this.storeOnce();
        } while (this.storeAgain);
      } finally {
        this.storing = null;
      }
    })();
    return this.storing;
  }

  /**
   * Ends every good tick: the interval store, or one refused while ticks failed.
   *
   * An OCCUPIED room persists on the interval whatever the dirty flag says. The
   * flag is set by exactly five things (travel, shard evict, join, leave, and
   * block-edit events) — while a live session also moves inventory, health,
   * hunger, effects, XP, statistics, advancements, mobs, containers and
   * position, none of which mark anything. A crash could therefore drop a long
   * stretch of progress that involved no block edit. Chasing every mutation site
   * is a list to keep in sync forever and one omission is a silent loss, so
   * presence is the trigger and the flag only decides whether an EMPTY room
   * still owes a write (block edits then everyone left).
   */
  private storeIfOwed(): void {
    if (!this.storeOwed) return;
    this.storeOwed = false; // handed over; storeOnce owes it again if it is refused
    if (this.clients.size === 0 && !this.dirtySinceStore) return;
    // Report, don't drop: occupied rooms persist EVERY interval, so a DB outage
    // would otherwise emit an unhandled rejection each minute on the shared
    // process. storeOnce already re-marked the room dirty for the next retry.
    void this.persist().catch((err) => console.error(`room ${this.worldId} persist failed:`, err));
  }

  /**
   * Bars every store from the first tick that throws until one works again: the
   * state may be half-way through a change, and storing that would replace a
   * save known to be good. Retiring the room only comes 20 ticks in, long enough
   * for a queued store or a shutdown to slip through. A refused store is owed,
   * not dropped: the next good tick makes up for it.
   */
  private refuseWhileFailing(): void {
    if (this.failedTicks === 0) return;
    this.storeOwed = true;
    this.dirtySinceStore = true; // someone asked for it, so an empty room owes it too
    throw new Error("the simulation is failing; keeping the last save");
  }

  /** One store of the full world (every shard's half, live players merged with offline slices). */
  private async storeOnce(): Promise<void> {
    this.refuseWhileFailing(); // again: a queued store starts long after it was asked for
    const save = this.composeSave();
    for (const [id, saved] of this.offlinePlayers) {
      if (!save.players.some((p) => p.id === id)) save.players.push(saved);
    }
    this.storeOwed = false;
    // Clear against the snapshot we just took, not against whatever is true when
    // the write returns: a mutation landing mid-write must survive as dirty, or
    // clearing here would swallow it until the next unrelated block edit.
    this.dirtySinceStore = false;
    const bun = Bun as unknown as { gzipSync(d: Uint8Array): Uint8Array };
    const blob = bun.gzipSync(new TextEncoder().encode(JSON.stringify(save)));
    try {
      await this.persistence.storeWorld(this.worldId, blob, save.version);
    } catch (err) {
      this.dirtySinceStore = true; // the write never landed — retry on the next interval
      throw err;
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private tick(dt: number): void {
    const started = this.now();
    this.tickCount += 1;
    // Noted before anything can throw: decided at the end of the tick, a failure
    // on exactly this one would skip the save for another minute.
    if (this.tickCount % PERSIST_INTERVAL_TICKS === 0) this.storeOwed = true;
    if (this.tickCount % 20 === 0) {
      for (const conn of this.clients.values()) conn.budget = { cmd: 0, chat: 0, attack: 0, resync: 0 };
    }

    // Step every shard and gather its per-tick broadcast data. Coordinates,
    // ids, and events only mean anything inside one dimension's space, so
    // each client receives exactly their own shard's channels.
    const travels: Array<{ playerId: string; from: DimensionShard; target: DimensionId; anchor: { x: number; y: number; z: number } }> = [];
    const perShard = new Map<DimensionId, ShardTickData>();
    for (const shard of this.shards.values()) {
      // World time is owned by the overworld engine (which steps first —
      // insertion order); mirror it into the others before they step so a
      // sleep-skip's clock jump reaches the nether the same tick.
      if (shard.dimension !== "overworld") shard.engine.state.dayClock = this.overworld.engine.state.dayClock;
      shard.engine.step(dt);
      // Post-step positions: exactly what this tick's mp/keyframe broadcasts,
      // i.e. the timeline the client's interpolation buffers (and view stamps)
      // live on.
      shard.mobHistory.record(this.tickCount, shard.engine.state.mobs);
      // dimensionTravel is the room's cue to hand the player between shards —
      // it never broadcasts (the traveler gets `dim`, everyone else playerDim).
      const events = shard.engine.consumeEvents().filter((e) => {
        if (e.type !== "dimensionTravel") return true;
        if (e.playerId) travels.push({ playerId: e.playerId, from: shard, target: e.target, anchor: e.anchor });
        return false;
      });
      const blocks = shard.engine.state.blockChanges.drainEdits();
      if (events.some((e) => e.type === "blockPlaced" || e.type === "blockBroken" || e.type === "explosion")) this.dirtySinceStore = true;
      const projectilePoses = this.collectProjectilePoses(shard);
      // Send a trailing empty `prj` the tick the last arrow clears so clients prune it.
      const includeProjectiles = projectilePoses.length > 0 || shard.lastProjectileCount > 0;
      shard.lastProjectileCount = projectilePoses.length;
      perShard.set(shard.dimension, {
        events,
        blocks,
        mobPoses: this.collectMobPoses(shard, false),
        vehiclePoses: this.collectVehiclePoses(shard, false),
        projectilePoses,
        includeProjectiles
      });
    }
    // The day clock is world time, owned by the overworld shard.
    const day = this.tickCount % DAY_INTERVAL_TICKS === 0 ? this.overworld.engine.state.dayClock : undefined;

    for (const conn of this.clients.values()) {
      const buffered = conn.sink.bufferedAmount();
      if (buffered > BACKPRESSURE_KICK_BYTES) {
        conn.slowStrikes += 1;
        if (conn.slowStrikes > BACKPRESSURE_KICK_STRIKES) {
          conn.sink.close(CLOSE_SLOW_CLIENT, "client cannot keep up");
          this.leave(conn.playerId);
        }
        conn.missedFrame = true;
        continue;
      }
      conn.slowStrikes = 0;
      const shed = buffered > BACKPRESSURE_SOFT_BYTES;
      if (conn.missedFrame && !shed) this.resync(conn);
      const data = perShard.get(conn.dimension)!; // no one changes shards between the step and here
      this.sendOpenContainer(conn); // ahead of the tick that opens the panel, which then never shows an empty chest
      const message: TickMessage = {
        t: "tick",
        n: this.tickCount,
        ...(data.blocks.length > 0 ? { blocks: data.blocks } : {}),
        ev: eventsFor(conn.playerId, data.events),
        pp: shed ? [] : this.collectPlayerPoses(this.shardOf(conn), conn.playerId),
        mp: shed ? [] : data.mobPoses,
        ...(!shed && data.vehiclePoses.length > 0 ? { vp: data.vehiclePoses } : {}),
        ...(!shed && data.includeProjectiles ? { prj: data.projectilePoses } : {}),
        ...(day !== undefined ? { day } : {}),
        ...(this.buildSelfDelta(conn) ?? {})
      };
      const encoded = encodeServerMessage(message);
      this.bytesOut += encoded.length;
      conn.sink.send(encoded);
    }

    // Hand travelers between shards once everyone, them included, has this
    // tick's frame for the world they were in during it. What the handoff itself
    // changes (the arrival portal's blocks) goes out next tick, and the
    // traveler's worldSync has it already.
    for (const travel of travels) this.travelPlayer(travel.playerId, travel.from, travel.target, travel.anchor);

    // Pose anchors between commands keep an offline replay's positions aligned.
    if (this.tickCount % POSE_CHECKPOINT_TICKS === 0) {
      for (const shard of this.shards.values()) {
        for (const player of shard.engine.state.players.values()) {
          this.recordLog({
            tick: this.tickCount,
            playerId: player.id,
            dim: shard.dimension,
            pose: { x: player.position.x, y: player.position.y, z: player.position.z, yaw: player.yaw, pitch: player.pitch }
          });
        }
      }
    }

    if (this.tickCount % KEYFRAME_INTERVAL_TICKS === 0 && this.clients.size > 0) {
      // Keyframes prune by absence, so each one must reach ONLY its own
      // dimension's clients — a cross-dimension keyframe would mass-delete
      // every mob on the recipient's replica.
      for (const shard of this.shards.values()) {
        this.broadcastToDimension(shard.dimension, { t: "mobsKeyframe", n: this.tickCount, mobs: this.collectMobPoses(shard, true) });
      }
    }
    this.sweepNetherShard();
    this.failedTicks = 0; // everything that can throw is behind us
    this.storeIfOwed();
    this.slowestTickMs = Math.max(this.slowestTickMs * 0.99, this.now() - started);
  }

  /** The FULL roster (all dimensions — each entry carries its `dim` tag; clients filter their replicas by it). */
  private roster(): RosterEntry[] {
    const out: RosterEntry[] = [];
    for (const conn of this.clients.values()) {
      const player = this.shardOf(conn).engine.state.players.get(conn.playerId);
      if (player) out.push(this.rosterEntry(player, conn));
    }
    return out;
  }

  private rosterEntry(player: PlayerState, conn: ClientConn): RosterEntry {
    return {
      id: player.id,
      name: conn.name,
      skinId: conn.skinId,
      dim: conn.dimension,
      x: qPos(player.position.x),
      y: qPos(player.position.y),
      z: qPos(player.position.z),
      yaw: qAng(player.yaw)
    };
  }

  private buildWorldSync(shard: DimensionShard): WorldSync {
    const state = shard.engine.state;
    return {
      t: "worldSync",
      tick: this.tickCount,
      dimension: shard.dimension,
      dayClock: state.dayClock,
      changes: state.blockChanges.changes(),
      blockEntities: serializeContainers(state.containers),
      lootedChests: serializeLootedChests(state.lootedWorldgenChests),
      mobs: serializeMobs(state.mobs),
      liveMobs: this.collectMobPoses(shard, true),
      vehicles: this.collectVehiclePoses(shard, true),
      projectiles: this.collectProjectilePoses(shard),
      players: this.roster()
    };
  }

  private collectPlayerPoses(shard: DimensionShard, except: string): PlayerPose[] {
    const out: PlayerPose[] = [];
    for (const player of shard.engine.state.players.values()) {
      if (player.id === except) continue;
      out.push({
        id: player.id,
        x: qPos(player.position.x),
        y: qPos(player.position.y),
        z: qPos(player.position.z),
        yaw: qAng(player.yaw),
        pitch: qAng(player.pitch)
      });
    }
    return out;
  }

  private collectMobPoses(shard: DimensionShard, keyframe: boolean): MobPose[] {
    const out: MobPose[] = [];
    for (const mob of shard.engine.state.mobs) {
      const shadow = shard.mobShadow.get(mob.id);
      const moved =
        !shadow ||
        (mob.position.x - shadow.x) ** 2 + (mob.position.y - shadow.y) ** 2 + (mob.position.z - shadow.z) ** 2 > MOB_DEADBAND_SQ ||
        mob.hp !== shadow.hp;
      // Delta frames go at half rate (10 Hz) — keyframes always carry everything.
      if (!keyframe && (!moved || this.tickCount % 2 !== 0)) continue;
      shard.mobShadow.set(mob.id, { x: mob.position.x, y: mob.position.y, z: mob.position.z, hp: mob.hp });
      out.push({
        id: mob.id,
        kind: mob.kind,
        hostile: mob.hostile,
        x: qPos(mob.position.x),
        y: qPos(mob.position.y),
        z: qPos(mob.position.z),
        yaw: qAng(mob.yaw),
        hp: mob.hp,
        moveSpeed: mob.moveSpeed
      });
    }
    if (keyframe) {
      const alive = new Set(shard.engine.state.mobs.map((m) => m.id));
      for (const id of shard.mobShadow.keys()) if (!alive.has(id)) shard.mobShadow.delete(id);
    }
    return out;
  }

  /**
   * Vehicle poses. `force` (join sync) emits every boat; otherwise only those
   * whose position/yaw/rider changed since the last broadcast (deadband — a
   * parked raft costs nothing). Vehicles never despawn, so no absence-pruning.
   */
  private collectVehiclePoses(shard: DimensionShard, force: boolean): VehiclePose[] {
    const out: VehiclePose[] = [];
    for (const vehicle of shard.engine.state.vehicles) {
      const riderId = vehicle.rider;
      const shadow = shard.vehicleShadow.get(vehicle.id);
      const moved =
        !shadow ||
        (vehicle.position.x - shadow.x) ** 2 + (vehicle.position.y - shadow.y) ** 2 + (vehicle.position.z - shadow.z) ** 2 > MOB_DEADBAND_SQ ||
        vehicle.yaw !== shadow.yaw ||
        riderId !== shadow.riderId;
      if (!force && !moved) continue;
      shard.vehicleShadow.set(vehicle.id, { x: vehicle.position.x, y: vehicle.position.y, z: vehicle.position.z, yaw: vehicle.yaw, riderId });
      out.push({
        id: vehicle.id,
        kind: vehicle.kind,
        x: qPos(vehicle.position.x),
        y: qPos(vehicle.position.y),
        z: qPos(vehicle.position.z),
        yaw: qAng(vehicle.yaw),
        riderId
      });
    }
    return out;
  }

  /** Every live arrow, full state each tick (they're few and fast — no deadband; the client snaps and prunes by absence). */
  private collectProjectilePoses(shard: DimensionShard): ProjectilePose[] {
    return shard.engine.state.projectiles.map((p) => ({
      id: p.id,
      x: qPos(p.position.x),
      y: qPos(p.position.y),
      z: qPos(p.position.z),
      // Velocity only orients the client's arrow mesh — position-grade
      // precision (2 dp) is ample even for a slow arrow at arc's end.
      vx: qPos(p.velocity.x),
      vy: qPos(p.velocity.y),
      vz: qPos(p.velocity.z)
    }));
  }

  /** Sends the chest this client has open, if they haven't seen it as it is now. Two players can have the same one open. */
  private sendOpenContainer(conn: ClientConn): void {
    const { state } = this.shardOf(conn).engine;
    const index = state.players.get(conn.playerId)?.openContainerIndex ?? null;
    const slots = index === null ? null : (state.containers.get(index) ?? null);
    if (index !== null && slots && slots !== conn.containerShadow) {
      const encoded = encodeServerMessage({ t: "container", index, slots: inventorySlotsSnapshot(slots) });
      this.bytesOut += encoded.length;
      conn.sink.send(encoded);
    }
    conn.containerShadow = slots;
  }

  private buildSelfDelta(conn: ClientConn): { self: SelfDelta } | null {
    const player = this.shardOf(conn).engine.state.players.get(conn.playerId);
    if (!player) return null;
    const effectsKey = JSON.stringify(serializeEffects(player.effects));
    const respawnSeconds = Math.ceil(player.respawnTimer);
    const eventStats = serializeStats(player.stats).filter((s) => !CLIENT_LOCAL_STATS.has(s.id));
    const statsSig = JSON.stringify(eventStats);
    const previous = conn.shadow;
    const delta: SelfDelta = {};
    if (!previous || previous.inventory !== player.inventory) delta.inventorySlots = inventorySlotsSnapshot(player.inventory);
    if (!previous || previous.equippedArmor !== player.equippedArmor) delta.equippedArmor = serializeEquippedArmor(player.equippedArmor);
    if (!previous || previous.selectedSlot !== player.selectedSlot) delta.selectedSlot = player.selectedSlot;
    if (!previous || previous.hearts !== player.hearts) delta.hearts = player.hearts;
    if (!previous || previous.hunger !== player.hunger) delta.hunger = player.hunger;
    // Breath drains a little every tick. Send it in steps the bar can show, but
    // always send empty and full: the bar hides only at exactly full.
    const breathEnds = player.oxygen === 0 || player.oxygen === MAX_OXYGEN;
    if (!previous || Math.abs(previous.oxygen - player.oxygen) > 0.24 || (breathEnds && previous.oxygen !== player.oxygen)) delta.oxygen = player.oxygen;
    if (!previous || previous.xp !== player.xp) delta.xp = player.xp;
    if (!previous || previous.isDead !== player.isDead) delta.isDead = player.isDead;
    if (!previous || previous.respawnSeconds !== respawnSeconds) delta.respawnSeconds = respawnSeconds;
    if (!previous || previous.gameMode !== player.gameMode) delta.gameMode = player.gameMode;
    if (!previous || previous.sleeping !== player.sleeping) delta.sleeping = player.sleeping;
    if (!previous || previous.effectsKey !== effectsKey) delta.effects = serializeEffects(player.effects);
    // Advancements grow-only (send the full set on change); event-driven stats sync on change.
    if (!previous || previous.advancementsSize !== player.advancements.size) delta.advancements = [...player.advancements];
    if (!previous || previous.statsSig !== statsSig) delta.stats = eventStats;
    const panel = openPanelOf(player);
    const panelKey = JSON.stringify(panel);
    if (!previous || previous.panelKey !== panelKey) delta.panel = panel;
    // Mounted: the server owns the rider's position. Announce the mount/dismount
    // transition (mountedVehicleId), and carry the authoritative position while
    // mounted (and on the dismount tick) so the client snaps rather than predicts.
    const mounted = player.mountedVehicleId !== null;
    const mountChanged = !previous || previous.mountedVehicleId !== player.mountedVehicleId;
    if (mountChanged) delta.mountedVehicleId = player.mountedVehicleId;
    if (mounted || mountChanged) {
      delta.x = qPos(player.position.x);
      delta.y = qPos(player.position.y);
      delta.z = qPos(player.position.z);
    }
    conn.shadow = {
      inventory: player.inventory,
      equippedArmor: player.equippedArmor,
      selectedSlot: player.selectedSlot,
      hearts: player.hearts,
      hunger: player.hunger,
      oxygen: delta.oxygen ?? previous?.oxygen ?? player.oxygen, // as last sent, or a slow drain never adds up to a step
      xp: player.xp,
      isDead: player.isDead,
      respawnSeconds,
      gameMode: player.gameMode,
      sleeping: player.sleeping,
      effectsKey,
      mountedVehicleId: player.mountedVehicleId,
      advancementsSize: player.advancements.size,
      statsSig,
      panelKey
    };
    return Object.keys(delta).length > 0 ? { self: delta } : null;
  }

  private broadcast(message: ServerMessage, except?: string): void {
    const encoded = encodeServerMessage(message);
    for (const conn of this.clients.values()) {
      if (conn.playerId === except) continue;
      this.bytesOut += encoded.length;
      conn.sink.send(encoded);
    }
  }

  /** Broadcast scoped to one dimension's clients (keyframes and other per-space frames). */
  private broadcastToDimension(dimension: DimensionId, message: ServerMessage, except?: string): void {
    const encoded = encodeServerMessage(message);
    for (const conn of this.clients.values()) {
      if (conn.dimension !== dimension || conn.playerId === except) continue;
      this.bytesOut += encoded.length;
      conn.sink.send(encoded);
    }
  }
}
