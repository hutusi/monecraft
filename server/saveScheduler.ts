import type { SaveData } from "@/lib/game/types";

/** What the scheduler needs of the room it saves for. */
export type StoredWorld = {
  id: string;
  /** The whole world as it is now, everyone's slice included. */
  compose(): SaveData;
  /** Whether the last tick threw: the state may be half-way through a change. */
  isFailing(): boolean;
  store(blob: Uint8Array, saveVersion: number): Promise<void>;
};

/** Decides when a room's world is written down, and sees that one write runs at a time. */
export class SaveScheduler {
  /**
   * Marks state a store must not miss. It is NOT the whole trigger: an occupied
   * room persists on the interval regardless (see storeIfOwed), because only five
   * mutations ever set this and a live session changes far more than that.
   */
  private dirty = false;
  /** The in-flight store, and whether one more is owed after it. See persist(). */
  private storing: Promise<void> | null = null;
  private storeAgain = false;
  /** A store is due — the interval came round, or one was refused while ticks failed: the next good tick starts it. */
  private owed = false;

  constructor(private readonly world: StoredWorld) {}

  /** Something changed that must outlive the room, whoever is still in it. */
  markDirty(): void {
    this.dirty = true;
  }

  /** The interval came round. The end of the next good tick stores (see storeIfOwed). */
  intervalElapsed(): void {
    this.owed = true;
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
  storeIfOwed(occupied: boolean): void {
    if (!this.owed) return;
    this.owed = false; // handed over; storeOnce owes it again if it is refused
    if (!occupied && !this.dirty) return;
    // Report, don't drop: occupied rooms persist EVERY interval, so a DB outage
    // would otherwise emit an unhandled rejection each minute on the shared
    // process. storeOnce already re-marked the room dirty for the next retry.
    void this.persist().catch((err) => console.error(`room ${this.world.id} persist failed:`, err));
  }

  /**
   * Bars every store from the first tick that throws until one works again: the
   * state may be half-way through a change, and storing that would replace a
   * save known to be good. Retiring the room only comes 20 ticks in, long enough
   * for a queued store or a shutdown to slip through. A refused store is owed,
   * not dropped: the next good tick makes up for it.
   */
  private refuseWhileFailing(): void {
    if (!this.world.isFailing()) return;
    this.owed = true;
    this.dirty = true; // someone asked for it, so an empty room owes it too
    throw new Error("the simulation is failing; keeping the last save");
  }

  /** One store of the full world. */
  private async storeOnce(): Promise<void> {
    this.refuseWhileFailing(); // again: a queued store starts long after it was asked for
    const save = this.world.compose();
    this.owed = false;
    // Clear against the snapshot we just took, not against whatever is true when
    // the write returns: a mutation landing mid-write must survive as dirty, or
    // clearing here would swallow it until the next unrelated block edit.
    this.dirty = false;
    const bun = Bun as unknown as { gzipSync(d: Uint8Array): Uint8Array };
    const blob = bun.gzipSync(new TextEncoder().encode(JSON.stringify(save)));
    try {
      await this.world.store(blob, save.version);
    } catch (err) {
      this.dirty = true; // the write never landed — retry on the next interval
      throw err;
    }
  }

  /** Resolves once a store already under way has finished, well or badly: whoever asked for it reports it. */
  async settled(): Promise<void> {
    await this.storing?.catch(() => {});
  }
}
