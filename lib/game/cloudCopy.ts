import { genId } from "@/lib/game/manifest";
import type { SaveData, SaveOrigin } from "@/lib/game/types";

/**
 * What this device remembers about one local copy of a cloud world: the revision
 * of the account's save it last synced with, and the order its own saves were
 * made in. All of it in localStorage, under keys of its own per copy.
 *
 * Everything here is keyed by the **local save instance** (its IndexedDB key), not
 * the cloud world id: one device can hold two local copies of one cloud world — the
 * account-mode cache (`cloud:<id>`) and a downloaded local world (`<uid>`, linked
 * by cloudId) — and each has its own sync state. Keying the cursor by cloud id
 * made them share one, so a stale copy could push past the other's base and
 * silently overwrite cloud progress.
 */

/**
 * The sync cursor, `minecraft_cloud_rev_<localKey>`: one key per copy, NOT one
 * shared JSON blob. A shared blob is a read-modify-write: two tabs saving different
 * worlds both read the map and write back, and the second clobbers the first's
 * entry — the lost world then pushes with an empty base, 409s, and latches sync off.
 */
const REV_KEY_PREFIX = "minecraft_cloud_rev_";

/**
 * The pre-revision cursor: a shared JSON map of ISO timestamps (the world row's
 * `updatedAt` each device last saw). Still on upgraded devices; read ONLY to
 * bridge the one-time transition to revision cursors — never written.
 */
const LEGACY_STAMPS_KEY = "minecraft_cloud_stamps_v1";

/** The revision this local copy last synced, or undefined if it never did under this scheme. */
export function readRevision(localKey: string, storage: Storage): number | undefined {
  const raw = storage.getItem(REV_KEY_PREFIX + localKey);
  if (raw === null) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) ? value : undefined;
}

export function writeRevision(localKey: string, revision: number, storage: Storage): void {
  storage.setItem(REV_KEY_PREFIX + localKey, String(revision));
}

/** This world's legacy timestamp cursor (the `updatedAt` last synced under the old scheme), or undefined. */
export function readLegacyStamp(cloudWorldId: string, storage: Storage): string | undefined {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(LEGACY_STAMPS_KEY) ?? "{}");
    const stamp = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[cloudWorldId] : undefined;
    return typeof stamp === "string" ? stamp : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A copy's saves are numbered in the order they were made, by the clock, so that a
 * number isn't given twice even if it can't be noted here. Each save carries its
 * number and the copy's id (`SaveData.origin`), on this device's disk and in the
 * account alike. So it never takes a guess whether the account has our own upload
 * or another device's, or which of the two saves is newer: not when an upload's
 * answer is late or never comes, and not when the disk refused what the account
 * took. Whoever takes a number makes every save before it out of date.
 *
 * Numbers alone would mislead where the player went on from an older save than the
 * newest: that one never reached this disk, and the account couldn't be asked or
 * didn't have it yet. What follows has higher numbers without containing it. So it
 * gets a new `branch`, and only saves of one branch are compared by number.
 */
type LocalCopy = {
  id: string;
  /** The current branch, named by the last number before it. */
  branch: number;
  /** The save on this device it grew from: its number, or 0 for one from before there were any. None if it grew from the account's. */
  from: number;
  /** The newest number given out, if there was room to note it. */
  last: number;
  /**
   * The cursor holds for this save and those after it: they contain what the
   * account has at that revision, because it is this save, or was taken over as it.
   */
  synced: number;
  /**
   * The number of the last reset. That deletes the local save and leaves the
   * account's until the new world's first upload replaces it; in between, the world
   * looks like one whose save went missing, which is fetched back. So until the
   * account has a save with a higher number, the reset stands.
   */
  reset: number;
};

const COPY_KEY_PREFIX = "minecraft_cloud_copy_";
const NONE = -1;

/**
 * Copies that storage has no room for, as they would read there. A tab that forgot
 * them would call itself another device with every save, or number two alike. The
 * next tab has only what was stored, and what the saves themselves say.
 */
const unstored = new WeakMap<Storage, Map<string, LocalCopy>>();

function readCopy(localKey: string, storage: Storage): LocalCopy {
  const kept = unstored.get(storage)?.get(localKey);
  if (kept) return kept;
  let stored: Partial<Record<keyof LocalCopy, unknown>> = {};
  try {
    stored = (JSON.parse(storage.getItem(COPY_KEY_PREFIX + localKey) ?? "{}") as typeof stored | null) ?? {};
  } catch {
    // Damaged: a new copy, as if this device had never synced.
  }
  const number = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : 0);
  return {
    id: typeof stored.id === "string" ? stored.id : "",
    branch: number(stored.branch),
    from: number(stored.from),
    last: number(stored.last),
    synced: number(stored.synced),
    reset: number(stored.reset)
  };
}

function updateCopy(localKey: string, change: (copy: LocalCopy) => Partial<LocalCopy>, storage: Storage): LocalCopy {
  const before = readCopy(localKey, storage);
  const copy = { ...before, id: before.id || genId(), ...change(before) };
  try {
    storage.setItem(COPY_KEY_PREFIX + localKey, JSON.stringify(copy));
    unstored.get(storage)?.delete(localKey);
  } catch {
    // Storage full or blocked: saves go on, and this tab remembers.
    if (!unstored.has(storage)) unstored.set(storage, new Map());
    unstored.get(storage)!.set(localKey, copy);
  }
  return copy;
}

/** Later than any before it, also where the clock was set back or `last` couldn't be noted. */
const nextAfter = (last: number) => Math.max(last + 1, Date.now());

/** Marks a save as this copy's newest. */
export function stampSave(localKey: string, save: SaveData, storage: Storage): SaveData {
  return stamped(
    save,
    updateCopy(localKey, ({ last }) => ({ last: nextAfter(last) }), storage)
  );
}

function stamped(save: SaveData, { id, branch, last }: LocalCopy): SaveData {
  return { ...save, origin: { copy: id, branch, number: last } };
}

/**
 * Marks the account's save, about to be taken over, as this copy's newest. It
 * starts a branch: an upload from a tab closed since may still reach the account
 * and be put on top of the very save we go on from.
 */
export function stampTakenOver(localKey: string, save: SaveData, storage: Storage): SaveData {
  return stamped(
    save,
    updateCopy(localKey, ({ last }) => ({ branch: last, from: NONE, last: nextAfter(last) }), storage)
  );
}

/** Whether this copy has moved on since that save: a newer one, a reset, or the account's taken over. */
export function isOutdated(localKey: string, origin: SaveOrigin | undefined, storage: Storage): boolean {
  const { id, last } = readCopy(localKey, storage);
  return origin?.copy === id && origin.number < last;
}

/**
 * Notes a reset. Returns how to take it back, for when the save turns out to be
 * there still: then it is the newest again too, unless something came after.
 */
export function markReset(localKey: string, storage: Storage): () => void {
  const before = readCopy(localKey, storage);
  const at = nextAfter(before.last);
  updateCopy(localKey, () => ({ last: at, reset: at }), storage);
  return () => void updateCopy(localKey, ({ last }) => ({ last: last === at ? before.last : last, reset: before.reset }), storage);
}

/** Whether this copy was reset and the account has nothing of the new world yet. */
export function resetStands(localKey: string, storage: Storage): boolean {
  const { reset, synced } = readCopy(localKey, storage);
  return reset > synced;
}

/** The account has this save at `revision`, or (null) at one we have moved past. */
export function recordSynced(localKey: string, origin: SaveOrigin | undefined, revision: number | null, storage: Storage): void {
  if (revision !== null) writeRevision(localKey, revision, storage);
  if (origin && origin.copy === readCopy(localKey, storage).id) {
    updateCopy(localKey, ({ synced }) => ({ synced: Math.max(synced, origin.number) }), storage);
  }
}

/** Whether it is stored that this stamp is the newest. If not, only the cursor can tell the next tab what this device holds. */
export function isStored(localKey: string, origin: SaveOrigin | undefined, storage: Storage): boolean {
  const { id, last } = readCopy(localKey, storage);
  return origin?.copy === id && origin.number === last && !unstored.get(storage)?.has(localKey);
}

/** What is on this device: a save, nothing because the player just reset the world, or nothing at all. */
export type LocalSave = SaveData | "reset" | null;

/** The number `local` was given. 0 for a save without our stamp: from before there were any, or by an older version of the game. */
function numberOf(local: SaveData, { id }: LocalCopy): number {
  return local.origin?.copy === id ? local.origin.number : 0;
}

/** Where in the current branch's order `local` comes: what it grew from comes right before it, as nothing of it has reached the disk. */
function placeOf(local: Exclude<LocalSave, null>, copy: LocalCopy): number {
  if (local === "reset") return copy.reset;
  const number = numberOf(local, copy);
  return number <= copy.branch && number === copy.from ? copy.branch : number;
}

/**
 * How the account's save relates to what is here.
 * - "contained": what is here has everything in it.
 * - "ahead": it has everything that is here, or is another device's newer save.
 * - "parted": neither contains the other, or nothing can tell.
 * - "unknown": not one of ours, and this copy has no cursor to compare it with.
 */
export function relationTo(
  localKey: string,
  local: Exclude<LocalSave, null>,
  there: { origin: SaveOrigin | undefined; revision: number | null },
  storage: Storage
): "contained" | "ahead" | "parted" | "unknown" {
  const copy = readCopy(localKey, storage);
  const { origin, revision } = there;
  if (local !== "reset" && origin && local.origin?.copy === origin.copy && local.origin.branch === origin.branch) {
    return origin.number > local.origin.number ? "ahead" : "contained";
  }
  const here = placeOf(local, copy);
  // Without a stamp it may also be the newest of all, by an older version of the game.
  const ahead = local !== "reset" && numberOf(local, copy) === 0 ? "parted" : "ahead";
  const cursor = readRevision(localKey, storage);
  const seen = revision !== null && cursor !== undefined && revision <= cursor;
  if (origin?.copy === copy.id) {
    if (local === "reset" || origin.branch === copy.branch) return origin.number > here ? ahead : "contained";
    return seen && here >= copy.synced ? "contained" : "parted";
  }
  if (cursor === undefined) return "unknown";
  if (!seen) return "ahead";
  return here >= copy.synced ? "contained" : ahead; // if not, we took it over and the disk refused it
}

/** From here on, saves are of a new branch, which grows from what is on this device. */
function branchFrom(localKey: string, local: Exclude<LocalSave, null>, storage: Storage): void {
  updateCopy(localKey, (copy) => ({ branch: copy.last, from: local === "reset" ? NONE : numberOf(local, copy) }), storage);
}

/** The player keeps what is here over a save in the account that it doesn't contain. */
export function keepOver(localKey: string, local: Exclude<LocalSave, null>, revision: number | null, storage: Storage): void {
  branchFrom(localKey, local, storage);
  if (revision !== null) writeRevision(localKey, revision, storage);
}

/** Whether `local` is this copy's newest save. If not, the disk refused one that the account may have. */
export function hasNewest(localKey: string, local: Exclude<LocalSave, null>, storage: Storage): boolean {
  const copy = readCopy(localKey, storage);
  return placeOf(local, copy) >= copy.last;
}

/**
 * The game is about to go on from `local`. Starts a branch if that isn't this
 * copy's newest save, because the account may have one that `local` doesn't contain.
 */
export function continueFrom(localKey: string, local: Exclude<LocalSave, null>, storage: Storage): void {
  if (hasNewest(localKey, local, storage)) return;
  const copy = readCopy(localKey, storage);
  // What the cursor stands for isn't in it: an upload from here must not pass for a successor.
  if (copy.synced > placeOf(local, copy)) storage.removeItem(REV_KEY_PREFIX + localKey);
  branchFrom(localKey, local, storage);
}
