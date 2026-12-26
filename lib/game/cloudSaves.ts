import { readSaveValue, type UnreadableReason, UnreadableSaveError } from "@/lib/game/save";
import type { SaveData } from "@/lib/game/types";

/**
 * Cloud sync for single-player saves: gzipped SaveData blobs pushed to
 * /api/worlds/:id/save with a last-write-wins stale guard. Each local save copy
 * remembers the `saveRevision` it last saw (its sync cursor, keyed by the local
 * IndexedDB key, not the cloud id — see below); a 409 means another device wrote
 * in between — the caller pulls the newer save and lets the player continue.
 *
 * The cursor is a save REVISION, not a timestamp. It used to be the world row's
 * `updatedAt`, which also served as metadata mtime — so renaming a world moved
 * every other device's cursor and 409'd its next push over a save that had not
 * changed, silently latching sync off for the session. A revision only moves
 * when the blob does. It is stored per world (independent keys, not one shared
 * blob), and a device upgrading off the legacy timestamp scheme bridges via the
 * server's mtime (see `pullCloudSaveIfNewer`).
 *
 * Wired into the shell: WorldSelect uploads an sp-cloud world (`pushSave`),
 * cloudReconcile.ts settles which save opens (`pullCloudSaveIfNewer`), and
 * lib/game/play/persistence.ts pushes on autosave/quit for a
 * `WorldMeta.cloudId`-linked, signed-in world.
 */

/**
 * The revision cursor is stored under its own key (`minecraft_cloud_rev_<scope>`),
 * NOT one shared JSON blob. A shared blob is a read-modify-write: two tabs saving
 * different worlds both read the map and write back, and the second clobbers the
 * first's entry — the lost world then pushes with an empty base, 409s, and
 * latches sync off. Independent keys make each write touch only its own scope.
 *
 * The scope is the **local save instance** (its IndexedDB key), not the cloud
 * world id: one device can hold two local copies of one cloud world — the
 * account-mode cache (`cloud:<id>`) and a downloaded local world (`<uid>`, linked
 * by cloudId) — and each has its own sync state. Keying the cursor by cloud id
 * made them share one, so a stale copy could push past the other's base and
 * silently overwrite cloud progress. The cursor tracks "what THIS local copy last
 * synced"; the cloud id only names which server world to fetch/push.
 */
const REV_KEY_PREFIX = "minecraft_cloud_rev_";

/**
 * The pre-revision cursor: a shared JSON map of ISO timestamps (the world row's
 * `updatedAt` each device last saw). Still on upgraded devices; read ONLY to
 * bridge the one-time transition to revision cursors — never written.
 */
const LEGACY_STAMPS_KEY = "minecraft_cloud_stamps_v1";

function readRevision(scope: string, storage: Storage = localStorage): number | undefined {
  const raw = storage.getItem(REV_KEY_PREFIX + scope);
  if (raw === null) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) ? n : undefined;
}

function writeRevision(scope: string, revision: number, storage: Storage = localStorage): void {
  storage.setItem(REV_KEY_PREFIX + scope, String(revision));
}

/**
 * A reset deletes the local save and leaves the cloud's until the new world's
 * first upload replaces it. In between, a reset world looks like one whose save
 * went missing, and that gets the cloud copy back. So the reset is noted, with
 * the cursor as it was, and counts only while the cursor stays there: the first
 * upload ends it, and a save lost after that is fetched as it should be. An upload
 * of the old world that was already under way moves the cursor too, so whoever
 * sent it notes the reset again (lib/game/play/persistence.ts).
 */
const RESET_KEY_PREFIX = "minecraft_cloud_reset_";
const resetStamp = (scope: string, storage: Storage) => String(readRevision(scope, storage) ?? "never synced");

export function markReset(localScope: string, storage: Storage = localStorage): void {
  try {
    storage.setItem(RESET_KEY_PREFIX + localScope, resetStamp(localScope, storage));
  } catch {
    // Storage full or blocked: the reset still goes ahead, just without this note.
  }
}

/** The save is still there after all. */
export function clearReset(localScope: string, storage: Storage = localStorage): void {
  try {
    storage.removeItem(RESET_KEY_PREFIX + localScope);
  } catch {
    // It couldn't be written either.
  }
}

/** Whether this local copy was reset and nothing has been synced since. */
export function resetStands(localScope: string, storage: Storage = localStorage): boolean {
  return storage.getItem(RESET_KEY_PREFIX + localScope) === resetStamp(localScope, storage);
}

/** This world's legacy timestamp cursor (the `updatedAt` last synced under the old scheme), or undefined. */
function readLegacyTimestamp(cloudWorldId: string, storage: Storage = localStorage): string | undefined {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(LEGACY_STAMPS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object") return undefined;
    const value = (parsed as Record<string, unknown>)[cloudWorldId];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function gzipJson(value: unknown): Promise<Uint8Array> {
  const stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipJson<T>(bytes: Uint8Array): Promise<T> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return (await new Response(stream).json()) as T;
}

export type PushResult = "saved" | "conflict" | "error";

/**
 * Uploads a save; "conflict" means another device wrote first — pull before
 * retrying. `localScope` is this local copy's IndexedDB key: it scopes the sync
 * cursor so two local copies of one cloud world don't share (and clobber) a base.
 */
export async function pushSave(cloudWorldId: string, localScope: string, save: SaveData, storage: Storage = localStorage): Promise<PushResult> {
  try {
    const body = await gzipJson(save);
    // No cursor = this local copy has never seen the world's blob, i.e. a first
    // upload. The server accepts that only against a never-saved world, so it
    // can't clobber.
    const base = readRevision(localScope, storage);
    const response = await fetch(`/api/worlds/${cloudWorldId}/save`, {
      method: "PUT",
      headers: {
        "content-type": "application/gzip",
        "x-save-version": String(save.version),
        "x-base-revision": base === undefined ? "" : String(base)
      },
      body: body as unknown as BodyInit
    });
    if (response.status === 409) return "conflict";
    if (!response.ok) return "error";
    const { saveRevision } = (await response.json()) as { saveRevision: number };
    writeRevision(localScope, saveRevision, storage);
    return "saved";
  } catch {
    return "error";
  }
}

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
async function fetchCloudSave(cloudWorldId: string): Promise<CloudSave> {
  let response: Response;
  let bytes: Uint8Array;
  try {
    response = await fetch(`/api/worlds/${cloudWorldId}/save`);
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
  return { kind: "save", save: result.save, saveRevision: Number.isInteger(header) ? header : null, updatedAt: response.headers.get("x-updated-at") };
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
 *  - `conflict` — an upgrade where local and cloud may have DIVERGED and the
 *    timestamps can't say which is newer (see below). The caller asks the player
 *    to choose, then either writes `cloudSave` (take cloud) or keeps local; both
 *    call `commitCursor` to seed the revision so sync works afterward — not a
 *    false claim, because the player has explicitly resolved which content wins.
 */
export type PullDecision =
  | { kind: "adopt"; save: SaveData; commitCursor: () => void }
  | { kind: "keep-local" }
  | { kind: "conflict"; cloudSave: SaveData; commitCursor: () => void };

/**
 * Open-time reconcile: adopt the remote save ONLY when it advanced past what this
 * device last synced (its cursor). So re-opening a world you played offline keeps
 * your newer local progress instead of clobbering it with an older cloud copy;
 * a first download (no cursor yet) always adopts, and a genuine remote write from
 * another device wins (last-write-wins — the push side warns on the conflict).
 *
 * Revisions are ordered, so this asks whether the remote is strictly AHEAD of
 * the cursor rather than merely different — a remote behind our cursor (a
 * restored backup, a stale replica) leaves local progress alone.
 *
 * `hasLocalSave` disambiguates the one case a missing revision cursor can't: a
 * genuinely fresh device (no local, no cursor → first download, adopt) from an
 * upgraded device that synced under the OLD timestamp cursor scheme (local
 * exists, no revision cursor yet). For that upgrade, the revision alone can't
 * say whether local descends from the current cloud — but the legacy timestamp
 * cursor T against the server's mtime U gets us most of the way:
 *   - U ≤ T (cloud unchanged since our last sync): local descends from it → keep
 *     local and seed the revision cursor. A later push to R+1 is a legit
 *     continuation, not a false claim.
 *   - U > T, or no T: the cloud MAY have advanced — but U also moves on a rename
 *     (metadata mtime), so "advanced" is ambiguous: it could be genuinely-newer
 *     cloud content, or an unchanged blob whose row was renamed while this device
 *     has newer offline edits. There is no un-contaminated timestamp to tell them
 *     apart, so rather than auto-pick (and risk clobbering either side), return
 *     `conflict` and let the player choose.
 *
 * With no local save there is nothing to protect, so any cloud save is adopted
 * whatever the cursor says — a cursor can outlive its blob (IndexedDB dropped by
 * the browser, localStorage kept), and trusting it there booted an empty world
 * whose next push, carrying a valid base, replaced the cloud save. For the same
 * reason a cloud save that can't be fetched or read REJECTS with
 * UnreadableSaveError when there is no local copy to play instead.
 */
export async function pullCloudSaveIfNewer(
  cloudWorldId: string,
  localScope: string,
  hasLocalSave: boolean,
  storage: Storage = localStorage
): Promise<PullDecision> {
  const result = await fetchCloudSave(cloudWorldId);
  if (result.kind === "none") return { kind: "keep-local" };
  if (result.kind === "unreadable") {
    if (hasLocalSave) return { kind: "keep-local" };
    throw new UnreadableSaveError(result.reason);
  }
  const cursor = readRevision(localScope, storage);
  const revision = result.saveRevision;
  const seedCursor = () => {
    if (revision !== null) writeRevision(localScope, revision, storage);
  };
  if (!hasLocalSave) return { kind: "adopt", save: result.save, commitCursor: seedCursor };
  if (cursor === undefined) {
    // Ambiguous upgrade — decide with the legacy timestamp cursor vs server mtime.
    // The legacy stamp map predates per-instance cursors and is keyed by cloud id.
    const legacyT = readLegacyTimestamp(cloudWorldId, storage);
    const cloudUnchanged = legacyT !== undefined && result.updatedAt !== null && result.updatedAt <= legacyT;
    if (cloudUnchanged) {
      seedCursor(); // keep local, seed (honest — local descends from the cloud)
      return { kind: "keep-local" };
    }
    // Diverged, and the timestamps can't say which is newer → the player chooses.
    return { kind: "conflict", cloudSave: result.save, commitCursor: seedCursor };
  }
  if (revision === null) return { kind: "adopt", save: result.save, commitCursor: () => {} }; // no revision to reason about
  if (revision <= cursor) return { kind: "keep-local" }; // not ahead of our last sync
  return { kind: "adopt", save: result.save, commitCursor: seedCursor };
}
