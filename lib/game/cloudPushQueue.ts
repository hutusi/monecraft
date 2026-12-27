import type { PushResult } from "@/lib/game/cloudSaves";

/**
 * One local copy's uploads to the account: one under way, the newest behind it.
 *
 * Six call sites push (autosave, the three unload listeners, hardcore game-over,
 * unmount, manual save) and several fire together — backgrounding a phone raises
 * `visibilitychange` AND `pagehide`. Unqueued, those raced with the same base
 * revision: the server accepted one and 409'd the other, and since a conflict
 * latches syncing off for the session, a device switched off its own cloud sync
 * by conflicting with ITSELF.
 *
 * The queue belongs to the copy, not to a game: leaving a world and coming back
 * starts a new game while the old one's last upload may still be on its way.
 *
 * Latest-wins: a save queued while one is under way replaces any earlier one —
 * they describe the same world, so only the newest is worth sending. Same shape
 * as the save store's per-world write queue (lib/game/saveStore.ts), deliberately:
 * different resource, different failure mode (a 409 latch rather than a retry),
 * so they don't share an implementation.
 */
export type CloudPush = {
  /** Never rejects. */
  send(): Promise<PushResult>;
  /** Whether the player should hear of a conflict. */
  notify: boolean;
  /** Called on the game that queued it, which then stops. */
  onConflict(notify: boolean): void;
};

export type CloudPushQueue = { enqueue(push: CloudPush): void };

export function createCloudPushQueue(): CloudPushQueue {
  let sending = false;
  let waiting: CloudPush | null = null;
  const take = () => {
    const next = waiting;
    waiting = null;
    return next;
  };

  const drain = async (): Promise<void> => {
    if (sending) return;
    sending = true;
    try {
      for (let push = take(); push; push = take()) {
        if ((await push.send()) !== "conflict") continue;
        // What waits has the same base, and would be refused as well. Its game is
        // the one still going, if there are two.
        const newest = take() ?? push;
        newest.onConflict(newest.notify || push.notify);
      }
    } finally {
      sending = false;
    }
  };

  return {
    enqueue(push) {
      // `notify` sticks: dropping a superseded save must not drop the warning
      // that it would have carried.
      waiting = { ...push, notify: push.notify || (waiting?.notify ?? false) };
      void drain();
    }
  };
}
