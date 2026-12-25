import { applyEdit, BlockId, computeFullLight, VoxelWorld } from "@/lib/world";

/** Past this many changed cells, one full light bake (~0.3 s) beats patching them one at a time. */
const REBAKE_THRESHOLD = 2000;

/**
 * Tracks player edits to the generated world as deltas against the worldgen
 * baseline — the heart of the save format. A block restored to its original
 * value drops out of the delta set, keeping saves minimal.
 *
 * The tracker also journals every write since the last drain: a multiplayer
 * server broadcasts exactly that journal each tick, because gameplay events
 * alone can't reconstruct multi-cell edits (an explosion crater, a kelp
 * stalk refilling with water, a door's two cells).
 */
export type DetailedEdit = { idx: number; block: number; prev: number };

export type BlockChangeTracker = {
  /** Tracked write: updates the world and the delta set. */
  set(x: number, y: number, z: number, block: BlockId): void;
  /**
   * Makes the world the generated one plus exactly these deltas: at boot onto a
   * freshly generated world, BEFORE its light bake — or, for a multiplayer
   * replica, onto a live and already lit one, which is then relit to match.
   * There the deltas REPLACE the ones it holds: a block someone put back while
   * this player was away is told only by its absence. That relies on the server
   * sending a snapshot before any edit made after it (gzipWorldSync).
   */
  applySavedChanges(changes: Array<[number, number]>): void;
  /** Current deltas as [voxelIndex, blockId] pairs, ready to persist. */
  changes(): Array<[number, number]>;
  /** Every write since the last drain (a server's per-tick block broadcast). */
  drainEdits(): Array<[number, number]>;
  /** Same drain window, with each cell's pre-window value — what a client's prediction ledger needs to revert. */
  drainEditsDetailed(): DetailedEdit[];
};

export function createBlockChangeTracker(world: VoxelWorld): BlockChangeTracker {
  const changedBlocks = new Map<number, number>();
  const baselineByIndex = new Map<number, number>();
  // Last-write-wins within a tick window (prev = the pre-window value, kept
  // across same-cell rewrites); drained by the server each tick — or by a
  // replica capturing its own predicted edits.
  let editJournal = new Map<number, { block: number; prev: number }>();

  return {
    set(x, y, z, block) {
      if (!world.inBounds(x, y, z)) return;
      const idx = world.index(x, y, z);
      if (!baselineByIndex.has(idx)) baselineByIndex.set(idx, world.get(x, y, z));
      const prev = editJournal.get(idx)?.prev ?? world.get(x, y, z);
      if (world.get(x, y, z) !== block) world.chunks.touch(x, z);
      world.set(x, y, z, block);
      // Patch lighting locally now the block changed. This is the single
      // chokepoint for every gameplay edit (mining, doors, farming, crop
      // growth), so each one relights without the renderer doing anything; the
      // load path (applySavedChanges) relights in its own way.
      // A headless engine carries no light cache (zero-length — nothing reads
      // light server-side), so there is nothing to patch.
      if (world.light.length !== 0) applyEdit(world, world.light, x, y, z);
      const baseline = baselineByIndex.get(idx) ?? BlockId.Air;
      if (block === baseline) changedBlocks.delete(idx);
      else changedBlocks.set(idx, block);
      editJournal.set(idx, { block, prev });
    },

    applySavedChanges(changes) {
      const layer = world.sizeX * world.sizeZ;
      const relight: Array<[number, number, number, BlockId]> = [];
      const replay = (idx: number, block: number, isChange: boolean) => {
        const y = Math.floor(idx / layer);
        const rem = idx - y * layer;
        const z = Math.floor(rem / world.sizeX);
        const x = rem - z * world.sizeX;
        if (!world.inBounds(x, y, z)) return;
        // The world still holds the generated block here; once overwritten it
        // can't be told apart from an edit. Without it, set() took the SAVED
        // block for the baseline, so breaking it and placing it back dropped the
        // delta — and the next load brought the terrain back in its place.
        const current = world.get(x, y, z);
        if (!baselineByIndex.has(idx)) baselineByIndex.set(idx, current);
        if (isChange) changedBlocks.set(idx, block);
        else changedBlocks.delete(idx);
        if (current === block) return; // a resync mostly repeats what the replica already has
        world.chunks.touch(x, z);
        if (world.light.length === 0) world.set(x, y, z, block as BlockId);
        else relight.push([x, y, z, block as BlockId]);
      };
      const incoming = new Map(changes);
      for (const idx of [...changedBlocks.keys()]) {
        if (!incoming.has(idx)) replay(idx, baselineByIndex.get(idx) ?? BlockId.Air, false);
      }
      for (const [idx, block] of incoming) replay(idx, block, true);
      // Patching light needs the world exactly one edit ahead of it, so these
      // cells are written here, each just before its own patch.
      const rebake = relight.length > REBAKE_THRESHOLD;
      for (const [x, y, z, block] of relight) {
        world.set(x, y, z, block);
        if (!rebake) applyEdit(world, world.light, x, y, z);
      }
      if (rebake) {
        world.light = computeFullLight(world);
        world.chunks.touchAll();
      }
    },

    changes() {
      return [...changedBlocks.entries()];
    },

    drainEdits() {
      if (editJournal.size === 0) return [];
      const drained = [...editJournal.entries()].map(([idx, e]): [number, number] => [idx, e.block]);
      editJournal = new Map();
      return drained;
    },

    drainEditsDetailed() {
      if (editJournal.size === 0) return [];
      const drained = [...editJournal.entries()].map(([idx, e]) => ({ idx, block: e.block, prev: e.prev }));
      editJournal = new Map();
      return drained;
    }
  };
}
