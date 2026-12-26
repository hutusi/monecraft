import { afterEach, describe, expect, test } from "bun:test";
import { type CloudSaves, createCloudSaves, gunzipJson, gzipJson } from "./cloudSaves";
import type { SaveData } from "@/lib/game/types";

const REV_KEY = (scope: string) => `minecraft_cloud_rev_${scope}`; // revision cursor, keyed by local save instance
const LEGACY_KEY = "minecraft_cloud_stamps_v1"; // pre-revision: shared map of ISO timestamps (read-only bridge)

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, value)
  };
}

describe("cloud save codec", () => {
  test("gzip round-trips a save-shaped object and actually compresses", async () => {
    const save = {
      version: 17,
      seed: 1337,
      changes: Array.from({ length: 2000 }, (_, i) => [i, i % 5]),
      players: [{ id: "local", hearts: 20 }]
    };
    const bytes = await gzipJson(save);
    // Repetitive block diffs are the whole payload story — they must shrink.
    expect(bytes.byteLength).toBeLessThan(JSON.stringify(save).length / 2);
    const back = await gunzipJson<typeof save>(bytes);
    expect(back).toEqual(save);
  });

  test("gunzip rejects garbage by throwing (callers catch to null)", async () => {
    await expect(gunzipJson(new Uint8Array([1, 2, 3]))).rejects.toBeDefined();
  });
});

describe("pull (open-time reconcile)", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // A *valid* save: `players` is required, and the download now validates
  // through parseSave like every other save seam — a fixture the engine would
  // reject can't stand in for one the cloud hands us.
  const save = { version: 18, seed: 1, changes: [], players: [] } as unknown as SaveData;

  /** Stub the cloud GET with a gzipped body + x-save-revision + x-updated-at headers. */
  function stubBody(body: unknown, saveRevision: number | null, updatedAt: string | null = null): void {
    globalThis.fetch = (async () => {
      const bytes = await gzipJson(body);
      return {
        ok: true,
        status: 200,
        headers: {
          get: (key: string) => (key === "x-save-revision" ? (saveRevision !== null ? String(saveRevision) : null) : key === "x-updated-at" ? updatedAt : null)
        },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      } as unknown as Response;
    }) as unknown as typeof fetch;
  }

  /** The common case: a valid save. */
  function stubCloud(saveRevision: number | null, updatedAt: string | null = null): void {
    stubBody(save, saveRevision, updatedAt);
  }

  function stubStatus(status: number, body = "{}"): void {
    globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
  }

  test("first download (no cursor) adopts the remote save and records the revision on commit", async () => {
    const storage = fakeStorage();
    stubCloud(3);
    const decision = await createCloudSaves({ storage: storage }).pull("c1", "c1", null);
    expect(decision.kind).toBe("adopt");
    if (decision.kind === "adopt") {
      expect(decision.save.version).toBe(18);
      decision.commitCursor();
    }
    expect(storage.getItem(REV_KEY("c1"))).toBe("3");
  });

  // Its local write failed, so what is here is still the older save. Reading the
  // account as "not ahead" from then on would strand its save, and the next upload
  // from here would replace it.
  test("a save taken over that never reached the disk is taken over again", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "2" });
    const here = createCloudSaves({ storage }).stamp("c1", save);
    for (let open = 0; open < 2; open += 1) {
      stubCloud(3);
      expect((await createCloudSaves({ storage }).pull("c1", "c1", here)).kind).toBe("adopt");
    }
  });

  test("without room to note what was taken over, the cursor waits for the caller's word that it is on disk", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "2" });
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (storage.getItem(key) === null) throw new DOMException("full", "QuotaExceededError");
      setItem(key, value);
    };
    stubCloud(3);
    const decision = await createCloudSaves({ storage }).pull("c1", "c1", save);
    expect(storage.getItem(REV_KEY("c1"))).toBe("2");
    if (decision.kind === "adopt") decision.commitCursor();
    expect(storage.getItem(REV_KEY("c1"))).toBe("3");
  });

  test("keeps local when the remote is unchanged since this device's cursor", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "3" });
    stubCloud(3); // the same revision we last synced
    expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", save)).kind).toBe("keep-local");
  });

  test("adopts when another device advanced the remote past the cursor", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "3" });
    stubCloud(4); // ahead of the cursor
    expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", save)).kind).toBe("adopt");
  });

  // Revisions are ordered, so "different" isn't the question — "ahead" is. A
  // remote BEHIND our cursor (a restored backup, a stale replica) must not
  // overwrite newer local progress; the old timestamp cursor compared with ===
  // and would have adopted it.
  test("keeps local when the remote is behind the cursor", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "9" });
    stubCloud(4);
    expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", save)).kind).toBe("keep-local");
    expect(storage.getItem(REV_KEY("c1"))).toBe("9"); // cursor unmoved
  });

  // Per-world keys (not one shared blob): a write to one world's cursor can't
  // clobber another's — the cross-tab read-modify-write race is gone.
  test("cursors are per world — advancing one leaves another's untouched", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "3", [REV_KEY("c2")]: "7" });
    stubCloud(4); // c1 advanced
    const decision = await createCloudSaves({ storage: storage }).pull("c1", "c1", save);
    if (decision.kind === "adopt") decision.commitCursor();
    expect(storage.getItem(REV_KEY("c1"))).toBe("4"); // c1 moved
    expect(storage.getItem(REV_KEY("c2"))).toBe("7"); // c2 untouched
  });

  // One device can hold TWO local copies of ONE cloud world — the account-mode
  // cache (`cloud:<id>`) and a downloaded local world (`<uid>`, linked by cloudId).
  // The cursor is keyed by the LOCAL copy, not the cloud id, so each tracks its
  // own last-synced revision; a stale copy can't borrow the other's base and
  // silently overwrite cloud progress. (Keyed by cloud id, they shared one cursor.)
  test("two local copies of one cloud world reconcile with independent cursors", async () => {
    const storage = fakeStorage({ [REV_KEY("cloud:w")]: "5", [REV_KEY("local1")]: "2" });
    // The account cache is current (its cursor 5 == remote 5) → keep local.
    stubCloud(5);
    expect((await createCloudSaves({ storage: storage }).pull("w", "cloud:w", save)).kind).toBe("keep-local");
    // The downloaded copy is behind (its own cursor 2 < remote 5) → it adopts,
    // and advancing it leaves the account cache's cursor untouched.
    stubCloud(5);
    const behind = await createCloudSaves({ storage: storage }).pull("w", "local1", save);
    expect(behind.kind).toBe("adopt");
    if (behind.kind === "adopt") behind.commitCursor();
    expect(storage.getItem(REV_KEY("local1"))).toBe("5"); // advanced independently
    expect(storage.getItem(REV_KEY("cloud:w"))).toBe("5"); // the sibling copy is untouched
  });

  // The push side of the same decoupling: a stale local copy must send ITS OWN
  // base revision so the server's compare-and-set can reject it — not the sibling
  // copy's base (keyed by cloud id, `local1` would have borrowed `cloud:w`'s 5).
  test("push sends the local copy's base revision, not the cloud id's", async () => {
    const storage = fakeStorage({ [REV_KEY("cloud:w")]: "5", [REV_KEY("local1")]: "2" });
    const sentBase: string[] = [];
    stubCloud(5);
    const get = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (init.method !== "PUT") return get(url, init);
      sentBase.push((init.headers as Record<string, string>)["x-base-revision"]);
      return new Response("{}", { status: 409 }); // server: stale base
    }) as unknown as typeof fetch;
    const result = await createCloudSaves({ storage }).push("w", "local1", save);
    expect(sentBase).toEqual(["2"]); // local1's own base — not cloud:w's 5, nor "" from an absent `rev_w`
    expect(result).toBe("conflict");
  });

  // Another device's or our own? Only the account can tell, and calling it another's
  // would end syncing for the session.
  test("a refusal is no conflict until the account says whose save it has", async () => {
    stubStatus(409);
    const storage = fakeStorage({ [REV_KEY("w")]: "2" });
    expect(await createCloudSaves({ storage }).push("w", "w", save)).toBe("error");
  });

  test("a world that was never saved starts fresh, with or without a local copy", async () => {
    stubStatus(404, '{"error":"no-save"}');
    expect((await createCloudSaves({ storage: fakeStorage() }).pull("c1", "c1", null)).kind).toBe("keep-local");
    expect((await createCloudSaves({ storage: fakeStorage() }).pull("c1", "c1", save)).kind).toBe("keep-local");
  });

  // "Couldn't get it" is not "there isn't one": with no local copy to play, the
  // caller's only move on keep-local is an empty world over the cloud save.
  describe("a cloud save that can't be read", () => {
    const future = { ...save, version: 99 };
    const cases: Array<[string, () => void, string]> = [
      ["a server error", () => stubStatus(500), "unavailable"],
      ["an expired session", () => stubStatus(401), "unavailable"],
      ["a world this account can't see", () => stubStatus(404, '{"error":"not-found"}'), "unavailable"],
      ["a 404 that isn't the API's", () => stubStatus(404, "<h1>Not Found</h1>"), "unavailable"],
      ["no network", () => (globalThis.fetch = (() => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch), "unavailable"],
      ["bytes that aren't a gzip", () => (globalThis.fetch = (async () => new Response("junk")) as unknown as typeof fetch), "corrupt"],
      ["a blob that isn't a save", () => stubBody({ hello: "world" }, 4), "corrupt"],
      ["a save from a newer build", () => stubBody(future, 4), "newer"]
    ];
    for (const [name, stub, reason] of cases) {
      test(`${name}: rejects without a local copy, keeps local with one, and never moves the cursor`, async () => {
        const storage = fakeStorage();
        stub();
        await expect(createCloudSaves({ storage: storage }).pull("c1", "c1", null)).rejects.toMatchObject({ name: "UnreadableSaveError", reason });
        expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", save)).kind).toBe("keep-local");
        expect(storage.getItem(REV_KEY("c1"))).toBeNull(); // the next open has to retry
      });
    }
  });

  // The browser can drop IndexedDB and keep localStorage, so a cursor may outlive
  // the save it describes. "Not ahead of our cursor" then meant an empty world
  // whose next push had a valid base and replaced the cloud save.
  test("with no local save, a cloud save is adopted even if the cursor says we already had it", async () => {
    const storage = fakeStorage({ [REV_KEY("c1")]: "3" });
    stubCloud(3);
    expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", null)).kind).toBe("adopt");
  });

  // The upgrade transition: a device that synced under the OLD timestamp scheme
  // has a durable local save and a legacy timestamp T, but no revision cursor.
  // The revision alone can't say whether local descends from the current cloud —
  // the legacy T vs the server's mtime U decides, and where it can't, the player does.
  describe("a world reset on this device", () => {
    const device = (cursor?: string) => createCloudSaves({ storage: fakeStorage(cursor ? { [REV_KEY("w1")]: cursor } : {}) });
    const reopen = (cloud: CloudSaves) => cloud.pull("w1", "w1", cloud.resetStands("w1") ? "reset" : null);

    test("stays reset, although the account still has the old world", async () => {
      const cloud = device("5");
      cloud.markReset("w1");
      stubCloud(5);
      expect(await reopen(cloud)).toEqual({ kind: "keep-local" });
    });

    test("gives way to what another device saved since", async () => {
      const cloud = device("5");
      cloud.markReset("w1");
      stubCloud(6);
      expect((await reopen(cloud)).kind).toBe("adopt");
    });

    // From then on the account has the new world, and a missing local save is a lost one.
    test("is over once the new world has been uploaded", async () => {
      const cloud = device("5");
      cloud.markReset("w1");
      expect(cloud.resetStands("w1")).toBe(true);
      globalThis.fetch = (async () => Response.json({ saveRevision: 6 })) as unknown as typeof fetch;
      expect(await cloud.push("w1", "w1", cloud.stamp("w1", save))).toBe("saved");
      expect(cloud.resetStands("w1")).toBe(false);
      stubCloud(6);
      expect((await reopen(cloud)).kind).toBe("adopt");
    });

    test("is remembered per local copy, and can be taken back", () => {
      const cloud = device(); // never synced: no cursor yet
      const takeBack = cloud.markReset("w1");
      expect([cloud.resetStands("w1"), cloud.resetStands("cloud:w1")]).toEqual([true, false]);
      takeBack();
      expect(cloud.resetStands("w1")).toBe(false);
    });
  });

  // The order of our saves is a help for later, not a condition for sending them.
  test("a full storage doesn't stop uploads", async () => {
    const storage = fakeStorage({ [REV_KEY("w1")]: "5" });
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (storage.getItem(key) === null) throw new DOMException("full", "QuotaExceededError");
      setItem(key, value);
    };
    globalThis.fetch = (async () => Response.json({ saveRevision: 6 })) as unknown as typeof fetch;
    expect(await createCloudSaves({ storage }).push("w1", "w1", createCloudSaves({ storage }).stamp("w1", save))).toBe("saved");
    expect(storage.getItem(REV_KEY("w1"))).toBe("6");
  });

  describe("upgraded device: local save + legacy timestamp, no revision cursor", () => {
    const T = "2026-01-01T00:00:00.000Z";
    const legacy = { [LEGACY_KEY]: JSON.stringify({ c1: T }) };

    test("cloud UNCHANGED since our last sync (U ≤ T) → keeps local and seeds the revision cursor", async () => {
      const storage = fakeStorage(legacy);
      stubCloud(5, T); // U == T: the cloud is exactly what we last synced
      const decision = await createCloudSaves({ storage: storage }).pull("c1", "c1", save);
      expect(decision.kind).toBe("keep-local"); // local (a descendant of the cloud) survives
      expect(storage.getItem(REV_KEY("c1"))).toBe("5"); // seeded — the next push has a real base, not a 409-loop
    });

    // U > T is ambiguous: `updatedAt` also moves on a RENAME (metadata mtime), so
    // it could be genuinely-newer cloud content OR an unchanged blob whose row was
    // renamed while this device has newer offline edits. Round 4 auto-adopted here
    // and could clobber newer local on a rename-only bump — so now the player picks.
    test("cloud may have DIVERGED (U > T) → conflict; the resolvers seed the cursor either way", async () => {
      const storage = fakeStorage(legacy);
      stubCloud(6, "2026-02-01T00:00:00.000Z"); // U > T
      const decision = await createCloudSaves({ storage: storage }).pull("c1", "c1", save);
      expect(decision.kind).toBe("conflict");
      if (decision.kind === "conflict") {
        expect(decision.cloudSave.version).toBe(18); // the cloud copy is offered as the choice
        decision.commitCursor(false); // so does taking the cloud's, with true
        expect(storage.getItem(REV_KEY("c1"))).toBe("6"); // seeded so sync works after the choice
      }
    });

    // No legacy timestamp to prove local descends from the cloud → also a conflict.
    test("no legacy timestamp → conflict rather than risk clobbering either side", async () => {
      const storage = fakeStorage(); // no legacy, no revision cursor
      stubCloud(5, "2026-02-01T00:00:00.000Z");
      expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", save)).kind).toBe("conflict");
    });

    // A device with no cursor AND no local save is genuinely fresh (or a
    // re-download after deleting the local copy) — adopt, no prompt.
    test("still adopts when there is no local save (a genuine fresh device)", async () => {
      const storage = fakeStorage();
      stubCloud(5, T);
      expect((await createCloudSaves({ storage: storage }).pull("c1", "c1", null)).kind).toBe("adopt");
    });
  });

  // The download used to be a bare cast: whatever JSON came back WAS a SaveData
  // as far as the type system knew, so a malformed blob rode into the engine and
  // threw there. It now goes through parseSave like every other save seam, so a
  // recoverable blob is sanitized BEFORE the engine sees it (one that isn't a
  // save at all is refused — see above).
  test("sanitizes a recoverable remote blob rather than handing the engine a null player", async () => {
    const storage = fakeStorage();
    stubBody({ version: 18, seed: 1, changes: [1], players: [null] }, 4, null);
    const decision = await createCloudSaves({ storage: storage }).pull("c1", "c1", null);
    expect(decision.kind).toBe("adopt");
    if (decision.kind === "adopt") {
      expect(decision.save.players).toEqual([]);
      expect(decision.save.changes).toEqual([]);
    }
  });
});
