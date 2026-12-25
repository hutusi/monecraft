import { GameEngine } from "@/lib/game/engine/GameEngine";
import type { DimensionId, DimensionSection, SaveData } from "@/lib/game/types";
import { DimensionShard } from "./dimensionShard";
import type { WorldRecord } from "./persistence";

/**
 * How long an EMPTY nether shard lingers before it is persisted and dropped
 * (its ~40 MB engine freed). Long enough that a quick there-and-back doesn't
 * thrash worldgen; short enough that an abandoned nether doesn't hold memory.
 */
const DEFAULT_NETHER_SHARD_LINGER_MS = 60_000;

/** The dimensions of one world that are running, and the one save they add up to. The overworld always is. */
export class DimensionShards {
  private readonly byDimension = new Map<DimensionId, DimensionShard>();
  /**
   * The nether's world half from an evicted shard, re-emitted by compose
   * until a new shard (whose boot save carries it) supersedes it. The
   * OVERWORLD engine's own pass-through (`foreignDimensions`) is captured at
   * ITS boot and goes stale the moment a nether engine runs — this room-level
   * override is what keeps nether builds alive across shard lifecycles.
   */
  private dormantNether: DimensionSection | undefined;
  /** Wall-clock ms since the nether shard emptied of players (linger-evict clock), or null while occupied/absent. */
  private netherEmptySinceMs: number | null = null;
  private readonly netherLingerMs = Number.parseInt(process.env.NETHER_SHARD_LINGER_MS ?? "", 10) || DEFAULT_NETHER_SHARD_LINGER_MS;

  constructor(
    record: WorldRecord,
    private readonly now: () => number,
    private readonly worldSize?: { x: number; y: number; z: number }
  ) {
    this.byDimension.set(
      "overworld",
      this.make(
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
  }

  get overworld(): DimensionShard {
    return this.byDimension.get("overworld")!;
  }

  /** Every running shard, the overworld first. */
  all(): Iterable<DimensionShard> {
    return this.byDimension.values();
  }

  /** The shard for a dimension that should be running; the overworld if it isn't. */
  of(dimension: DimensionId): DimensionShard {
    return this.byDimension.get(dimension) ?? this.overworld;
  }

  private make(dimension: DimensionId, engine: GameEngine): DimensionShard {
    return new DimensionShard(dimension, engine);
  }

  /**
   * The shard for a dimension, booting its engine on first demand (a portal
   * travel or a join-in-nether). Construction is synchronous — one worldgen
   * pass, no light bake (headless) — a one-time hitch on the shared tick
   * thread, same class as a room load. The boot save is the composed CURRENT
   * world so the new engine sees the freshest nether section and difficulty.
   */
  ensure(dimension: DimensionId): DimensionShard {
    const existing = this.byDimension.get(dimension);
    if (existing) return existing;
    const base = this.overworld.engine;
    const shard = this.make(
      dimension,
      new GameEngine({
        save: this.compose(),
        dimension,
        authority: "server",
        headless: true,
        bootPlayer: false,
        worldSize: this.worldSize
      })
    );
    this.byDimension.set(dimension, shard);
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
  compose(): SaveData {
    const save = this.overworld.engine.serialize();
    const nether = this.byDimension.get("nether");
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
   * Persist-and-drop an empty nether shard after the linger window: the ~40 MB
   * engine is the price of an OCCUPIED nether, not a visited-once one. The
   * section survives as `dormantNether` (and in the stored save); the next
   * travel reboots the shard from it. Returns whether it dropped one: the room
   * then has something to store.
   */
  sweepNether(occupied: boolean): boolean {
    const shard = this.byDimension.get("nether");
    if (!shard) return false;
    if (occupied) {
      this.netherEmptySinceMs = null;
      return false;
    }
    if (this.netherEmptySinceMs === null) {
      this.netherEmptySinceMs = this.now();
      return false;
    }
    if (this.now() - this.netherEmptySinceMs < this.netherLingerMs) return false;
    this.dormantNether = shard.engine.serialize().dimensions?.nether ?? this.dormantNether;
    this.byDimension.delete("nether");
    this.netherEmptySinceMs = null;
    return true;
  }
}
