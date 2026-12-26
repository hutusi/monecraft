import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { reconcileCloudSave } from "@/lib/game/cloudReconcile";
import { gzipJson } from "@/lib/game/cloudSaves";
import { createWorldPersistence } from "@/lib/game/play/persistence";
import type { SaveData } from "@/lib/game/types";

/**
 * One cloud-linked world from play to reopening, with the real persistence,
 * uploads and reconcile, against an account that stores an upload and answers it
 * as two separate steps. Between the two, the save is in the account and this
 * device doesn't know; what is under test is that it never matters when the
 * answer comes, or whether it does.
 */

/** A save is told apart by its XP. */
const save = (xp: number) => ({ version: 18, seed: 1, changes: [], players: [{ id: "local", xp }] }) as unknown as SaveData;
const xpOf = (data: SaveData | null) => (data ? ((data.players as unknown as Array<{ xp: number }>)[0].xp ?? null) : null);
/** Long enough for a gzip round trip and everything that follows from it. */
const settle = () => Bun.sleep(5);

type Upload = { store(): void; answer(): Promise<void>; lose(): Promise<void> };

const originalFetch = globalThis.fetch;
let worlds = 0;
let W: string; // every test its own world: an upload left hanging in one mustn't hold up the next
beforeEach(() => {
  localStorage.clear();
  W = `w${(worlds += 1)}`;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function openDevice() {
  const account = { revision: 4, body: await gzipJson(save(73)) };
  const uploads: Upload[] = [];
  const said: string[] = [];
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    if (init?.method !== "PUT") {
      return Promise.resolve(new Response(account.body as unknown as BodyInit, { headers: { "x-save-revision": String(account.revision) } }));
    }
    const base = (init.headers as Record<string, string>)["x-base-revision"];
    return new Promise<Response>((resolve, reject) => {
      let stored: number | "stale" | undefined;
      const store = () => {
        if (stored !== undefined) return;
        stored = base === String(account.revision) ? account.revision + 1 : "stale";
        if (stored === "stale") return;
        account.revision = stored;
        account.body = init.body as unknown as Uint8Array;
      };
      uploads.push({
        store,
        async answer() {
          store();
          resolve(stored === "stale" ? new Response("{}", { status: 409 }) : Response.json({ saveRevision: stored }));
          await settle();
        },
        async lose() {
          reject(new TypeError("network"));
          await settle();
        }
      });
    });
  }) as unknown as typeof fetch;

  localStorage.setItem(`minecraft_cloud_rev_${W}`, "4");
  const disk = { save: save(73) as SaveData | null, failing: false };
  const store = {
    read: async () => disk.save,
    write: async (_id: string, data: SaveData) => void (disk.save = data),
    flushWrite: (_id: string, data: SaveData) => void (disk.save = data),
    backup: async () => {},
    remove: async () => {
      if (disk.failing) throw new Error("disk trouble");
      disk.save = null;
    }
  };

  /** A game on this world; `xp` is what the player has when it saves. */
  const play = (start: number) => {
    let xp = start;
    const persistence = createWorldPersistence({ worldId: W, cloudId: "c1", serverOwned: false, say: (text) => said.push(text), remount: () => {}, store });
    const engine = { serialize: () => save(xp), serializeForTravel: () => save(xp) };
    return {
      /** An autosave at this much XP; its upload reaches the account as far as the test lets it. */
      async saveAt(next: number) {
        xp = next;
        persistence.saveQuietly(engine);
        await settle();
      },
      async reset() {
        persistence.reset();
        await settle();
      },
      async quit() {
        persistence.close(engine);
        await settle();
      }
    };
  };

  return {
    account,
    uploads,
    said,
    disk,
    play,
    /** Reconciles and says what the world opens with: the XP in its save, or null for a fresh world. */
    async reopen() {
      expect(await reconcileCloudSave(W, "c1", async () => false, { store })).toBeUndefined();
      return xpOf(disk.save);
    },
    /** Another device picks the account's save up and uploads its own. */
    async otherDeviceSaves(xp: number) {
      account.revision += 1;
      account.body = await gzipJson(save(xp));
    }
  };
}

type Device = Awaited<ReturnType<typeof openDevice>>;

/** When the upload of the old world is stored and answered, as seen from the open that follows the reset. */
const timings: Array<{ name: string; before?: (upload: Upload) => unknown; after?: (upload: Upload) => unknown }> = [
  { name: "answered before the world is reopened", before: (upload) => upload.answer() },
  { name: "stored before, answered after", before: (upload) => upload.store(), after: (upload) => upload.answer() },
  { name: "stored and answered after", after: (upload) => upload.answer() },
  { name: "stored, and never answered", before: (upload) => upload.store() },
  { name: "stored, and the answer lost", before: async (upload) => (upload.store(), await upload.lose()) }
];

describe("a world reset while an upload of it is under way stays reset", () => {
  const games: Array<{ sender: string; start: (device: Device) => Promise<{ reset(): Promise<void>; quit(): Promise<void> }> }> = [
    {
      sender: "the game that was reset",
      async start({ play }) {
        const game = play(73);
        await game.saveAt(80);
        return game;
      }
    },
    {
      sender: "the game before it",
      async start({ play }) {
        const earlier = play(73);
        await earlier.saveAt(80);
        await earlier.quit();
        return play(80);
      }
    }
  ];
  for (const { sender, start } of games) {
    for (const { name, before, after } of timings) {
      test(`sent by ${sender}, ${name}`, async () => {
        const device = await openDevice();
        const game = await start(device);
        await game.reset();
        await game.quit();
        const [upload] = device.uploads;
        await before?.(upload);
        expect(await device.reopen()).toBeNull();
        await after?.(upload);
        expect(await device.reopen()).toBeNull(); // and at every later open, with still nothing saved here
      });
    }
  }

  test("what was still waiting behind it isn't sent", async () => {
    const { play, uploads, reopen } = await openDevice();
    const game = play(73);
    await game.saveAt(80);
    await game.saveAt(81);
    await game.reset();
    await uploads[0].answer();
    expect(uploads).toHaveLength(1);
    expect(await reopen()).toBeNull();
  });
});

describe("after a reset", () => {
  test("the new world's upload waits for the old one's, and then ends the reset", async () => {
    const { play, uploads, said, disk, account, reopen } = await openDevice();
    const old = play(73);
    await old.saveAt(80);
    await old.reset();
    await old.quit();
    const fresh = play(0);
    await fresh.saveAt(2);
    await uploads[0].answer();
    await uploads[1].answer();
    expect(account.revision).toBe(6);
    expect(said.join()).not.toContain("another device"); // it was only ever this one
    disk.save = null; // lost by the browser this time, not reset
    expect(await reopen()).toBe(2);
  });

  test("a new world that went up unanswered is found there when the local save is lost", async () => {
    const { play, uploads, disk, reopen } = await openDevice();
    const old = play(73);
    await old.reset();
    await old.quit();
    const fresh = play(0);
    await fresh.saveAt(2);
    uploads[0].store();
    disk.save = null;
    expect(await reopen()).toBe(2);
  });

  test("what another device saves since still wins", async () => {
    const { play, reopen, otherDeviceSaves } = await openDevice();
    const game = play(73);
    await game.reset();
    await game.quit();
    await otherDeviceSaves(90);
    expect(await reopen()).toBe(90);
  });

  test("one that failed changes nothing: the world goes on, and so do its uploads", async () => {
    const { play, uploads, disk, account, reopen } = await openDevice();
    const game = play(73);
    await game.saveAt(80);
    disk.failing = true;
    await game.reset();
    await uploads[0].answer();
    await game.saveAt(85);
    await uploads[1].answer();
    expect(account.revision).toBe(6);
    disk.save = null;
    expect(await reopen()).toBe(85);
  });
});

describe("an upload whose answer is lost", () => {
  test("isn't taken for another device's save, which would undo what was played since", async () => {
    const { play, uploads, reopen } = await openDevice();
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await uploads[0].lose();
    await game.saveAt(120);
    await uploads[1].lose(); // offline by now
    expect(await reopen()).toBe(120);
  });

  test("lets syncing go on from the next open", async () => {
    const { play, uploads, account, reopen } = await openDevice();
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await uploads[0].lose();
    await reopen();
    await play(80).saveAt(130);
    await uploads[1].answer();
    expect(account.revision).toBe(6);
  });

  test("is forgotten once a later one is answered", async () => {
    const { play, uploads } = await openDevice();
    const game = play(73);
    await game.saveAt(80);
    await uploads[0].lose(); // never got there
    await game.saveAt(85);
    expect(localStorage.getItem(`minecraft_cloud_sent_${W}`)?.split(" ")).toHaveLength(2);
    await uploads[1].answer();
    expect(localStorage.getItem(`minecraft_cloud_sent_${W}`)).toBeNull();
  });

  test("a late answer doesn't set the device back behind a newer upload", async () => {
    const { play, uploads, otherDeviceSaves, reopen } = await openDevice();
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await reopen(); // finds it there
    await otherDeviceSaves(90);
    expect(await reopen()).toBe(90);
    await uploads[0].answer();
    expect(localStorage.getItem(`minecraft_cloud_rev_${W}`)).toBe("6");
  });
});
