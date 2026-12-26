import { pullCloudSaveIfNewer, resetStands as resetStandsHere } from "@/lib/game/cloudSaves";
import { type UnreadableReason, UnreadableSaveError } from "@/lib/game/save";
import { worldSaves, type WorldSaveStore } from "@/lib/game/saveStore";

/** Why a world can't be opened, and which copy of its save was the problem. */
export type BlockedOpen = { reason: UnreadableReason; copy: "local" | "cloud" };

type Deps = {
  store?: Pick<WorldSaveStore, "read" | "write" | "backup">;
  pull?: typeof pullCloudSaveIfNewer;
  resetStands?: (localKey: string) => boolean;
};

/**
 * Settles which save a cloud-linked world opens with, before it opens.
 * `localKey` is this device's copy (the IndexedDB key), `cloudId` the account's.
 * Adopting the cloud's or keeping ours is automatic; when an upgraded device
 * can't tell which is newer, `askTakeCloud` puts it to the player. Either answer
 * seeds the sync cursor, and the cursor only moves after the durable local write.
 *
 * Resolves to what went wrong when this device's copy can't be read, or when
 * there is none and the cloud one can't be: opening would boot an empty world
 * over a save we just couldn't see. A failed local read ends it right here.
 * Carrying on would skip the cloud and leave the gate to read again — and if
 * that read came back empty, the empty world's first push would hold a valid
 * revision and replace the account's save.
 */
export async function reconcileCloudSave(
  localKey: string,
  cloudId: string,
  askTakeCloud: () => Promise<boolean>,
  { store = worldSaves, pull = pullCloudSaveIfNewer, resetStands = resetStandsHere }: Deps = {}
): Promise<BlockedOpen | undefined> {
  let copy: BlockedOpen["copy"] = "local"; // the one being read
  let hasLocalSave = false;
  try {
    // Whether a durable local save exists decides an ambiguous cursor: no cursor
    // + a local save is an upgraded device to protect, not a fresh download. A
    // world just reset counts as having one: the empty world is what they chose.
    hasLocalSave = (await store.read(localKey)) !== null || resetStands(localKey);
    copy = "cloud";
    // The sync cursor belongs to this local copy, not to the cloud world: the
    // account cache (`cloud:<id>`) and a downloaded local world can both link one
    // cloud world, and each must track its own last-synced revision.
    const decision = await pull(cloudId, localKey, hasLocalSave);
    hasLocalSave = true; // past here a failed disk write still leaves the adopted save readable from the store's memory
    if (decision.kind === "adopt") {
      await store.write(localKey, decision.save);
      decision.commitCursor();
    } else if (decision.kind === "conflict") {
      if (await askTakeCloud()) await store.write(localKey, decision.cloudSave);
      decision.commitCursor(); // the choice settled which content this device holds
    }
    return undefined;
  } catch (error) {
    if (hasLocalSave) return undefined; // play the local copy; the next open reconciles
    return { reason: error instanceof UnreadableSaveError ? error.reason : "unavailable", copy };
  }
}

/**
 * Swaps a damaged local copy for the account's. The damaged bytes are kept
 * under a backup key first — they may still be recoverable by hand.
 */
export async function replaceWithCloudCopy(localKey: string, cloudId: string, { store = worldSaves, pull = pullCloudSaveIfNewer }: Deps = {}): Promise<void> {
  const decision = await pull(cloudId, localKey, false);
  if (decision.kind !== "adopt") throw new Error("no cloud copy to load");
  await store.backup(localKey);
  await store.write(localKey, decision.save);
  decision.commitCursor();
}
