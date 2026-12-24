import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import { CHUNK_BUILD_BUDGET_MS, RENDER_RADIUS } from "@/lib/game/config";
import { createBlockChangeTracker } from "@/lib/game/engine/blockChanges";
import { BlockId, CHUNK_SIZE, computeFullLight, VoxelWorld } from "@/lib/world";
import { createChunkMeshes } from "./chunkMeshes";

const SIZE = 512;

/** A thin stone slab of a world: cheap to mesh, full-size footprint. */
function flatWorld(): VoxelWorld {
  const world = new VoxelWorld(SIZE, 4, SIZE, 1);
  world.blocks.fill(BlockId.Stone, 0, SIZE * SIZE);
  world.light = computeFullLight(world);
  return world;
}

function setup() {
  const scene = new THREE.Scene();
  const materials = { opaque: new THREE.MeshBasicMaterial(), glass: new THREE.MeshBasicMaterial() };
  // Each clock read costs a chunk's worth of time: two builds use up the budget.
  let clock = 0;
  const meshes = createChunkMeshes(scene, materials, () => (clock += CHUNK_BUILD_BUDGET_MS / 2));
  const layer = (material: THREE.Material) => scene.children.filter((child) => (child as THREE.Mesh).material === material) as THREE.Mesh[];
  /** The mesh covering column (x, z), found by its bounds. */
  const at = (x: number, z: number, material: THREE.Material = materials.opaque) =>
    layer(material).find(({ geometry }) => {
      geometry.computeBoundingBox();
      const { min, max } = geometry.boundingBox!;
      return x >= min.x && x < max.x && z >= min.z && z < max.z;
    });
  return { scene, materials, meshes, layer, at };
}

const settle = (meshes: ReturnType<typeof createChunkMeshes>, world: VoxelWorld, x: number, z: number) => {
  for (let i = 0; i < 200; i += 1) meshes.sync(world, x, z);
};

describe("chunk meshes", () => {
  test("the first sync builds the whole view at once, at least RENDER_RADIUS in every direction", () => {
    const { meshes, at } = setup();
    meshes.sync(flatWorld(), 256, 256);
    for (const [dx, dz] of [
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [-1, -1]
    ]) {
      expect(at(256.5 + dx * (RENDER_RADIUS - 1), 256.5 + dz * (RENDER_RADIUS - 1))).toBeDefined();
    }
    expect(at(256 + RENDER_RADIUS + CHUNK_SIZE + 1, 256)).toBeUndefined();
  });

  test("an edit rebuilds the chunks it touches and no others", () => {
    const { meshes, layer, materials } = setup();
    const world = flatWorld();
    settle(meshes, world, 256, 256);
    const before = new Map(layer(materials.opaque).map((mesh) => [mesh, mesh.geometry]));
    createBlockChangeTracker(world).set(256, 0, 256, BlockId.Air); // a corner: four chunks
    meshes.sync(world, 256, 256); // and all four in the same frame, budget or not
    const rebuilt = layer(materials.opaque).filter((mesh) => mesh.geometry !== before.get(mesh));
    expect(rebuilt).toHaveLength(4);
    expect(layer(materials.opaque)).toHaveLength(before.size);
  });

  test("walking streams new chunks in over several frames and lets go of the ones behind", () => {
    const { meshes, layer, materials, at } = setup();
    const world = flatWorld();
    settle(meshes, world, 256, 256);
    const full = layer(materials.opaque).length;
    const target = 256 + CHUNK_SIZE * 3;
    meshes.sync(world, target, 256);
    expect(at(target + RENDER_RADIUS - 1, 256)).toBeUndefined(); // still on its way
    settle(meshes, world, target, 256);
    expect(at(target + RENDER_RADIUS - 1, 256)).toBeDefined();
    expect(at(256 - RENDER_RADIUS, 256)).toBeUndefined();
    expect(layer(materials.opaque).length).toBeLessThanOrEqual(full + 2 * (Math.ceil((RENDER_RADIUS * 2) / CHUNK_SIZE) + 2));
  });

  test("pacing across a border doesn't rebuild anything", () => {
    const { meshes, layer, materials } = setup();
    const world = flatWorld();
    settle(meshes, world, 250, 256);
    settle(meshes, world, 262, 256);
    const settled = layer(materials.opaque)
      .map((mesh) => mesh.geometry.uuid)
      .sort();
    for (const x of [250, 262, 250, 262]) settle(meshes, world, x, 256);
    expect(
      layer(materials.opaque)
        .map((mesh) => mesh.geometry.uuid)
        .sort()
    ).toEqual(settled);
  });

  test("a far teleport and a new world both arrive complete in one frame", () => {
    const { meshes, at, scene } = setup();
    meshes.sync(flatWorld(), 100, 100);
    const world = flatWorld();
    meshes.sync(world, 100, 100);
    expect(at(100, 100)).toBeDefined();
    meshes.sync(world, 400, 400);
    expect(at(400 + RENDER_RADIUS - 1, 400)).toBeDefined();
    expect(at(100, 100)).toBeUndefined();
    meshes.dispose();
    expect(scene.children).toHaveLength(0);
  });

  test("glass gets its own mesh, gone again with the last pane", () => {
    const { meshes, materials, at } = setup();
    const world = flatWorld();
    const tracker = createBlockChangeTracker(world);
    settle(meshes, world, 256, 256);
    tracker.set(264, 1, 264, BlockId.Glass);
    meshes.sync(world, 256, 256);
    expect(at(264.5, 264.5, materials.glass)).toBeDefined();
    tracker.set(264, 1, 264, BlockId.Air);
    meshes.sync(world, 256, 256);
    expect(at(264.5, 264.5, materials.glass)).toBeUndefined();
  });
});
