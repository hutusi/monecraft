import { describe, expect, test } from "bun:test";
import { BlockId, computeFullLight, VoxelWorld } from "@/lib/world";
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

// A multiplayer replica bakes its light at boot, on pristine terrain; the
// server's diff arrives afterwards. Written without relighting, every torch in
// the world was dark to whoever joined, and every tunnel black at its mouth.
describe("replaying changes onto a live, lit world relights it", () => {
  function litWorld() {
    const world = new VoxelWorld(32, 24, 32, 1);
    for (let x = 0; x < 32; x += 1) for (let z = 0; z < 32; z += 1) for (let y = 0; y < 16; y += 1) world.set(x, y, z, BlockId.Stone);
    world.light = computeFullLight(world);
    return world;
  }

  test("a torch in a sealed tunnel, and a shaft open to the sky", () => {
    const world = litWorld();
    const changes: Array<[number, number]> = [[world.index(10, 5, 10), BlockId.Torch]];
    for (let x = 11; x < 16; x += 1) changes.push([world.index(x, 5, 10), BlockId.Air]);
    for (let y = 8; y < 16; y += 1) changes.push([world.index(20, y, 20), BlockId.Air]);
    createBlockChangeTracker(world).applySavedChanges(changes);
    expect(world.getBlockLight(11, 5, 10)).toBe(13);
    expect(world.getSky(20, 8, 20)).toBe(15);
    expect(world.light).toEqual(computeFullLight(world));
  });

  test("a diff big enough to rebake instead ends in the same light", () => {
    const world = litWorld();
    const changes: Array<[number, number]> = [];
    for (let x = 4; x < 28; x += 1) for (let z = 4; z < 28; z += 1) for (let y = 4; y < 9; y += 1) changes.push([world.index(x, y, z), BlockId.Air]);
    changes.push([world.index(16, 4, 16), BlockId.Torch]);
    createBlockChangeTracker(world).applySavedChanges(changes);
    expect(world.getBlockLight(16, 5, 16)).toBe(13);
    expect(world.light).toEqual(computeFullLight(world));
  });

  test("an unlit world (at boot, or headless) is left for the bake", () => {
    const world = new VoxelWorld(8, 8, 8, 1);
    createBlockChangeTracker(world).applySavedChanges([[world.index(1, 1, 1), BlockId.Torch]]);
    expect(world.get(1, 1, 1)).toBe(BlockId.Torch);
    expect(world.light).toHaveLength(0);
  });
});

// A reconnecting replica keeps its world, and the diff it receives is the whole
// truth: what others put back meanwhile is only told by its absence.
describe("replaying changes replaces the ones already there", () => {
  function litFloor() {
    const world = new VoxelWorld(32, 24, 32, 1);
    for (let x = 0; x < 32; x += 1) for (let z = 0; z < 32; z += 1) for (let y = 0; y < 8; y += 1) world.set(x, y, z, BlockId.Stone);
    world.light = computeFullLight(world);
    return world;
  }

  test("a change missing from the new set goes back to the generated block, light included", () => {
    const world = litFloor();
    const pristine = { blocks: world.blocks.slice(), light: world.light.slice() };
    const tracker = createBlockChangeTracker(world);
    const torch = world.index(10, 8, 10);
    const hole = world.index(20, 7, 20);
    tracker.applySavedChanges([
      [torch, BlockId.Torch],
      [hole, BlockId.Air]
    ]);
    tracker.set(5, 8, 5, BlockId.Planks); // changed live, not by a replay
    expect(world.light).not.toEqual(pristine.light);

    const drawn = world.chunks.at(1, 1); // the hole's chunk
    tracker.applySavedChanges([]);
    expect(world.blocks).toEqual(pristine.blocks);
    expect(world.light).toEqual(pristine.light);
    expect(tracker.changes()).toEqual([]);
    expect(world.chunks.at(1, 1)).toBeGreaterThan(drawn); // and the renderer hears about it
  });

  test("changes in both sets are kept, whichever block they now hold", () => {
    const world = litFloor();
    const tracker = createBlockChangeTracker(world);
    const [kept, swapped] = [world.index(1, 8, 1), world.index(2, 8, 1)];
    tracker.applySavedChanges([
      [kept, BlockId.Planks],
      [swapped, BlockId.Planks]
    ]);
    tracker.applySavedChanges([
      [kept, BlockId.Planks],
      [swapped, BlockId.Torch]
    ]);
    expect(new Map(tracker.changes())).toEqual(
      new Map([
        [kept, BlockId.Planks],
        [swapped, BlockId.Torch]
      ])
    );
    expect(world.light).toEqual(computeFullLight(world));
  });
});
