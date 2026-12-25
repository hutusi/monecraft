import { describe, expect, test } from "bun:test";
import type { PushResult } from "@/lib/game/cloudSaves";
import type { SaveData } from "@/lib/game/types";
import { createWorldPersistence } from "./persistence";

/** A save is told apart by its seed here; nothing in this module looks inside one. */
const save = (seed: number) => ({ seed }) as SaveData;
const settle = () => Bun.sleep(0);

function harness(opts: { cloudId?: string; serverOwned?: boolean; pushes?: PushResult[] } = {}) {
  const log: string[] = [];
  let live = 1;
  let failing = false;
  const outcome = async () => {
    if (failing) throw new Error("disk trouble");
  };
  const disk = { save: save(0) as SaveData | null };
  const persistence = createWorldPersistence({
    worldId: "w1",
    cloudId: opts.cloudId,
    serverOwned: opts.serverOwned ?? false,
    say: (text) => log.push(`say ${text}`),
    remount: () => log.push("remount"),
    store: {
      read: async () => {
        await outcome();
        return disk.save;
      },
      write: async (id, data) => {
        log.push(`write ${id} ${data.seed}`);
        await outcome();
      },
      remove: async (id) => {
        log.push(`remove ${id}`);
        await outcome();
      },
      flushWrite: (id, data) => log.push(`flush ${id} ${data.seed}`)
    },
    push: async (cloudId, localId, data) => {
      log.push(`push ${cloudId} from ${localId} ${data.seed}`);
      return opts.pushes?.shift() ?? "saved";
    }
  });
  const engine = {
    serialize: () => {
      if (live < 0) throw new Error("half-way through a change");
      return save(live);
    },
    serializeForTravel: () => save(live + 100)
  };
  return {
    log,
    disk,
    persistence,
    engine,
    setLive: (seed: number) => (live = seed),
    setFailing: (value: boolean) => (failing = value),
    /** Everything that could write while a remount is on its way. */
    tryEveryWrite() {
      persistence.save(engine);
      persistence.saveQuietly(engine);
      persistence.flush(engine);
    },
    writes: () => log.filter((line) => /^(write|flush|push)/.test(line))
  };
}

const HOME = ["nether", { x: 1, y: 2, z: 3 }] as const;

describe("saving", () => {
  test("a save says so once it is durable, a quiet one never does", async () => {
    const { log, persistence, engine } = harness();
    persistence.save(engine);
    expect(log).toEqual(["write w1 1"]);
    await settle();
    expect(log).toEqual(["write w1 1", "say Saved"]);
    persistence.saveQuietly(engine);
    await settle();
    expect(log).toEqual(["write w1 1", "say Saved", "write w1 1"]);
  });

  test("a failed write, and a state that can't be saved, are both reported", async () => {
    const { log, persistence, engine, setFailing, setLive } = harness({ cloudId: "c1" });
    setFailing(true);
    persistence.save(engine);
    await settle();
    expect(log).toContain("say Save failed");
    log.length = 0;
    setLive(-1);
    persistence.save(engine);
    await settle();
    expect(log).toEqual(["say Save failed"]);
  });

  test("a cloud-linked world goes up with every save", async () => {
    const { persistence, engine, writes } = harness({ cloudId: "c1" });
    persistence.save(engine);
    await settle();
    persistence.flush(engine);
    await settle();
    expect(writes()).toEqual(["write w1 1", "push c1 from w1 1", "flush w1 1", "push c1 from w1 1"]);
  });

  test("once another device wins, uploads stop, the player hears it once, and the local save goes on", async () => {
    const { log, persistence, engine, writes } = harness({ cloudId: "c1", pushes: ["conflict"] });
    persistence.save(engine);
    await settle();
    persistence.save(engine);
    await settle();
    expect(log.filter((line) => line.includes("another device"))).toHaveLength(1);
    expect(writes()).toEqual(["write w1 1", "push c1 from w1 1", "write w1 1"]);
  });

  test("an online world is never written from here", async () => {
    const h = harness({ cloudId: "c1", serverOwned: true });
    h.tryEveryWrite();
    h.persistence.travel(h.engine, ...HOME);
    h.persistence.close(h.engine);
    await settle();
    expect(h.log).toEqual([]);
  });
});

// Each of these settles what is on disk and then boots from it. One stray write
// in between and the player loses a trip, a rollback, or gets a deleted world back.
describe("while a remount is on its way", () => {
  test("nothing overwrites the travel save", async () => {
    const h = harness({ cloudId: "c1" });
    h.persistence.travel(h.engine, ...HOME);
    h.tryEveryWrite(); // the write itself is still in flight
    await settle();
    h.tryEveryWrite();
    expect(h.writes()).toEqual(["write w1 101"]);
    await Bun.sleep(80);
    expect(h.log.at(-1)).toBe("remount");
    h.persistence.close(h.engine);
    expect(h.writes()).toEqual(["write w1 101"]);
  });

  test("nothing overwrites the save being loaded", async () => {
    const h = harness();
    h.persistence.load();
    h.tryEveryWrite(); // the read is still in flight
    await settle();
    h.tryEveryWrite();
    h.persistence.close(h.engine);
    expect(h.log).toEqual(["say Loaded"]);
  });

  test("nothing brings a reset world back", async () => {
    const h = harness();
    h.persistence.reset();
    h.tryEveryWrite(); // the delete is still in flight
    await settle();
    h.tryEveryWrite();
    h.persistence.close(h.engine);
    expect(h.log).toEqual(["say Resetting...", "remove w1"]);
  });

  test("load and reset do remount", async () => {
    const loaded = harness();
    const reset = harness();
    loaded.persistence.load();
    reset.persistence.reset();
    await Bun.sleep(560);
    expect(loaded.log.at(-1)).toBe("remount");
    expect(reset.log.at(-1)).toBe("remount");
  });

  test("if it fails, the player stays and saving goes on", async () => {
    const h = harness();
    h.setFailing(true);
    h.persistence.travel(h.engine, ...HOME);
    await settle();
    h.persistence.reset();
    await settle();
    h.persistence.load();
    await settle();
    expect(h.log.filter((line) => line.startsWith("say"))).toEqual([
      "say Travel failed — save error",
      "say Resetting...",
      "say Reset failed",
      "say Couldn't read the save"
    ]);
    h.log.length = 0;
    h.setFailing(false);
    h.persistence.save(h.engine);
    expect(h.writes()).toEqual(["write w1 1"]);
  });

  test("with no save to load, the game goes on and keeps saving", async () => {
    const h = harness();
    h.disk.save = null;
    h.persistence.load();
    await settle();
    expect(h.log).toEqual(["say No save found"]);
    h.persistence.save(h.engine);
    expect(h.writes()).toEqual(["write w1 1"]);
  });
});

describe("closing the game", () => {
  test("saves one last time, quietly, and to the account too", async () => {
    const { log, persistence, engine } = harness({ cloudId: "c1" });
    persistence.close(engine);
    await settle();
    expect(log).toEqual(["write w1 1", "push c1 from w1 1"]);
  });

  test("leaves a held save alone, and the hold ends there", async () => {
    const { persistence, engine, writes } = harness();
    persistence.hold();
    persistence.close(engine);
    expect(writes()).toEqual([]);
    persistence.save(engine); // React runs the same mount's effect again (Fast Refresh)
    expect(writes()).toEqual(["write w1 1"]);
  });

  test("calls off a remount that hasn't happened yet", async () => {
    const h = harness();
    h.persistence.travel(h.engine, ...HOME);
    await settle();
    h.persistence.close(h.engine);
    await Bun.sleep(80);
    expect(h.log).not.toContain("remount");
  });
});
