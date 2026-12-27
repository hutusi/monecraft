import {
  continueFrom,
  isStored,
  hasNewest,
  isOutdated,
  keepOver,
  type LocalSave,
  markReset,
  readLegacyStamp,
  readRevision,
  recordSynced,
  relationTo,
  resetStands,
  stampSave,
  stampTakenOver
} from "@/lib/game/cloudCopy";
import { type CloudPush, type CloudPushQueue, createCloudPushQueue } from "@/lib/game/cloudPushQueue";
import { readSaveValue, type UnreadableReason, UnreadableSaveError } from "@/lib/game/save";
import type { SaveData } from "@/lib/game/types";

/**
 * Cloud sync for single-player saves: gzipped SaveData blobs pushed to
 * /api/worlds/:id/save with a last-write-wins stale guard. Each local save copy
 * remembers the `saveRevision` it last saw (its sync cursor) and sends it along;
 * a 409 means the account has moved on. Which copy made a save, and in what order,
 * is written on the save itself (cloudCopy.ts).
 *
 * The cursor is a save REVISION, not a timestamp. It used to be the world row's
 * `updatedAt`, which also served as metadata mtime — so renaming a world moved
 * every other device's cursor and 409'd its next push over a save that had not
 * changed, silently latching sync off for the session. A revision only moves
 * when the blob does. A device upgrading off the legacy timestamp scheme bridges
 * via the server's mtime (see `pull`).
 *
 * Wired into the shell: WorldSelect uploads an sp-cloud world (`push`),
 * cloudReconcile.ts settles which save opens (`pull`), and
 * lib/game/play/persistence.ts uploads on autosave/quit for a
 * `WorldMeta.cloudId`-linked, signed-in world.
 */

export async function gzipJson(value: unknown): Promise<Uint8Array> {
  const stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipJson<T>(bytes: Uint8Array): Promise<T> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return (await new Response(stream).json()) as T;
}

/** "outdated": this copy has moved on since that save, so it wasn't sent. */
export type PushResult = "saved" | "conflict" | "error" | "outdated";

/** Generous, for a big world on a slow line. Past it the upload counts as failed, and the next one gets its turn. */
const UPLOAD_TIMEOUT_MS = 120_000;

type CloudSave =
  | { kind: "save"; save: SaveData; saveRevision: number | null; updatedAt: string | null }
  /** The server answered: this world has never been saved. */
  | { kind: "none" }
  /** There is a save (or might be — the server never answered) and we don't have it. */
  | { kind: "unreadable"; reason: UnreadableReason };

/**
 * Fetches the cloud blob + its revision + mtime. "No save up there" and "couldn't
 * get it" stay separate answers: a caller with no local copy starts a fresh world
 * on the first and must not on the second.
 *
 * A downloaded blob is decoded input, not a SaveData, so it goes through the same
 * validation as every other save seam.
 */
async function fetchCloudSave(cloudWorldId: string, signal?: AbortSignal): Promise<CloudSave> {
  let response: Response;
  let bytes: Uint8Array;
  try {
    response = await fetch(`/api/worlds/${cloudWorldId}/save`, { signal });
    // A 404 is also "no such world" and "not yours any more": only this one says
    // there is no save.
    if (response.status === 404 && ((await response.json()) as { error?: unknown }).error === "no-save") return { kind: "none" };
    if (!response.ok) return { kind: "unreadable", reason: "unavailable" };
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return { kind: "unreadable", reason: "unavailable" }; // offline, the download was cut off, or an answer that isn't the API's
  }
  let value: unknown;
  try {
    value = await gunzipJson<unknown>(bytes);
  } catch {
    return { kind: "unreadable", reason: "corrupt" };
  }
  const result = readSaveValue(value);
  if (!result.ok) return { kind: "unreadable", reason: result.reason };
  const header = Number.parseInt(response.headers.get("x-save-revision") ?? "", 10);
  return {
    kind: "save",
    save: result.save,
    saveRevision: Number.isInteger(header) ? header : null,
    updatedAt: response.headers.get("x-updated-at")
  };
}

/**
 * The open-time reconcile's verdict:
 *  - `adopt` — take the remote save; the caller writes it locally, then calls
 *    `commitCursor` (only after that write durably commits — the cursor claims
 *    THIS device holds the revision, so advancing it past a failed write would
 *    make every later open read the remote as "not ahead" and decline to adopt,
 *    stranding the cloud save).
 *  - `keep-local` — this device's save is at least as new, or there is no save
 *    anywhere yet; leave what's here untouched.
 *  - `conflict` — local and cloud may have DIVERGED, and nothing says which one
 *    is wanted. The caller asks the player to choose, writes `cloudSave` if that
 *    is the answer, and calls `commitCursor` with it either way.
 */
export type PullDecision =
  | { kind: "adopt"; save: SaveData; commitCursor: () => void }
  | { kind: "keep-local" }
  | { kind: "conflict"; cloudSave: SaveData; commitCursor: (tookCloud: boolean) => void };

/** One browser tab's side of the sync. `localKey` is always the local copy's IndexedDB key. */
export type CloudSaves = {
  /** Marks a save as the copy's newest. Every save of a linked world needs it, before it is written anywhere. */
  stamp(localKey: string, save: SaveData): SaveData;
  /** Queues a stamped save for upload, after the one under way and in place of any still waiting. */
  upload(cloudWorldId: string, localKey: string, save: SaveData, asker: Omit<CloudPush, "send">): void;
  /** Uploads right away. "conflict" means another device wrote first — pull before retrying. */
  push(cloudWorldId: string, localKey: string, save: SaveData): Promise<PushResult>;
  pull(cloudWorldId: string, localKey: string, local: LocalSave): Promise<PullDecision>;
  /** Whether what is on this device is this copy's newest save, so that a game can go on from it without asking the account. */
  hasNewest(localKey: string, local: Exclude<LocalSave, null>): boolean;
  /** Call before a game goes on from what is on this device. */
  continueFrom(localKey: string, local: Exclude<LocalSave, null>): void;
  /** Notes a reset, so that the account's copy doesn't undo it. Returns how to take it back. */
  markReset(localKey: string): () => void;
  resetStands(localKey: string): boolean;
};

export function createCloudSaves(deps: { storage?: Storage; timeoutMs?: number } = {}): CloudSaves {
  // Lazy so importing this module never touches localStorage (SSR-safe).
  const storage = () => deps.storage ?? localStorage;
  const queues = new Map<string, CloudPushQueue>();
  /** Uploads under way: the revision each goes on top of. */
  const sending = new Map<string, { base: number; abort(): void }>();

  /** Null for a revision we have moved past: an answer that comes late, or an account that lags behind. */
  const ifNews = (localKey: string, revision: number | null) => (revision !== null && revision > (readRevision(localKey, storage()) ?? 0) ? revision : null);

  /** Never rejects, so an upload that failed can't hold up the next. */
  const push = async (cloudWorldId: string, localKey: string, save: SaveData): Promise<PushResult> => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, deps.timeoutMs ?? UPLOAD_TIMEOUT_MS);
    try {
      const body = await gzipJson(save);
      for (let retry = false; ; retry = true) {
        if (isOutdated(localKey, save.origin, storage())) return "outdated";
        // No cursor = this local copy has never seen the world's blob, i.e. a first
        // upload. The server accepts that only against a never-saved world, so it
        // can't clobber.
        const base = readRevision(localKey, storage());
        sending.set(localKey, { base: base ?? 0, abort });
        const response = await fetch(`/api/worlds/${cloudWorldId}/save`, {
          method: "PUT",
          headers: {
            "content-type": "application/gzip",
            "x-save-version": String(save.version),
            "x-base-revision": base === undefined ? "" : String(base)
          },
          body: body as unknown as BodyInit,
          signal: controller.signal
        });
        if (response.ok) {
          const { saveRevision } = (await response.json()) as { saveRevision: number };
          recordSynced(localKey, save.origin, ifNews(localKey, saveRevision), storage());
          return "saved";
        }
        if (response.status !== 409) return "error";
        // Refused, because the account has moved on. That can be our own doing: an
        // upload whose answer never came. Then this one goes on top of it.
        const there = await fetchCloudSave(cloudWorldId, controller.signal);
        if (there.kind === "unreadable" && there.reason === "unavailable") return "error"; // can't tell: the next save asks again
        if (isOutdated(localKey, save.origin, storage())) return "outdated"; // the world was opened with that save meanwhile
        if (retry || there.kind !== "save") return "conflict";
        const found = { origin: there.save.origin, revision: there.saveRevision };
        if (relationTo(localKey, save, found, storage()) !== "contained") return "conflict";
        recordSynced(localKey, there.save.origin, there.saveRevision, storage());
      }
    } catch {
      return "error";
    } finally {
      clearTimeout(timer);
      if (sending.get(localKey)?.abort === abort) sending.delete(localKey);
    }
  };

  const decide = (cloudWorldId: string, localKey: string, local: LocalSave, there: Extract<CloudSave, { kind: "save" }>): PullDecision => {
    const { saveRevision: revision, updatedAt } = there;
    // Stamped as this copy's newest at once, so that nothing older still waiting
    // to go up can land on top of it.
    const adopt = (): PullDecision => {
      const save = stampTakenOver(localKey, there.save, storage());
      const commitCursor = () => recordSynced(localKey, save.origin, revision, storage());
      if (isStored(localKey, save.origin, storage())) commitCursor();
      return { kind: "adopt", save, commitCursor };
    };
    const conflict = (local: Exclude<LocalSave, null>): PullDecision => {
      const cloudSave = stampTakenOver(localKey, there.save, storage());
      return {
        kind: "conflict",
        cloudSave,
        commitCursor: (tookCloud) =>
          tookCloud ? recordSynced(localKey, cloudSave.origin, revision, storage()) : keepOver(localKey, local, revision, storage())
      };
    };

    if (local === null) return adopt();
    switch (relationTo(localKey, local, { origin: there.save.origin, revision }, storage())) {
      case "ahead":
        return adopt();
      case "contained":
        recordSynced(localKey, there.save.origin, ifNews(localKey, revision), storage());
        return { kind: "keep-local" };
      case "parted":
        return conflict(local);
      case "unknown":
    }
    // Ambiguous upgrade — decide with the legacy timestamp cursor vs server mtime.
    // The legacy stamp map predates per-instance cursors and is keyed by cloud id.
    const legacy = readLegacyStamp(cloudWorldId, storage());
    if (legacy === undefined || !updatedAt || Date.parse(updatedAt) > Date.parse(legacy)) return conflict(local);
    // Cloud unchanged since our last sync → local is at least as new. Keep it,
    // and seed the cursor so its later pushes carry a real base.
    recordSynced(localKey, undefined, revision, storage());
    return { kind: "keep-local" };
  };

  return {
    stamp: (localKey, save) => stampSave(localKey, save, storage()),
    upload(cloudWorldId, localKey, save, asker) {
      let queue = queues.get(localKey);
      if (!queue) queues.set(localKey, (queue = createCloudPushQueue()));
      queue.enqueue({ ...asker, send: () => push(cloudWorldId, localKey, save) });
    },
    push,

    /**
     * Whether to open the account's save or the one here.
     *
     * Of two saves this copy made, the higher number wins, wherever it is. That is
     * usually the one here: an upload never runs ahead of the save it was made from,
     * unless the disk refused that one.
     *
     * Another device's is adopted ONLY when it advanced past what this copy last
     * synced (its cursor). So re-opening a world you played offline keeps your local
     * progress — the remote is still at or behind your cursor — instead of silently
     * reverting to an older cloud copy. "Advanced" is an ordering on `saveRevision`,
     * a monotonic counter, so a genuinely newer save is *ahead* of the cursor rather
     * than merely different — a remote behind our cursor (a restored backup, a stale
     * replica) leaves local progress alone.
     *
     * No cursor, but a save here: either a device that synced under the OLD timestamp
     * scheme, or one that went on from an older save (`continueFrom`). For the first,
     * the legacy timestamp T (the cloud mtime this device last synced to) and the
     * server's current mtime U can still tell:
     *   - U ≤ T: the cloud hasn't advanced since our last sync → local (a descendant)
     *     is at least as new → keep it, seed the cursor so later pushes have a base.
     *   - U > T, or no T: AMBIGUOUS. `updatedAt` advances on a content write AND on a
     *     metadata-only rename, so U > T could be genuinely-newer cloud content or an
     *     unchanged blob whose row was renamed while this device has newer offline
     *     edits. So rather than auto-pick (and risk clobbering either side), return
     *     `conflict` and let the player choose.
     *
     * With nothing here there is nothing to protect ("reset" is not that case: the
     * empty world is what the player chose), so any cloud save is adopted whatever
     * the cursor says — a cursor can outlive its blob (IndexedDB dropped by the
     * browser, localStorage kept), and trusting it there booted an empty world whose
     * next push, carrying a valid base, replaced the cloud save. For the same reason
     * a cloud save that can't be fetched or read REJECTS with UnreadableSaveError
     * when there is no local copy to play instead.
     */
    async pull(cloudWorldId, localKey, local) {
      const there = await fetchCloudSave(cloudWorldId);
      if (there.kind === "none") return { kind: "keep-local" };
      if (there.kind === "unreadable") {
        if (local !== null) return { kind: "keep-local" };
        throw new UnreadableSaveError(there.reason);
      }
      const decision = decide(cloudWorldId, localKey, local, there);
      // The account has moved past the save our upload goes on top of: it is in, or
      // it never will be. Either way the next one needn't wait for the answer.
      const upload = sending.get(localKey);
      if (upload && there.saveRevision !== null && there.saveRevision > upload.base) upload.abort();
      return decision;
    },
    hasNewest: (localKey, local) => hasNewest(localKey, local, storage()),
    continueFrom: (localKey, local) => continueFrom(localKey, local, storage()),
    markReset: (localKey) => markReset(localKey, storage()),
    resetStands: (localKey) => resetStands(localKey, storage())
  };
}

/** The app-wide one. Construction is lazy inside — importing this is SSR-safe. */
export const cloudSaves: CloudSaves = createCloudSaves();
