import * as THREE from "three";
import { BiomeId, BlockId, isSlabBlock, VoxelWorld } from "@/lib/world";
import type { DimensionId } from "@/lib/game/types";

export type SurfaceYAtFn = (x: number, z: number) => number;

export function createSurfaceYAt(world: VoxelWorld): SurfaceYAtFn {
  return (x: number, z: number) => {
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    if (ix < 0 || iz < 0 || ix >= world.sizeX || iz >= world.sizeZ) return 1;
    const top = world.highestSolidY(ix, iz);
    // A slab-topped column's walkable surface is half a block down — without
    // this, mobs ground-clamped by surfaceYAt hover above player-laid slabs.
    // (Stairs use the full-cell top; feet sink slightly into the low half.)
    if (isSlabBlock(world.get(ix, top, iz))) return top + 0.5;
    return top + 1;
  };
}

/**
 * The nether's surfaceYAt: the world is ROOFED (a bedrock ceiling cap), so
 * `highestSolidY` would put every consumer — unstuck, respawn, the spawn
 * directors — on top of the roof. Instead, walk each column down from beneath
 * the cap: skip any mass hanging from the ceiling, descend the open air, and
 * the first air-over-solid pocket is the cavern floor. A lava floor is not a
 * floor (return 1, which every consumer's `y > 2` guard rejects).
 */
export function createNetherFloorYAt(world: VoxelWorld): SurfaceYAtFn {
  return (x: number, z: number) => {
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    if (ix < 0 || iz < 0 || ix >= world.sizeX || iz >= world.sizeZ) return 1;
    let y = world.sizeY - 2;
    while (y > 1 && world.isSolid(ix, y, iz)) y -= 1; // through the ceiling mass
    while (y > 1 && !world.isSolid(ix, y - 1, iz)) y -= 1; // down the open air
    if (y <= 1) return 1; // solid to the floor — no pocket
    const floor = world.get(ix, y - 1, iz);
    if (floor === BlockId.Lava) return 1;
    if (isSlabBlock(floor)) return y - 0.5;
    return y;
  };
}

/**
 * Deterministic spiral search for a safe nether spawn: a floor pocket with
 * body + head clearance, nearest the search center. Only reachable without a
 * portal arrival anchor (tests, or a corrupt save) — a real travel boot places
 * the player at the arrival portal instead.
 */
export function findNetherSpawn(world: VoxelWorld, floorYAt: SurfaceYAtFn, centerX: number, centerZ: number): { x: number; y: number; z: number } {
  const maxRadius = Math.min(300, Math.floor(Math.min(world.sizeX, world.sizeZ) * 0.4));
  for (let radius = 0; radius <= maxRadius; radius += 2) {
    for (let i = 0; i < 32; i += 1) {
      const angle = (Math.PI * 2 * i) / 32;
      const x = Math.max(5, Math.min(world.sizeX - 6, Math.floor(centerX + Math.cos(angle) * radius)));
      const z = Math.max(5, Math.min(world.sizeZ - 6, Math.floor(centerZ + Math.sin(angle) * radius)));
      const y = floorYAt(x, z);
      if (y <= 2 || y !== Math.floor(y)) continue; // no pocket / a slab-top — keep it simple
      if (world.get(x, y, z) === BlockId.Air && world.get(x, y + 1, z) === BlockId.Air) return { x, y, z };
    }
  }
  return { x: centerX, y: Math.max(2, floorYAt(centerX, centerZ)), z: centerZ };
}

/**
 * Deterministic spiral search for a safe spawn column: solid dry floor, two
 * air blocks for the body, gently sloped neighbors, preferring Plains. Falls
 * back to any biome, then to the search center.
 */
export function findSpawnOnLand(world: VoxelWorld, centerX: number, centerZ: number, seekPlains = true): { x: number; y: number; z: number } {
  const isGoodSpawn = (x: number, y: number, z: number): boolean => {
    const top = world.get(x, y - 1, z);
    const atBody = world.get(x, y, z);
    const atHead = world.get(x, y + 1, z);
    if (!world.isSolid(x, y - 1, z)) return false;
    if (atBody === BlockId.Water || atHead === BlockId.Water || top === BlockId.Water) return false;
    if (atBody !== BlockId.Air || atHead !== BlockId.Air) return false;
    if (seekPlains && world.getBiome(x, z) !== BiomeId.Plains) return false;

    const h0 = world.highestSolidY(x + 1, z);
    const h1 = world.highestSolidY(x - 1, z);
    const h2 = world.highestSolidY(x, z + 1);
    const h3 = world.highestSolidY(x, z - 1);
    const ny = y - 1;
    return Math.abs(h0 - ny) <= 2 && Math.abs(h1 - ny) <= 2 && Math.abs(h2 - ny) <= 2 && Math.abs(h3 - ny) <= 2;
  };

  const maxRadius = Math.min(300, Math.floor(Math.min(world.sizeX, world.sizeZ) * 0.4));
  for (let radius = 0; radius <= maxRadius; radius += 2) {
    for (let i = 0; i < 32; i += 1) {
      const angle = (Math.PI * 2 * i) / 32;
      const x = Math.max(5, Math.min(world.sizeX - 6, Math.floor(centerX + Math.cos(angle) * radius)));
      const z = Math.max(5, Math.min(world.sizeZ - 6, Math.floor(centerZ + Math.sin(angle) * radius)));
      const topY = world.highestSolidY(x, z);
      const y = topY + 1;
      if (isGoodSpawn(x, y, z)) return { x, y, z };
    }
  }

  if (seekPlains) return findSpawnOnLand(world, centerX, centerZ, false);

  const topY = world.highestSolidY(centerX, centerZ);
  return { x: centerX, y: topY + 1, z: centerZ };
}

/** True when the surface position is dry: not a flooded column (seabed/lake floor). */
function isDrySurface(world: VoxelWorld, x: number, y: number, z: number): boolean {
  return world.get(Math.floor(x), y, Math.floor(z)) !== BlockId.Water;
}

/**
 * A safe place to stand near (centerX, centerZ) in whichever dimension this is:
 * a first spawn, a join, an unstick. The nether needs its own search because
 * findSpawnOnLand reads highestSolidY, which in a roofed world is the bedrock
 * ceiling, and out-of-bounds cells read as air, so the roof PASSES its safety
 * checks.
 */
export function findWorldSpawn(
  world: VoxelWorld,
  dimension: DimensionId,
  surfaceYAt: SurfaceYAtFn,
  centerX: number,
  centerZ: number
): { x: number; y: number; z: number } {
  if (dimension === "nether") return findNetherSpawn(world, surfaceYAt, Math.floor(centerX), Math.floor(centerZ));
  return findSpawnOnLand(world, centerX, centerZ);
}

export function randomLandPoint(world: VoxelWorld, surfaceYAt: SurfaceYAtFn, rng: () => number = Math.random): THREE.Vector3 {
  for (let i = 0; i < 40; i += 1) {
    const x = 10 + rng() * (world.sizeX - 20);
    const z = 10 + rng() * (world.sizeZ - 20);
    const y = surfaceYAt(x, z);
    if (y > 2 && isDrySurface(world, x, y, z)) return new THREE.Vector3(x, y, z);
  }
  return new THREE.Vector3(world.sizeX / 2, 12, world.sizeZ / 2);
}

/**
 * A random swim point in open water near (centerX, centerZ): a column whose
 * floor holds at least `minDepth` water above it, at mid-depth so the fish
 * starts fully submerged. Returns null when no water is found (a dry world or
 * an inland center) — callers must fail closed rather than spawn on land.
 */
export function randomWaterPointNear(
  world: VoxelWorld,
  centerX: number,
  centerZ: number,
  radius: number,
  rng: () => number = Math.random,
  minDepth = 2,
  minRadius = 0
): THREE.Vector3 | null {
  for (let i = 0; i < 50; i += 1) {
    const x = Math.max(10, Math.min(world.sizeX - 10, centerX + (rng() * 2 - 1) * radius));
    const z = Math.max(10, Math.min(world.sizeZ - 10, centerZ + (rng() * 2 - 1) * radius));
    // A standoff for hostile spawns (mirrors randomLandPointNear's minRadius):
    // nothing should materialize point-blank under a swimming player.
    if (minRadius > 0 && Math.hypot(x - centerX, z - centerZ) < minRadius) continue;
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    const floor = world.highestSolidY(ix, iz);
    let depth = 0;
    while (world.get(ix, floor + 1 + depth, iz) === BlockId.Water) depth += 1;
    if (depth < minDepth) continue;
    const y = floor + 1 + Math.floor(depth / 2) + 0.5;
    return new THREE.Vector3(x, y, z);
  }
  return null;
}

export function randomLandPointNear(
  world: VoxelWorld,
  surfaceYAt: SurfaceYAtFn,
  centerX: number,
  centerZ: number,
  radius: number,
  rng: () => number = Math.random,
  minRadius = 0
): THREE.Vector3 {
  for (let i = 0; i < 50; i += 1) {
    const x = centerX + (rng() * 2 - 1) * radius;
    const z = centerZ + (rng() * 2 - 1) * radius;
    const clampedX = Math.max(10, Math.min(world.sizeX - 10, x));
    const clampedZ = Math.max(10, Math.min(world.sizeZ - 10, z));
    // Keep a minimum standoff so a mob can't spawn on top of the player.
    if (minRadius > 0 && Math.hypot(clampedX - centerX, clampedZ - centerZ) < minRadius) continue;
    const y = surfaceYAt(clampedX, clampedZ);
    if (y > 2 && isDrySurface(world, clampedX, y, clampedZ)) return new THREE.Vector3(clampedX, y, clampedZ);
  }
  return randomLandPoint(world, surfaceYAt, rng);
}
