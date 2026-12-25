import { describe, expect, spyOn, test } from "bun:test";
import { CLOSE_WORLD_FAULT, PROTOCOL_VERSION } from "@/lib/net/protocol";
import { BlockId } from "@/lib/world";
import { createMemoryPersistence } from "./persistence";
import { RoomRegistry } from "./roomRegistry";

/**
 * The registry's lifecycle seams. Room construction runs real worldgen (a
 * couple of seconds), so these lean on a small number of rooms.
 */

const IDLE_EVICT_MS = 5 * 60 * 1000;

describe("RoomRegistry", () => {
  test("getOrLoad returns the same room, and collapses concurrent loads into one", async () => {
    const registry = new RoomRegistry(createMemoryPersistence(), 4, () => 0);
    const [a, b] = await Promise.all([registry.getOrLoad("w1"), registry.getOrLoad("w1")]);
    expect(a).toBe(b!);
    await registry.shutdownAll();
  }, 120_000);

  test("an unknown world and an over-capacity load both refuse", async () => {
    const registry = new RoomRegistry(createMemoryPersistence(), 1, () => 0);
    expect(await registry.getOrLoad("w1")).not.toBeNull();
    expect(await registry.getOrLoad("w2")).toBeNull(); // at capacity
    await registry.shutdownAll();
  }, 120_000);

  // Eviction persists BEFORE removing the room, so the room stays in `rooms`
  // throughout its final write. A join landing mid-persist gets that exact live
  // instance — never a second room loaded from a blob that's mid-write.
  test("a join during an eviction's persist gets the live room, never a stale rival", async () => {
    let clock = 0;
    const persistence = createMemoryPersistence();
    const registry = new RoomRegistry(persistence, 4, () => clock);

    const original = await registry.getOrLoad("w-evict");
    expect(original).not.toBeNull();

    clock = IDLE_EVICT_MS + 1;
    let storeStarted = false;
    let releaseStore: (() => void) | null = null;
    const inner = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = async (id, blob, version) => {
      persistence.storeWorld = inner; // one-shot: hold only the eviction's write
      storeStarted = true;
      await new Promise<void>((resolve) => (releaseStore = resolve));
      return inner(id, blob, version);
    };

    const sweep = registry.sweepIdle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(storeStarted).toBe(true); // persisting — but the room is STILL registered

    // A join lands mid-persist: it gets the live room immediately, no wait.
    const joined = await registry.getOrLoad("w-evict");
    expect(joined).toBe(original); // the live room, not a rival loaded from a mid-write blob

    releaseStore!();
    await sweep;
    await registry.shutdownAll();
  }, 120_000);

  // The finding-2 fix: a failed eviction persist used to be swallowed and the
  // room removed anyway, so a waiting join loaded the stale (never-written) DB
  // blob into a rival room. Now a failed persist keeps the room live/retryable.
  test("a failed eviction persist keeps the room live and joinable — no stale reload", async () => {
    let clock = 0;
    const persistence = createMemoryPersistence();
    const registry = new RoomRegistry(persistence, 4, () => clock);
    const original = await registry.getOrLoad("w-fail");
    expect(original).not.toBeNull();

    clock = IDLE_EVICT_MS + 1;
    const inner = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = async () => {
      persistence.storeWorld = inner; // one-shot: only the eviction's write fails
      throw new Error("db down");
    };

    await registry.sweepIdle(); // persist throws → the room must NOT be evicted

    // The world is still served by the LIVE room (its in-memory final state),
    // never reloaded from the stale blob.
    expect(registry.getExisting("w-fail")).toBe(original);
    expect(await registry.getOrLoad("w-fail")).toBe(original);
    await registry.shutdownAll();
  }, 120_000);

  // Eviction re-checks the FULL idle condition after the persist, not just
  // playerCount. A join-then-leave during the persist returns playerCount to 0
  // but refreshes emptySinceMs, so the room is no longer past the idle window —
  // and its post-session state postdates the snapshot just written. It must NOT
  // be evicted (that would drop the session's state and skip the grace period).
  test("a join-then-leave during the eviction persist cancels the eviction", async () => {
    let clock = 0;
    const persistence = createMemoryPersistence();
    const registry = new RoomRegistry(persistence, 4, () => clock);
    const original = await registry.getOrLoad("w-active");
    expect(original).not.toBeNull();

    clock = IDLE_EVICT_MS + 1; // empty past the window → eligible for eviction
    let releaseStore: (() => void) | null = null;
    const inner = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = async (id, blob, version) => {
      persistence.storeWorld = inner; // one-shot: hold only the eviction's write
      await new Promise<void>((resolve) => (releaseStore = resolve));
      return inner(id, blob, version);
    };

    const sweep = registry.sweepIdle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(releaseStore).not.toBeNull(); // the eviction persist is in flight

    // A player joined and left while the persist was in flight: playerCount is
    // back to 0, but emptySinceMs was re-stamped to "just now".
    original!.emptySinceMs = clock;

    releaseStore!();
    await sweep;

    // The refreshed idle clock fails the post-persist re-check → the room stays
    // live (and re-persists next sweep, this time capturing the session).
    expect(registry.getExisting("w-active")).toBe(original);
    await registry.shutdownAll();
  }, 120_000);

  // shutdownAll used to await only rooms already in `rooms`. A load still in
  // flight (not yet registered) would resolve after the drain and never be shut
  // down — its state unpersisted at process exit.
  test("shutdownAll drains a load that is still in flight", async () => {
    const persistence = createMemoryPersistence();
    let releaseLoad: (() => void) | null = null;
    const inner = persistence.loadWorld.bind(persistence);
    persistence.loadWorld = async (id) => {
      persistence.loadWorld = inner; // one-shot
      await new Promise<void>((resolve) => (releaseLoad = resolve));
      return inner(id);
    };
    const registry = new RoomRegistry(persistence, 4, () => 0);

    const loadPromise = registry.getOrLoad("w-load"); // suspended in loadWorld
    await new Promise((resolve) => setTimeout(resolve, 20));

    let shutdownDone = false;
    const shutdown = registry.shutdownAll().then(() => (shutdownDone = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shutdownDone).toBe(false); // must wait for the in-flight load

    releaseLoad!();
    await loadPromise;
    await shutdown;
    expect(shutdownDone).toBe(true);
    // The room the load produced was shut down (persisted) — it's gone from the registry.
    expect(registry.getExisting("w-load")).toBeNull();
  }, 120_000);

  test("shutdownAll refuses new loads and shuts down a room whose eviction persist is in flight", async () => {
    let clock = 0;
    const persistence = createMemoryPersistence();
    const registry = new RoomRegistry(persistence, 4, () => clock);
    await registry.getOrLoad("w-ev");

    clock = IDLE_EVICT_MS + 1;
    let releaseStore: (() => void) | null = null;
    const inner = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = async (id, blob, version) => {
      persistence.storeWorld = inner;
      await new Promise<void>((resolve) => (releaseStore = resolve));
      return inner(id, blob, version);
    };
    const sweep = registry.sweepIdle(); // starts the eviction's held persist
    await new Promise((resolve) => setTimeout(resolve, 20));

    let shutdownDone = false;
    const shutdown = registry.shutdownAll().then(() => (shutdownDone = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shutdownDone).toBe(false); // waits for the eviction persist
    expect(await registry.getOrLoad("w-new")).toBeNull(); // no new loads once shutting down

    releaseStore!();
    await sweep;
    await shutdown;
    expect(shutdownDone).toBe(true);
  }, 120_000);

  // Loading it as "no save yet" would boot a fresh world whose first interval
  // persist replaces the players' real one.
  test("a world whose save can't be read is refused, and its blob is never written", async () => {
    const persistence = createMemoryPersistence();
    const damaged = new Uint8Array([1, 2, 3]);
    persistence.blobs.set("w-bad", damaged);
    const registry = new RoomRegistry(persistence, 1, () => 0);
    await expect(registry.getOrLoad("w-bad")).rejects.toMatchObject({ name: "UnreadableSaveError", reason: "corrupt" });
    expect(registry.getExisting("w-bad")).toBeNull();
    await registry.shutdownAll();
    expect(persistence.blobs.get("w-bad")).toBe(damaged);
  });

  test("a failed load gives its slot back, so the next join can try again", async () => {
    const persistence = createMemoryPersistence();
    const load = persistence.loadWorld;
    persistence.loadWorld = () => Promise.reject(new Error("db down"));
    const registry = new RoomRegistry(persistence, 1, () => 0);
    await expect(registry.getOrLoad("w-db")).rejects.toThrow("db down");
    persistence.loadWorld = load;
    expect(await registry.getOrLoad("w-db")).not.toBeNull();
    await registry.shutdownAll();
  }, 120_000);

  // Rooms share one process and one timer thread: an escaping tick error exits
  // it. Real timers on purpose — that's the path the error would escape through.
  test("a room that throws every tick is retired unsaved, while its neighbour keeps ticking", async () => {
    const persistence = createMemoryPersistence();
    const registry = new RoomRegistry(persistence, 2);
    const broken = (await registry.getOrLoad("w-broken"))!;
    const healthy = (await registry.getOrLoad("w-healthy"))!;
    const closes: number[] = [];
    await broken.join(
      { sub: "p", wid: "w-broken", name: "P", skinId: null, role: "owner", pv: PROTOCOL_VERSION, iat: 0, exp: 9999999999 },
      { send() {}, close: (code) => void closes.push(code), bufferedAmount: () => 0 }
    );
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      broken.engine.step = () => {
        throw new Error("poisoned state");
      };
      const before = healthy.diagnostics().tick;
      for (let i = 0; i < 100 && registry.getExisting("w-broken"); i += 1) await Bun.sleep(100);
      expect(registry.getExisting("w-broken")).toBeNull();
      expect(closes).toEqual([CLOSE_WORLD_FAULT]);
      expect(persistence.blobs.has("w-broken")).toBe(false); // the last good save stands
      expect(healthy.diagnostics().tick).toBeGreaterThan(before);
    } finally {
      logged.mockRestore();
      await registry.shutdownAll();
    }
  }, 120_000);

  test("a retired room's unfinished save lands before the world can load again, and is its last", async () => {
    const persistence = createMemoryPersistence();
    const registry = new RoomRegistry(persistence, 1); // one slot: the retired room must also give it back
    const broken = (await registry.getOrLoad("w-saving"))!;
    const store = persistence.storeWorld.bind(persistence);
    const load = persistence.loadWorld.bind(persistence);
    let release = () => {};
    let stores = 0;
    let loads = 0;
    persistence.storeWorld = async (...args) => {
      stores += 1;
      await new Promise<void>((resolve) => (release = resolve));
      return store(...args);
    };
    persistence.loadWorld = (id) => {
      loads += 1;
      return load(id);
    };
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      broken.engine.state.blockChanges.set(10, 140, 10, BlockId.Stone);
      const saving = broken.persist();
      const oneMore = broken.persist(); // queued behind it: would snapshot whatever the failure left
      broken.engine.step = () => {
        throw new Error("poisoned state");
      };
      for (let i = 0; i < 100 && registry.getExisting("w-saving"); i += 1) await Bun.sleep(50);
      expect(registry.getExisting("w-saving")).toBeNull();
      broken.engine.state.blockChanges.set(11, 140, 10, BlockId.Stone);

      const rejoined = registry.getOrLoad("w-saving");
      await Bun.sleep(20);
      expect(loads).toBe(0); // still waiting for the write
      release();
      await Promise.allSettled([saving, oneMore]);
      const { world } = (await rejoined)!.engine.state;
      expect(world.get(10, 140, 10)).toBe(BlockId.Stone);
      expect(world.get(11, 140, 10)).toBe(BlockId.Air);
      expect(stores).toBe(1);
    } finally {
      persistence.storeWorld = store;
      logged.mockRestore();
      await registry.shutdownAll();
    }
  }, 120_000);

  test("an occasional failed tick doesn't cost anyone their room", async () => {
    const registry = new RoomRegistry(createMemoryPersistence(), 1);
    const room = (await registry.getOrLoad("w-hiccup"))!;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const step = room.engine.step.bind(room.engine);
      let calls = 0;
      room.engine.step = (dt) => {
        calls += 1;
        if (calls % 2 === 0) throw new Error("hiccup");
        step(dt);
      };
      for (let i = 0; i < 100 && calls < 45; i += 1) await Bun.sleep(100); // well past 20 failures, never 2 in a row
      expect(calls).toBeGreaterThanOrEqual(45);
      expect(registry.getExisting("w-hiccup")).toBe(room);
    } finally {
      logged.mockRestore();
      await registry.shutdownAll();
    }
  }, 120_000);
});
