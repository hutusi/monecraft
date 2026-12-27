import { describe, expect, test } from "bun:test";
import { createCloudPushQueue } from "./cloudPushQueue";
import type { PushResult } from "./cloudSaves";

/**
 * The queue exists because six call sites push and several fire together —
 * backgrounding a phone raises visibilitychange AND pagehide. Every test here
 * is about what happens when they overlap.
 */

/** Pushes we resolve by hand, so overlap is deterministic rather than timed. */
function controllable() {
  const sent: number[] = [];
  const resolvers: Array<(r: PushResult) => void> = [];
  /** Who was told of a conflict, and whether to warn. */
  const told: Array<[game: string, notify: boolean]> = [];
  const queue = createCloudPushQueue();
  const enqueue = (id: number, notify = false, game = "this") =>
    queue.enqueue({
      notify,
      send() {
        sent.push(id);
        return new Promise<PushResult>((resolve) => resolvers.push(resolve));
      },
      onConflict: (warn) => void told.push([game, warn])
    });
  return { sent, told, enqueue, answer: async (at: number, result: PushResult) => (resolvers[at](result), await Bun.sleep(0)) };
}

describe("createCloudPushQueue", () => {
  test("a push while one is in flight waits rather than racing it", async () => {
    const { sent, enqueue, answer } = controllable();
    enqueue(1);
    enqueue(2);
    // The bug: both would have been in flight at once, with the same base
    // revision — the server takes one and 409s the other.
    expect(sent).toEqual([1]);
    await answer(0, "saved");
    expect(sent).toEqual([1, 2]);
  });

  test("saves coalesce latest-wins — superseded ones are never sent", async () => {
    const { sent, enqueue, answer } = controllable();
    for (const id of [1, 2, 3, 4]) enqueue(id); // all describe the same world; only the newest matters
    await answer(0, "saved");
    expect(sent).toEqual([1, 4]); // 2 and 3 dropped, not queued up
    await answer(1, "saved");
    expect(sent).toEqual([1, 4]);
  });

  test("a coalesced save's notify flag survives being superseded", async () => {
    const { told, enqueue, answer } = controllable();
    enqueue(1);
    enqueue(2, true); // wants to warn...
    enqueue(3); // ...and is then superseded by one that doesn't
    await answer(0, "saved");
    await answer(1, "conflict");
    // Dropping a save must not silently drop its warning.
    expect(told).toEqual([["this", true]]);
  });

  test("a conflict is reported once, and what waited is dropped rather than put on top of the winner", async () => {
    const { sent, told, enqueue, answer } = controllable();
    enqueue(1, true);
    enqueue(2);
    await answer(0, "conflict");
    expect(told).toEqual([["this", true]]);
    expect(sent).toEqual([1]);
  });

  test("when the game that sent it was left since, the one still going hears of the conflict", async () => {
    const { told, enqueue, answer } = controllable();
    enqueue(1, false, "earlier");
    enqueue(2, false, "current");
    await answer(0, "conflict");
    expect(told).toEqual([["current", false]]);
  });

  test("an error doesn't wedge the queue — the next save retries", async () => {
    const { sent, enqueue, answer } = controllable();
    enqueue(1);
    await answer(0, "error");
    enqueue(2);
    expect(sent).toEqual([1, 2]);
  });
});
