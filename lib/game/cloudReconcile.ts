import type { LocalSave } from "@/lib/game/cloudCopy";
import { cloudSaves, type CloudSaves } from "@/lib/game/cloudSaves";
import { type UnreadableReason, UnreadableSaveError } from "@/lib/game/save";
import { worldSaves, type WorldSaveStore } from "@/lib/game/saveStore";

/** Why a world can't be opened, and which copy of its save was the problem. */
export type BlockedOpen = { reason: UnreadableReason; copy: "local" | "cloud" };

type Deps = {
  store?: Pick<WorldSaveStore, "read" | "write" | "backup">;
  cloud?: Pick<CloudSaves, "pull" | "continueFrom" | "resetStands">;
};

/**
 * Settles which save a cloud-linked world opens with, before it opens.
 * `localKey` is this device's copy (the IndexedDB key), `cloudId` the account's.
 * Adopting the cloud's or keeping ours is automatic; when nothing says which
 * one is wanted, `askTakeCloud` puts it to the player. Either answer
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
  { store = worldSaves, cloud = cloudSaves }: Deps = {}
): Promise<BlockedOpen | undefined> {
  let copy: BlockedOpen["copy"] = "local"; // the one being read
  let local: LocalSave = null;
  try {
    local = (await store.read(localKey)) ?? (cloud.resetStands(localKey) ? "reset" : null);
    copy = "cloud";
    const decision = await cloud.pull(cloudId, localKey, local);
    if (decision.kind === "keep-local") {
      if (local !== null) cloud.continueFrom(localKey, local);
    } else if (decision.kind === "adopt") {
      local = decision.save; // even if the write fails, it stays readable from the store's memory
      await store.write(localKey, decision.save);
      decision.commitCursor();
    } else {
      const takeCloud = await askTakeCloud();
      if (takeCloud) await store.write(localKey, decision.cloudSave);
      decision.commitCursor(takeCloud); // the choice settled which content this device holds
    }
    return undefined;
  } catch (error) {
    if (local !== null) return undefined; // play the local copy; the next open reconciles
    return { reason: error instanceof UnreadableSaveError ? error.reason : "unavailable", copy };
  }
}

/**
 * Whether a page reload can go on from what is on this device without asking the
 * account. Not if there is nothing here (a download that never landed), nothing
 * readable, or an older save than this device's newest: the disk refused that one,
 * so the account may have the only copy, and what is played on from here must not
 * replace it. Then the world is opened like from the menu, through the reconcile.
 */
export async function canResume(
  localKey: string,
  { store = worldSaves, cloud = cloudSaves }: { store?: Pick<WorldSaveStore, "read">; cloud?: Pick<CloudSaves, "hasNewest"> } = {}
): Promise<boolean> {
  const local = await store.read(localKey).catch(() => null);
  return local !== null && cloud.hasNewest(localKey, local);
}

/**
 * Swaps a damaged local copy for the account's. The damaged bytes are kept
 * under a backup key first — they may still be recoverable by hand.
 */
export async function replaceWithCloudCopy(localKey: string, cloudId: string, { store = worldSaves, cloud = cloudSaves }: Deps = {}): Promise<void> {
  const decision = await cloud.pull(cloudId, localKey, null);
  if (decision.kind !== "adopt") throw new Error("no cloud copy to load");
  await store.backup(localKey);
  await store.write(localKey, decision.save);
  decision.commitCursor();
}
