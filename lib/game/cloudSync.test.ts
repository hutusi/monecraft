import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { canResume, reconcileCloudSave } from "@/lib/game/cloudReconcile";
import { createCloudSaves, gunzipJson, gzipJson } from "@/lib/game/cloudSaves";
import type { AsyncKv } from "@/lib/game/idbKv";
import { createWorldPersistence } from "@/lib/game/play/persistence";
import { createWorldSaveStore } from "@/lib/game/saveStore";
import type { SaveData } from "@/lib/game/types";

/**
 * One cloud-linked world from play to reopening, with the real persistence, save
 * store, uploads and reconcile, on a disk that can refuse a save and against an
 * account that stores an upload and answers it as two separate steps. Between the
 * two, the save is in the account and this device doesn't know.
 *
 * What is under test is that none of it matters: when an answer comes, whether it
 * does, which game or tab sent the upload, and what the disk took.
 */

const W = "w1";
const CURSOR = `minecraft_cloud_rev_${W}`;
const COPY = `minecraft_cloud_copy_${W}`;

/** A save is told apart by its XP. */
const save = (xp: number) => ({ version: 18, seed: 1, changes: [], players: [{ id: "local", xp }] }) as unknown as SaveData;
const xpOf = (data: SaveData | null) => (data ? (data.players[0].xp ?? null) : null);
/** Long enough for a gzip round trip and everything that follows from it. */
const settle = () => Bun.sleep(3);

type Upload = {
  xp: number;
  /** The account decides on it, if it hasn't yet. */
  store(): void;
  /** ...and the browser hears what became of it. */
  answer(): Promise<void>;
  /** The browser gives up on it, whatever became of it. */
  lose(): Promise<void>;
  open(): boolean;
};

const originalFetch = globalThis.fetch;
beforeEach(() => localStorage.clear());
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** A device whose world has 73 XP, here and in the account, at revision 4. */
async function openDevice({ timeoutMs, onStored = () => {} }: { timeoutMs?: number; onStored?: (xp: number, over: number) => void } = {}) {
  const account = { revision: 4, body: await gzipJson(save(73)), xp: 73 };
  const uploads: Upload[] = [];
  const said: string[] = [];
  /** `slow`: what an upload reads after being refused stays on its way, past any abort, as while it is being unpacked. */
  const net = { online: true, slow: false };
  const reading: Array<() => void> = [];
  const keep = (xp: number, body: Uint8Array) => {
    onStored(xp, account.xp);
    Object.assign(account, { revision: account.revision + 1, body, xp });
  };

  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    if (init.method !== "PUT") {
      if (!net.online) throw new TypeError("offline");
      const response = new Response(account.body as unknown as BodyInit, { headers: { "x-save-revision": String(account.revision) } });
      if (net.slow && init.signal) await new Promise<void>((arrive) => reading.push(arrive));
      return response;
    }
    const body = init.body as unknown as Uint8Array;
    const base = (init.headers as Record<string, string>)["x-base-revision"];
    const xp = xpOf(await gunzipJson<SaveData>(body))!;
    return new Promise<Response>((resolve, reject) => {
      let decided: number | "stale" | undefined;
      let open = true;
      const store = () => {
        if (decided !== undefined) return;
        decided = base === String(account.revision) ? account.revision + 1 : "stale";
        if (decided !== "stale") keep(xp, body);
      };
      const end = async (settleIt: () => void) => {
        open = false;
        settleIt();
        await settle();
      };
      init.signal?.addEventListener("abort", () => void end(() => reject(new DOMException("aborted", "AbortError"))));
      uploads.push({
        xp,
        store,
        open: () => open,
        async answer() {
          store();
          await end(() => resolve(decided === "stale" ? new Response("{}", { status: 409 }) : Response.json({ saveRevision: decided })));
        },
        lose: () => end(() => reject(new TypeError("network")))
      });
    });
  }) as unknown as typeof fetch;

  localStorage.setItem(CURSOR, "4");
  /** `slow`: a delete takes until `go`. */
  const deleting: Array<() => void> = [];
  const disk = {
    records: new Map<string, unknown>([[W, save(73)]]),
    failing: false,
    slow: false,
    async go() {
      deleting.splice(0).forEach((proceed) => proceed());
      await settle();
    }
  };
  const attempt = (work: () => void) => {
    if (disk.failing) throw new Error("disk full");
    work();
  };
  const kv: AsyncKv = {
    ready: async () => true,
    get: async (key) => disk.records.get(key),
    put: async (key, value) => attempt(() => disk.records.set(key, structuredClone(value))),
    async delete(key) {
      if (disk.slow) await new Promise<void>((proceed) => deleting.push(proceed));
      attempt(() => disk.records.delete(key));
    },
    tryPutSync(key, value) {
      if (!disk.failing) disk.records.set(key, structuredClone(value));
      return true; // begun; nobody is left to hear how it ended
    }
  };

  /** localStorage, which can refuse to note where a save belongs. */
  const notes = { failing: false };
  const openStorage = () =>
    ({
      getItem: (key: string) => localStorage.getItem(key),
      removeItem: (key: string) => localStorage.removeItem(key),
      setItem(key: string, value: string) {
        if (notes.failing && key === COPY) throw new DOMException("full", "QuotaExceededError");
        localStorage.setItem(key, value);
      }
    }) as Storage;

  /** All that is lost with a browser tab. */
  const newTab = () => ({ store: createWorldSaveStore({ kv }), cloud: createCloudSaves({ storage: openStorage(), timeoutMs }) });
  let tab = newTab();

  /** A game on this world, starting with this much XP. */
  const play = (start: number) => {
    let xp = start;
    const persistence = createWorldPersistence({ worldId: W, cloudId: "c1", serverOwned: false, say: (text) => said.push(text), remount: () => {}, ...tab });
    const engine = { serialize: () => save(xp), serializeForTravel: () => save(xp) };
    return {
      /** An autosave at this much XP. Its upload gets as far as the test lets it. */
      async saveAt(next: number) {
        xp = next;
        persistence.saveQuietly(engine);
        await settle();
      },
      async reset() {
        persistence.reset();
        await settle();
      },
      async quit(last = xp) {
        xp = last;
        persistence.close(engine);
        await settle();
      },
      /** The page goes away: one last write, begun and not waited for. */
      hide(last = xp) {
        xp = last;
        persistence.flush(engine);
      }
    };
  };

  return {
    account,
    uploads,
    said,
    net,
    disk,
    notes,
    play,
    onDisk: () => xpOf((disk.records.get(W) as SaveData | undefined) ?? null),
    /** What a game would find, right now and in this tab. */
    here: async () => xpOf(await tab.store.read(W)),
    /** Closes the tab, with everything it was still waiting for, and opens another. */
    async replaceTab() {
      await settle();
      uploads.forEach((upload) => {
        upload.answer = async () => upload.store();
        upload.lose = async () => {};
        upload.open = () => false;
      });
      reading.length = 0;
      tab = newTab();
    },
    /** Reconciles, and says what the world opens with: the XP in its save, or null for a fresh world. */
    async reopen(takeCloud: () => boolean = () => false) {
      expect(await reconcileCloudSave(W, "c1", async () => takeCloud(), tab)).toBeUndefined();
      await settle();
      return xpOf(await tab.store.read(W));
    },
    canResume: () => canResume(W, tab),
    /** What a page reload does: it plays on from the disk if it can, and opens the world like any other time if not. */
    async reload() {
      await this.replaceTab();
      return (await this.canResume()) ? this.here() : this.reopen();
    },
    async tryToOpen() {
      return reconcileCloudSave(W, "c1", async () => false, tab);
    },
    /** Another device picks up the account's save and uploads its own. */
    async otherDeviceSaves(xp: number) {
      keep(xp, await gzipJson({ ...save(xp), origin: { copy: "another", branch: 0, number: 1000 } }));
    },
    /** What a refused upload was reading is there now. */
    async arrive() {
      reading.splice(0).forEach((arrive) => arrive());
      await settle();
    },
    /** The account hears of, and answers, everything still on its way or yet to come. */
    async answerAll() {
      for (let upload = uploads.find((u) => u.open()); upload; upload = uploads.find((u) => u.open())) await upload.answer();
    }
  };
}

type Device = Awaited<ReturnType<typeof openDevice>>;

/** Opens the world, and says whether the player had to choose, and what it opens with. */
async function reopen(device: Device, choice: "the account's" | "this one" = "this one") {
  let asked = false;
  const opened = await device.reopen(() => ((asked = true), choice === "the account's"));
  return { asked, opened };
}
const opensWith = (opened: number | null) => ({ asked: false, opened });
const asksAndOpensWith = (opened: number | null) => ({ asked: true, opened });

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
      for (const tab of ["the same tab", "a new tab"]) {
        test(`sent by ${sender}, ${name}, in ${tab}`, async () => {
          const device = await openDevice();
          const game = await start(device);
          await game.reset();
          await game.quit();
          const [upload] = device.uploads;
          await before?.(upload);
          if (tab === "a new tab") await device.replaceTab();
          expect(await reopen(device)).toEqual(opensWith(null));
          await after?.(upload);
          expect(await reopen(device)).toEqual(opensWith(null)); // and at every later open, with still nothing saved here
        });
      }
    }
  }

  test("what was still waiting behind it isn't sent", async () => {
    const device = await openDevice();
    const { play, uploads, answerAll } = device;
    const game = play(73);
    await game.saveAt(80);
    await game.saveAt(81);
    await game.reset();
    await answerAll();
    expect(uploads.map(({ xp }) => xp)).toEqual([80]);
    expect(await reopen(device)).toEqual(opensWith(null));
  });
});

describe("after a reset", () => {
  test("the new world goes up on top of the old one's last upload, and then the reset is over", async () => {
    const device = await openDevice();
    const { play, uploads, said, disk, account, answerAll } = device;
    const old = play(73);
    await old.saveAt(80);
    uploads[0].store();
    await old.reset();
    await old.quit();
    expect(await reopen(device)).toEqual(opensWith(null)); // which finds the old upload in the account
    const fresh = play(0);
    await fresh.saveAt(2);
    expect(uploads.map(({ xp }) => xp)).toEqual([80, 2]); // so this doesn't wait for its answer
    await answerAll();
    expect(account.xp).toBe(2);
    expect(said.join()).not.toContain("another device"); // it was only ever this one
    disk.records.clear(); // lost by the browser this time, not reset
    expect(await reopen(device)).toEqual(opensWith(2));
  });

  test("a new world that went up unanswered is found there when the local save is lost", async () => {
    const device = await openDevice();
    const { play, uploads, disk, replaceTab } = device;
    const old = play(73);
    await old.reset();
    await old.quit();
    await play(0).saveAt(2);
    uploads[0].store();
    await replaceTab();
    disk.records.clear();
    expect(await reopen(device)).toEqual(opensWith(2));
  });

  test("what another device saves since still wins", async () => {
    const device = await openDevice();
    const { play, otherDeviceSaves } = device;
    const game = play(73);
    await game.reset();
    await game.quit();
    await otherDeviceSaves(90);
    expect(await reopen(device)).toEqual(opensWith(90));
  });

  test("one that failed changes nothing: the world goes on, and so do its uploads", async () => {
    const device = await openDevice();
    const { play, uploads, disk, account, replaceTab, answerAll } = device;
    const game = play(73);
    await game.saveAt(80);
    disk.failing = true;
    await game.reset();
    disk.failing = false;
    await uploads[0].answer();
    await game.saveAt(85);
    await answerAll();
    expect(account.xp).toBe(85);
    await replaceTab();
    disk.records.clear();
    expect(await reopen(device)).toEqual(opensWith(85));
  });
});

describe("a reset that fails after the game was left", () => {
  test("changes nothing either: the newest save is still here, and still goes up", async () => {
    const device = await openDevice();
    const { play, uploads, disk, account, onDisk, answerAll } = device;
    const game = play(73);
    await game.saveAt(74);
    await game.saveAt(80); // waits behind it
    disk.failing = true;
    const failed = game.reset();
    await game.quit();
    await failed;
    disk.failing = false;
    await uploads[0].answer();
    expect(await reopen(device)).toEqual(opensWith(80));
    expect(onDisk()).toBe(80);
    await answerAll();
    expect(account.xp).toBe(80);
  });

  test("also if the queue got to that save while the reset was still under way", async () => {
    const device = await openDevice();
    const { play, uploads, disk, account, answerAll } = device;
    const game = play(73);
    await game.saveAt(74);
    await game.saveAt(80);
    disk.failing = true;
    disk.slow = true;
    await game.reset();
    await game.quit();
    await uploads[0].answer(); // it's the next one's turn, and the world is being reset
    disk.slow = false;
    await disk.go();
    disk.failing = false;
    await answerAll();
    expect(account.xp).toBe(80);
  });
});

describe("a reset that fails before anything was saved here", () => {
  test("uploads nothing: without a stamp, it would come back as another device's save", async () => {
    const device = await openDevice();
    const { play, uploads, disk } = device;
    const game = play(73);
    disk.failing = true;
    await game.reset();
    disk.failing = false;
    for (const upload of uploads) {
      upload.store();
      await upload.lose();
    }
    await game.quit(75);
    expect(await reopen(device)).toEqual(opensWith(75));
  });
});

describe("an upload whose answer is lost", () => {
  test("isn't taken for another device's save, which would undo what was played since", async () => {
    const device = await openDevice();
    const { play, uploads, net, replaceTab } = device;
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await uploads[0].lose();
    net.online = false;
    for (let xp = 81; xp <= 120; xp += 1) {
      await game.saveAt(xp);
      await uploads.at(-1)!.lose();
    }
    net.online = true;
    await replaceTab();
    expect(await reopen(device)).toEqual(opensWith(120));
  });

  test("doesn't end syncing: the next one is refused, and goes on top of it", async () => {
    const device = await openDevice();
    const { play, uploads, account, said, answerAll } = device;
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await uploads[0].lose();
    await game.saveAt(85);
    await answerAll();
    expect(account).toMatchObject({ xp: 85, revision: 6 });
    expect(said).toEqual([]);
  });

  test("is given up on after a while, so that the next gets its turn", async () => {
    const device = await openDevice({ timeoutMs: 40 });
    const { play, uploads, account, answerAll } = device;
    const game = play(73);
    await game.saveAt(80);
    await game.saveAt(85);
    expect(uploads).toHaveLength(1);
    await Bun.sleep(60);
    expect(uploads.map(({ xp }) => xp)).toEqual([80, 85]);
    await answerAll();
    expect(account.xp).toBe(85);
  });

  test("a late answer doesn't set the device back behind a newer upload", async () => {
    const device = await openDevice();
    const { play, uploads, otherDeviceSaves } = device;
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await reopen(device); // finds it there
    await otherDeviceSaves(90);
    expect(await reopen(device)).toEqual(opensWith(90));
    await uploads[0].answer();
    expect(localStorage.getItem(CURSOR)).toBe("6");
  });
});

describe("a save still waiting when its game was left", () => {
  test("never lands on top of a later game's", async () => {
    const stored: number[] = [];
    const device = await openDevice({ onStored: (xp) => stored.push(xp) });
    const { play, uploads, answerAll } = device;
    const first = play(73);
    await first.saveAt(74);
    await first.quit(81);
    expect(await reopen(device)).toEqual(opensWith(81));
    const second = play(81);
    await second.quit(120);
    await answerAll();
    expect(uploads.at(-1)!.xp).toBe(120);
    expect(stored).toEqual([...stored].sort((a, b) => a - b));
  });

  test("never lands on top of what another device saved", async () => {
    const device = await openDevice();
    const { play, uploads, account, otherDeviceSaves, answerAll } = device;
    const game = play(73);
    await game.saveAt(74);
    await game.quit(81);
    uploads[0].store();
    await otherDeviceSaves(140);
    expect(await reopen(device)).toEqual(opensWith(140));
    await answerAll();
    expect(account.xp).toBe(140);
  });

  test("doesn't end syncing for the later game when it is refused", async () => {
    const device = await openDevice();
    const { play, uploads, net, account, said, arrive, otherDeviceSaves, answerAll } = device;
    const game = play(73);
    await game.saveAt(74);
    await otherDeviceSaves(90);
    net.slow = true;
    await uploads[0].answer(); // refused, and it looks why
    await game.quit(75);
    expect(await reopen(device)).toEqual(opensWith(90));
    const next = play(90);
    await next.saveAt(91);
    net.slow = false;
    await arrive();
    await next.saveAt(92);
    await answerAll();
    expect(account.xp).toBe(92);
    expect(said).toEqual([]);
  });
});

describe("when there is no room to note where a save belongs", () => {
  test("the account's is still known to be newer than what the disk has", async () => {
    const device = await openDevice();
    const { play, uploads, disk, notes, replaceTab } = device;
    const game = play(73);
    await game.saveAt(74);
    await uploads[0].answer();
    notes.failing = true;
    await game.saveAt(80);
    await uploads[1].answer();
    disk.failing = true;
    await game.saveAt(110);
    uploads[2].store();
    await replaceTab();
    disk.failing = false;
    expect(await reopen(device)).toEqual(opensWith(110));
  });

  test("and what was played on here is still known to contain what the account has", async () => {
    const device = await openDevice();
    const { play, uploads, net, notes, replaceTab } = device;
    const game = play(73);
    await game.saveAt(74);
    await uploads[0].answer();
    notes.failing = true;
    await game.saveAt(80);
    uploads[1].store();
    await uploads[1].lose();
    net.online = false;
    await game.saveAt(120);
    await uploads.at(-1)!.lose();
    net.online = true;
    await replaceTab();
    expect(await reopen(device)).toEqual(opensWith(120));
  });

  test("nor is a number given twice by the next tab", async () => {
    const device = await openDevice();
    const { play, uploads, disk, notes, replaceTab } = device;
    const game = play(73);
    await game.saveAt(74);
    await uploads[0].answer();
    notes.failing = true;
    await game.saveAt(80);
    await uploads[1].answer();
    await replaceTab();
    expect(await reopen(device)).toEqual(opensWith(80));
    disk.failing = true;
    await play(80).saveAt(110);
    uploads[2].store();
    await replaceTab();
    disk.failing = false;
    expect(await reopen(device)).toEqual(opensWith(110));
  });

  test("a reset still stands once there is room again", async () => {
    const device = await openDevice();
    const { play, notes } = device;
    const game = play(73);
    notes.failing = true;
    await game.saveAt(74);
    notes.failing = false;
    await game.saveAt(75);
    await game.reset();
    await game.quit();
    expect(await reopen(device)).toEqual(opensWith(null));
  });

  test("not even which device this is, what was played on here isn't taken for another's", async () => {
    const device = await openDevice();
    const { play, uploads, net, notes, replaceTab } = device;
    notes.failing = true; // from the first save on
    const game = play(73);
    await game.saveAt(80);
    uploads[0].store();
    await uploads[0].lose();
    net.online = false;
    await game.saveAt(120);
    await uploads.at(-1)!.lose();
    net.online = true;
    await replaceTab();
    expect(await reopen(device)).toEqual(opensWith(120));
  });

  for (const { clock, step } of [
    { clock: "stands still", step: 0 },
    { clock: "is set back", step: -3_600_000 }
  ]) {
    test(`and the clock ${clock}, a later save still counts as later`, async () => {
      let time = Date.now();
      const now = spyOn(Date, "now").mockImplementation(() => time);
      try {
        const device = await openDevice();
        const { play, uploads, disk, notes, replaceTab } = device;
        const game = play(73);
        await game.saveAt(74);
        await uploads[0].answer();
        notes.failing = true;
        await game.saveAt(80);
        await uploads[1].answer();
        disk.failing = true;
        time += step;
        await game.saveAt(110);
        uploads[2].store();
        await replaceTab();
        disk.failing = false;
        expect(await reopen(device)).toEqual(opensWith(110));
      } finally {
        now.mockRestore();
      }
    });
  }
});

describe("a page reload", () => {
  test("plays on from this device, without asking the account", async () => {
    const device = await openDevice();
    const { play, uploads } = device;
    const game = play(73);
    await game.saveAt(74);
    await uploads[0].answer();
    game.hide(75);
    await device.replaceTab();
    expect(await device.canResume()).toBe(true);
    expect(await device.here()).toBe(75);
  });

  for (const answered of [true, false]) {
    test(`opens with the account's save if the disk refused it (${answered ? "answered" : "unanswered"})`, async () => {
      const device = await openDevice();
      const { play, uploads, disk, account, answerAll } = device;
      const game = play(73);
      await game.saveAt(74);
      await uploads[0].answer();
      disk.failing = true;
      await game.saveAt(110);
      if (answered) await uploads[1].answer();
      else uploads[1].store();
      const reloading = device.reload();
      disk.failing = false;
      expect(await reloading).toBe(110);
      await play(110).saveAt(111);
      await answerAll();
      expect(account.xp).toBe(111);
    });
  }

  test("offline, doesn't make what is played on from an older save a successor of the account's", async () => {
    const device = await openDevice();
    const { play, uploads, disk, net, account, answerAll } = device;
    const game = play(73);
    await game.saveAt(74);
    await uploads[0].answer();
    disk.failing = true;
    await game.saveAt(110);
    uploads[1].store();
    net.online = false;
    const reloading = device.reload();
    disk.failing = false;
    expect(await reloading).toBe(74);
    net.online = true;
    await play(74).saveAt(76);
    await answerAll();
    expect(account.xp).toBe(110);
    expect(await reopen(device, "the account's")).toEqual(asksAndOpensWith(110));
  });
});

describe("when the disk refused what the account took", () => {
  test("and a later upload lands from a closed tab, the player is asked before it is replaced", async () => {
    const device = await openDevice();
    const { play, uploads, disk, account, replaceTab, answerAll } = device;
    const game = play(73);
    await game.saveAt(74);
    await uploads[0].answer();
    disk.failing = true;
    await game.saveAt(110);
    await uploads[1].answer();
    await game.quit(115);
    await replaceTab();
    disk.failing = false;
    expect(await reopen(device)).toEqual(opensWith(110));
    uploads[2].store();
    await play(110).saveAt(111); // a higher number, but 115 isn't in it
    await answerAll();
    expect(account.xp).toBe(115);
    expect(await reopen(device, "the account's")).toEqual(asksAndOpensWith(115));
  });

  test("another device's save, taken over, still holds for what is played on from it", async () => {
    const device = await openDevice();
    const { play, uploads, disk, account, onDisk, otherDeviceSaves, replaceTab, answerAll } = device;
    await play(73).saveAt(74);
    await uploads[0].answer();
    await otherDeviceSaves(90);
    disk.failing = true;
    expect(await reopen(device)).toEqual(opensWith(90));
    await play(90).saveAt(95);
    await uploads[1].lose();
    expect(await reopen(device)).toEqual(opensWith(95)); // from this tab's memory
    await replaceTab();
    disk.failing = false;
    expect(onDisk()).toBe(74);
    expect(await reopen(device)).toEqual(opensWith(90)); // and not on from 74 as if that had 90 in it
    await play(90).saveAt(91);
    await answerAll();
    expect(account.xp).toBe(91);
  });

  for (const answered of [true, false]) {
    test(`the world opens with the account's, ${answered ? "answered" : "unanswered"}`, async () => {
      const device = await openDevice();
      const { play, uploads, disk, onDisk, replaceTab } = device;
      const game = play(73);
      await game.saveAt(74);
      await uploads[0].answer();
      disk.failing = true;
      await game.saveAt(110);
      if (answered) await uploads[1].answer();
      else uploads[1].store();
      await replaceTab();
      disk.failing = false;
      expect(onDisk()).toBe(74);
      expect(await reopen(device)).toEqual(opensWith(110));
      expect(onDisk()).toBe(110);
    });

    // An older version of the game may have written it since, for all we know.
    test(`the player is asked if the save here has no stamp (${answered ? "answered" : "unanswered"})`, async () => {
      const device = await openDevice();
      const { play, uploads, disk, replaceTab } = device;
      disk.failing = true;
      await play(73).saveAt(110);
      if (answered) await uploads[0].answer();
      else uploads[0].store();
      await replaceTab();
      disk.failing = false;
      expect(await reopen(device, "the account's")).toEqual(asksAndOpensWith(110));
      expect(await reopen(device)).toEqual(opensWith(110));
    });

    // The account's isn't an ancestor of what was played then, whatever their order.
    test(`and the world was then played on offline, the player is asked (${answered ? "answered" : "unanswered"})`, async () => {
      const device = await openDevice();
      const { play, uploads, disk, net, account, said, replaceTab, answerAll } = device;
      disk.failing = true;
      await play(73).saveAt(110);
      if (answered) await uploads[0].answer();
      else uploads[0].store();
      await replaceTab();
      disk.failing = false;
      net.online = false;
      expect(await reopen(device)).toEqual(opensWith(73));
      net.online = true;
      const game = play(73);
      await game.saveAt(75);
      await answerAll();
      expect(account.xp).toBe(110);
      game.hide();
      await answerAll();
      expect(said).toEqual([]); // the autosave found out, quietly, and nothing is sent since
      await replaceTab();
      expect(await reopen(device, "this one")).toEqual(asksAndOpensWith(75));
      await play(75).saveAt(76); // their choice: it goes up now
      await answerAll();
      expect(account.xp).toBe(76);
      expect(await reopen(device)).toEqual(opensWith(76)); // and they aren't asked again
    });
  }
});

describe("a choice that never reached the disk", () => {
  const account: Array<{ whose: string; save: (device: Device) => Promise<unknown> }> = [
    { whose: "another device's save", save: ({ otherDeviceSaves }) => otherDeviceSaves(90) },
    { whose: "this device's own upload", save: async ({ play, uploads }) => (await play(73).saveAt(90), await uploads[0].answer()) }
  ];
  for (const { whose, save } of account) {
    test(`is asked for again: ${whose} isn't part of what is here`, async () => {
      const device = await openDevice();
      device.disk.failing = true;
      await save(device);
      await device.replaceTab();
      await reopen(device, "the account's");
      await device.replaceTab();
      for (let open = 0; open < 2; open += 1) {
        expect(await reopen(device, "the account's")).toEqual(asksAndOpensWith(90));
        await device.replaceTab();
      }
    });
  }
});

/**
 * Any order of events. Every save is a node that knows what it was played on from,
 * so whether one contains another's progress is a question of ancestry, and nothing
 * the account or this device had may ever be dropped for a save that doesn't
 * contain it, unless the player reset the world or chose so.
 */
describe("in any order of events", () => {
  function random(seed: number) {
    let state = seed * 2654435761;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { chance: (p: number) => next() < p, pick: <T>(items: T[]): T => items[Math.floor(next() * items.length)] };
  }

  async function live(seed: number, steps: number) {
    const { chance, pick } = random(seed);
    const story: string[] = [];
    const parents = new Map<number, number | null>([[73, null]]);
    const known = new Set([73]); // to this device: its own, and what it took over
    const givenUp = new Set<number>(); // by the player's choice
    const resets: number[] = [];
    let latest = 73;
    const child = (parent: number | null) => (parents.set((latest += 1), parent), latest);
    const contains = (save: number | null, other: number | null): boolean => {
      for (let node: number | null | undefined = save; node != null; node = parents.get(node)) if (node === other) return true;
      return other === null;
    };
    const root = (save: number) => {
      let node = save;
      for (let parent = parents.get(node); parent != null; parent = parents.get(node)) node = parent;
      return node;
    };
    /** Whether `save` may stand where `other` was. */
    const replaces = (save: number | null, other: number) =>
      contains(save, other) || givenUp.has(other) || (known.has(other) && resets.some((at) => at >= other && (save === null || at < root(save))));
    const fail = (what: string) => {
      throw new Error(`seed ${seed}: ${what}\n  ${story.join("\n  ")}`);
    };

    let trouble = false; // anything that can leave this device without its own newest save
    let others = false;
    const device = await openDevice({
      onStored(xp, over) {
        story.push(`  the account has ${xp} now, instead of ${over}`);
        if (!replaces(xp, over)) fail(`${xp} replaced ${over}, which it doesn't contain`);
      }
    });
    const { account, uploads, said, net, disk } = device;

    let at = 73;
    let game = device.play(at);
    const reopen = async (reloaded = false) => {
      if (!net.online && chance(0.5)) net.online = true;
      const here = await device.here();
      const asked = { times: 0, took: false };
      if (here === null && !net.online && (await device.tryToOpen())) net.online = true; // blocked, until there is a connection
      const there = account.xp;
      const resumed = reloaded && (await device.canResume());
      const choose = () => {
        asked.times += 1;
        asked.took = chance(0.5);
        if (!asked.took) givenUp.add(there);
        return asked.took;
      };
      const opened = resumed ? here : await device.reopen(choose);
      story.push(
        `${resumed ? "resumes" : "opens"} ${net.online ? "" : "offline "}with ${opened} (here ${here}, account ${there}${asked.times ? `, asked: ${asked.took ? "took the account's" : "kept this one"}` : ""})`
      );
      if (asked.times && !trouble && !others) fail("asked the player for no reason");
      // A page reload doesn't look: then the uploads that follow are what must not replace it.
      if (net.online && !resumed && !replaces(opened, there)) fail(`dropped the account's ${there}`);
      const news = [...parents.keys()].some((save) => !known.has(save) && contains(there, save));
      if (here !== null && !contains(opened, here)) {
        if (!asked.took && !(opened === there && news) && !givenUp.has(here)) fail(`dropped ${here}, which was here`);
        // Another device's newer save wins, as ever, or the player said so. The disk may still have some of what lost.
        for (let node: number | null | undefined = here; node != null && !contains(opened, node); node = parents.get(node)) givenUp.add(node);
      }
      if (opened !== null) for (let node: number | null | undefined = opened; node != null; node = parents.get(node)) known.add(node);
      at = opened ?? child(null);
      known.add(at);
      game = device.play(at);
    };
    const advance = () => {
      at = child(at);
      known.add(at);
      return at;
    };

    const events: Array<() => Promise<void>> = [
      async () => (story.push(`saves ${at + 0} -> ${latest + 1}`), await game.saveAt(advance())),
      async () => (story.push(`saves -> ${latest + 1}`), await game.saveAt(advance())),
      async () => {
        const upload = pick(uploads);
        if (!upload) return;
        const what = pick(["store", "answer", "answer", "lose"] as const);
        story.push(`upload of ${upload.xp}: ${what}`);
        await upload[what]();
      },
      async () => {
        story.push(`quits at ${latest + 1}`);
        await game.quit(advance());
        await reopen();
      },
      async () => {
        const flushed = chance(0.7);
        story.push(`closes the tab${flushed ? ` at ${latest + 1}` : ""}`);
        if (flushed) game.hide(advance());
        await device.replaceTab();
        if (!net.online) trouble = true;
        await reopen(chance(0.5));
      },
      async () => {
        if (!chance(0.4)) return;
        const waits = chance(0.5); // to see it through, or leaves at once
        story.push(`resets${waits ? "" : " and leaves"}`);
        const before = await device.here();
        resets.push(latest);
        const reset = game.reset();
        if (waits) await reset;
        await game.quit();
        await reset;
        if (disk.failing) {
          resets.pop(); // "Reset failed"
          const after = await device.here();
          if (before !== null && !contains(after, before)) fail(`a failed reset left ${after} here instead of ${before}`);
        }
        await reopen();
      },
      async () => {
        disk.failing = !disk.failing;
        trouble = true;
        story.push(`the disk ${disk.failing ? "fails" : "works again"}`);
      },
      async () => {
        net.slow = !net.slow;
        story.push(net.slow ? "slow line" : "fast line");
        if (!net.slow) await device.arrive();
      },
      async () => {
        net.online = !net.online;
        story.push(net.online ? "online" : "offline");
      },
      async () => {
        if (!chance(0.3)) return;
        others = true;
        const xp = child(account.xp);
        story.push(`another device saves ${xp}`);
        await device.otherDeviceSaves(xp);
      }
    ];
    for (let step = 0; step < steps; step += 1) await pick(events)();

    // Whatever happened: with everything working again, it all comes together.
    disk.failing = net.slow = false;
    net.online = true;
    story.push("all is well");
    await device.arrive();
    await device.answerAll();
    await game.quit(advance());
    await device.answerAll();
    await reopen();
    said.length = 0;
    await game.saveAt(advance());
    await device.answerAll();
    if (account.xp !== at) fail(`the account is left with ${account.xp} instead of ${at}`);
    if (said.length > 0) fail(`said ${said}`);
    game.hide();
    await device.answerAll();
    await device.replaceTab();
    trouble = others = false;
    const last = at;
    await reopen();
    if (at !== last) fail(`opened with ${at} instead of ${last}`);
  }

  const lives = Number(process.env.CLOUD_SYNC_LIVES ?? 40);
  const from = Number(process.env.CLOUD_SYNC_FROM ?? 1);
  test(`nothing is lost that the player didn't give up (${lives} random lives)`, async () => {
    for (let seed = from; seed < from + lives; seed += 1) {
      localStorage.clear();
      await live(seed, 25);
    }
  }, 60_000);
});
