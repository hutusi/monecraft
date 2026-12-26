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
 * the cursor as it was, and stands while the cursor stays there: the new world's
 * first upload ends it, and a save lost after that is fetched as it should be.
 *
 * The note also counts the resets, which tells the copy's lives apart: an upload
 * belongs to the life it was saved in, however late it goes out or is answered.
 */
const RESET_KEY_PREFIX = "minecraft_cloud_reset_";

function readReset(scope: string, storage: Storage): { count: number; at: string | undefined } {
  const [count, at] = (storage.getItem(RESET_KEY_PREFIX + scope) ?? "").split("@");
  return { count: Number.parseInt(count, 10) || 0, at };
}

const cursorNow = (scope: string, storage: Storage) => String(readRevision(scope, storage) ?? "never synced");

function writeReset(scope: string, count: number, storage: Storage): void {
  storage.setItem(RESET_KEY_PREFIX + scope, `${count}@${cursorNow(scope, storage)}`);
}

/** Which life this local copy is in: every reset starts the next one. */
export function currentLife(localScope: string, storage: Storage = localStorage): number {
  return readReset(localScope, storage).count;
}

/** Notes a reset. Returns how to take it back, for when the save turns out to be there still. */
export function markReset(localScope: string, storage: Storage = localStorage): () => void {
  const key = RESET_KEY_PREFIX + localScope;
  const before = storage.getItem(key);
  try {
    writeReset(localScope, currentLife(localScope, storage) + 1, storage);
  } catch {
    return () => {}; // Storage full or blocked: the reset still goes ahead, just without this note.
  }
  return () => (before === null ? storage.removeItem(key) : storage.setItem(key, before));
}

/** Whether this local copy was reset and nothing of the new world has been synced since. */
export function resetStands(localScope: string, storage: Storage = localStorage): boolean {
  return readReset(localScope, storage).at === cursorNow(localScope, storage);
}

/**
 * The uploads this copy has sent and not heard back about. The account may have
 * stored one all the same: the answer is slow, the line broke, the tab was
 * closed. Its save then looks like another device's, ahead of our cursor, and
 * would be adopted over whatever was played since. The account hands back the
 * very bytes it was sent, so an upload can be recognized there by its content.
 */
const SENT_KEY_PREFIX = "minecraft_cloud_sent_";
/** Only failing uploads pile up, one per autosave: this is eight hours of them, in about 40 KB. */
const MAX_SENT = 2000;

type SentUpload = { id: string; life: number };

/** Gzip data ends in a checksum of its contents and their length. */
const uploadId = (gzipped: Uint8Array) => Array.from(gzipped.subarray(-8), (byte) => byte.toString(16).padStart(2, "0")).join("");

function readSent(scope: string, storage: Storage): SentUpload[] {
  const entries = (storage.getItem(SENT_KEY_PREFIX + scope) ?? "").split(" ").filter(Boolean);
  return entries.map((entry) => {
    const [id, life] = entry.split("@");
    return { id, life: Number.parseInt(life, 10) || 0 };
  });
}

function writeSent(scope: string, sent: SentUpload[], storage: Storage): void {
  const key = SENT_KEY_PREFIX + scope;
  try {
    if (sent.length === 0) storage.removeItem(key);
    else storage.setItem(key, sent.map(({ id, life }) => `${id}@${life}`).join(" "));
  } catch {
    // Storage full: better an upload we might not recognize than none.
  }
}

/**
 * One of this copy's own uploads is in the account at `revision`: its answer
 * says so, or it was found there. Whichever comes first settles it.
 */
function landed(scope: string, upload: SentUpload, revision: number, storage: Storage): void {
  const cursor = readRevision(scope, storage);
  if (cursor !== undefined && revision <= cursor) return; // late news: something newer has been synced
  const { count } = readReset(scope, storage);
  const oldWorld = upload.life !== count && resetStands(scope, storage);
  writeRevision(scope, revision, storage);
  if (oldWorld) writeReset(scope, count, storage); // it moved the cursor, but the reset is as wanted as before
  // The account takes an upload only on top of the save it was based on, so
  // nothing sent before this one can still get in.
  const sent = readSent(scope, storage);
  writeSent(scope, sent.slice(sent.findIndex(({ id }) => id === upload.id) + 1), storage);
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

/** "discarded": the world was reset before this save of the old one had its turn, so it wasn't sent. */
export type PushResult = "saved" | "conflict" | "error" | "discarded";

/** The last upload of each local copy, whichever game sent it. */
const lanes = new Map<string, Promise<PushResult>>();

/**
 * Uploads a save; "conflict" means another device wrote first — pull before
 * retrying. `localScope` is this local copy's IndexedDB key: it scopes the sync
 * cursor so two local copies of one cloud world don't share (and clobber) a base.
 * `life` is the one the save was made in, if that may have ended by now.
 *
 * One at a time per local copy, across games: leaving a world and coming back
 * starts a new game while the old one's last upload may still be on its way. Sent
 * side by side they carry the same base revision, and one would be refused as if
 * another device had written.
 */
export function pushSave(
  cloudWorldId: string,
  localScope: string,
  save: SaveData,
  { storage = localStorage, life = currentLife(localScope, storage) }: { storage?: Storage; life?: number } = {}
): Promise<PushResult> {
  const before = lanes.get(localScope) ?? Promise.resolve();
  const turn = before.then(() => upload(cloudWorldId, localScope, save, life, storage));
  lanes.set(localScope, turn);
  return turn;
}

/** Never rejects, so an upload that failed can't hold up the next. */
async function upload(cloudWorldId: string, localScope: string, save: SaveData, life: number, storage: Storage): Promise<PushResult> {
  try {
    if (life !== currentLife(localScope, storage)) return "discarded";
    const body = await gzipJson(save);
    const sent = { id: uploadId(body), life };
    // No cursor = this local copy has never seen the world's blob, i.e. a first
    // upload. The server accepts that only against a never-saved world, so it
    // can't clobber.
    const base = readRevision(localScope, storage);
    writeSent(localScope, [...readSent(localScope, storage), sent].slice(-MAX_SENT), storage); // before it goes: there may be no after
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
    landed(localScope, sent, saveRevision, storage);
    return "saved";
  } catch {
    return "error";
  }
}

type CloudSave =
  | { kind: "save"; id: string; save: SaveData; saveRevision: number | null; updatedAt: string | null }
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
  return {
    kind: "save",
    id: uploadId(bytes),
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

/** What this device has of a world: its save, nothing because the player just reset it, or nothing at all. */
export type LocalCopy = "saved" | "reset" | "none";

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
 * Ahead isn't always another device's doing: it may be an upload of our own whose
 * answer never arrived. That one is recognized and treated as if it had.
 *
 * `local` disambiguates the one case a missing revision cursor can't: a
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
 * With no local save there is nothing to protect ("reset" is not that case: the
 * empty world is what the player chose), so any cloud save is adopted
 * whatever the cursor says — a cursor can outlive its blob (IndexedDB dropped by
 * the browser, localStorage kept), and trusting it there booted an empty world
 * whose next push, carrying a valid base, replaced the cloud save. For the same
 * reason a cloud save that can't be fetched or read REJECTS with
 * UnreadableSaveError when there is no local copy to play instead.
 */
export async function pullCloudSaveIfNewer(cloudWorldId: string, localScope: string, local: LocalCopy, storage: Storage = localStorage): Promise<PullDecision> {
  const result = await fetchCloudSave(cloudWorldId);
  if (result.kind === "none") return { kind: "keep-local" };
  if (result.kind === "unreadable") {
    if (local !== "none") return { kind: "keep-local" };
    throw new UnreadableSaveError(result.reason);
  }
  const cursor = readRevision(localScope, storage);
  const revision = result.saveRevision;
  const seedCursor = () => {
    if (revision !== null) writeRevision(localScope, revision, storage);
  };
  const adopt: PullDecision = { kind: "adopt", save: result.save, commitCursor: seedCursor };
  if (local === "none") return adopt;
  const ours = readSent(localScope, storage).find(({ id }) => id === result.id);
  if (ours && revision !== null) {
    landed(localScope, ours, revision, storage);
    // If it was the new world's, that ends a reset, and what is missing here is
    // that world's save.
    return local === "saved" || resetStands(localScope, storage) ? { kind: "keep-local" } : adopt;
  }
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
  return adopt;
}
