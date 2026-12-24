import { describe, expect, test } from "bun:test";
import { BlockId, VoxelWorld } from "@/lib/world";
import { createBlockChangeTracker } from "./blockChanges";

describe("edit journal", () => {
  test("drainEdits returns [idx, block] pairs and clears the window", () => {
    const world = new VoxelWorld(8, 8, 8);
    const tracker = createBlockChangeTracker(world);
    tracker.set(1, 2, 3, BlockId.Dirt);
    const idx = world.index(1, 2, 3);
    expect(tracker.drainEdits()).toEqual([[idx, BlockId.Dirt]]);
    expect(tracker.drainEdits()).toEqual([]);
    expect(world.get(1, 2, 3)).toBe(BlockId.Dirt);
  });

  test("drainEditsDetailed carries the pre-window value, coalescing same-cell rewrites", () => {
    const world = new VoxelWorld(8, 8, 8);
    const tracker = createBlockChangeTracker(world);
    world.set(1, 2, 3, BlockId.Stone);
    tracker.set(1, 2, 3, BlockId.Dirt);
    tracker.set(1, 2, 3, BlockId.Sand); // same window: last block wins, FIRST prev survives
    const idx = world.index(1, 2, 3);
    expect(tracker.drainEditsDetailed()).toEqual([{ idx, block: BlockId.Sand, prev: BlockId.Stone }]);
    // A fresh window starts from the world's current value.
    tracker.set(1, 2, 3, BlockId.Air);
    expect(tracker.drainEditsDetailed()).toEqual([{ idx, block: BlockId.Air, prev: BlockId.Sand }]);
  });

  test("the two drains share one window", () => {
    const world = new VoxelWorld(8, 8, 8);
    const tracker = createBlockChangeTracker(world);
    tracker.set(0, 1, 0, BlockId.Dirt);
    expect(tracker.drainEditsDetailed()).toHaveLength(1);
    expect(tracker.drainEdits()).toEqual([]);
  });
});

describe("saved changes keep their worldgen baseline", () => {
  /** A generated stone floor with `saved` replayed onto it, as at boot. */
  function reload(saved: Array<[number, number]>) {
    const world = new VoxelWorld(8, 8, 8);
    world.set(1, 2, 3, BlockId.Stone);
    const tracker = createBlockChangeTracker(world);
    tracker.applySavedChanges(saved);
    return { world, tracker };
  }
  const idx = new VoxelWorld(8, 8, 8).index(1, 2, 3);

  // Compared against the loaded value instead, re-placing the same block read as
  // "back to normal" and left the save — so the next load put the stone back.
  test("breaking a saved block and placing it again still saves it", () => {
    const { tracker } = reload([[idx, BlockId.Planks]]);
    tracker.set(1, 2, 3, BlockId.Air);
    tracker.set(1, 2, 3, BlockId.Planks);
    expect(tracker.changes()).toEqual([[idx, BlockId.Planks]]);
  });

  test("restoring the generated block after a reload drops the delta", () => {
    const { tracker } = reload([[idx, BlockId.Planks]]);
    tracker.set(1, 2, 3, BlockId.Stone);
    expect(tracker.changes()).toEqual([]);
  });
});
