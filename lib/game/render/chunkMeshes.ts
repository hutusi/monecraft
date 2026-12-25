import * as THREE from "three";
import { buildGeometryLayersRegion, CHUNK_SIZE, type VoxelWorld } from "@/lib/world";
import { CHUNK_BUILD_BUDGET_MS, RENDER_RADIUS } from "@/lib/game/config";

/**
 * An edit in a chunk's corner changes the faces of up to four chunks. That many
 * edited chunks are always rebuilt in one go, whatever the budget says, so an
 * edit never shows half-applied as a one-frame hole along a chunk border.
 */
const EDIT_CHUNKS = 4;

type ChunkMesh = {
  chunkX: number;
  chunkZ: number;
  /** ChunkRevisions counter the meshes were built from. */
  revision: number;
  /** Null when the chunk has nothing in that layer. */
  opaque: THREE.Mesh | null;
  glass: THREE.Mesh | null;
};

export type ChunkMeshes = {
  /** Brings the meshes around (x, z) up to date with the world within the frame budget: edited chunks first, then new ones, nearest first. */
  sync(world: VoxelWorld, x: number, z: number): void;
  dispose(): void;
};

/**
 * The visible world as one pair of meshes (solid + glass) per 16×16 chunk, so an
 * edit rebuilds the chunk it touched instead of everything in sight, walking
 * adds a row at the edge, and Three.js skips the chunks behind the camera.
 */
export function createChunkMeshes(
  scene: THREE.Scene,
  materials: { opaque: THREE.Material; glass: THREE.Material },
  now: () => number = () => performance.now()
): ChunkMeshes {
  const chunks = new Map<number, ChunkMesh>();
  let current: VoxelWorld | null = null;

  const setLayer = (mesh: THREE.Mesh | null, geometry: THREE.BufferGeometry, material: THREE.Material): THREE.Mesh | null => {
    mesh?.geometry.dispose();
    if (geometry.getAttribute("position").count === 0) {
      geometry.dispose();
      if (mesh) scene.remove(mesh);
      return null;
    }
    if (mesh) {
      mesh.geometry = geometry;
      return mesh;
    }
    const added = new THREE.Mesh(geometry, material);
    added.matrixAutoUpdate = false; // vertices are in world coordinates; the mesh itself never moves
    scene.add(added);
    return added;
  };

  const build = (world: VoxelWorld, key: number, chunkX: number, chunkZ: number): void => {
    const chunk = chunks.get(key) ?? { chunkX, chunkZ, revision: 0, opaque: null, glass: null };
    chunk.revision = world.chunks.at(chunkX, chunkZ);
    const minX = chunkX * CHUNK_SIZE;
    const minZ = chunkZ * CHUNK_SIZE;
    const layers = buildGeometryLayersRegion(world, minX, minX + CHUNK_SIZE - 1, minZ, minZ + CHUNK_SIZE - 1);
    chunk.opaque = setLayer(chunk.opaque, layers.opaque, materials.opaque);
    chunk.glass = setLayer(chunk.glass, layers.glass, materials.glass);
    chunks.set(key, chunk);
  };

  const drop = (key: number, chunk: ChunkMesh): void => {
    for (const mesh of [chunk.opaque, chunk.glass]) {
      if (!mesh) continue;
      scene.remove(mesh);
      mesh.geometry.dispose();
    }
    chunks.delete(key);
  };

  const dropAll = (): void => {
    for (const [key, chunk] of chunks) drop(key, chunk);
  };

  return {
    sync(world, x, z) {
      if (world !== current) {
        dropAll();
        current = world;
      }
      const { countX, countZ } = world.chunks;
      const first = (at: number) => Math.max(0, Math.floor((at - RENDER_RADIUS) / CHUNK_SIZE));
      const last = (at: number, count: number) => Math.min(count - 1, Math.floor((at + RENDER_RADIUS) / CHUNK_SIZE));
      const [fromX, toX, fromZ, toZ] = [first(x), last(x, countX), first(z), last(z, countZ)];

      // One chunk of slack before letting go, so pacing over a border doesn't
      // keep throwing away and rebuilding the same row.
      for (const [key, chunk] of chunks) {
        if (chunk.chunkX < fromX - 1 || chunk.chunkX > toX + 1 || chunk.chunkZ < fromZ - 1 || chunk.chunkZ > toZ + 1) drop(key, chunk);
      }

      const stale: Array<{ key: number; chunkX: number; chunkZ: number; edited: boolean; distance: number }> = [];
      let inView = 0;
      for (let chunkZ = fromZ; chunkZ <= toZ; chunkZ += 1) {
        for (let chunkX = fromX; chunkX <= toX; chunkX += 1) {
          inView += 1;
          const key = chunkX + chunkZ * countX;
          const chunk = chunks.get(key);
          if (chunk?.revision === world.chunks.at(chunkX, chunkZ)) continue;
          const distance = Math.hypot((chunkX + 0.5) * CHUNK_SIZE - x, (chunkZ + 0.5) * CHUNK_SIZE - z);
          stale.push({ key, chunkX, chunkZ, edited: chunk !== undefined, distance });
        }
      }
      if (stale.length === 0) return;

      // Nothing here yet (first frame, a new world, a respawn far away): build
      // the whole view at once. One pause where a cut is expected beats watching
      // the ground assemble itself.
      const arriving = stale.length === inView && !stale.some(({ edited }) => edited);
      stale.sort((a, b) => Number(b.edited) - Number(a.edited) || a.distance - b.distance);
      const started = now();
      for (let i = 0; i < stale.length; i += 1) {
        const free = arriving || i === 0 || (stale[i].edited && i < EDIT_CHUNKS);
        if (!free && now() - started >= CHUNK_BUILD_BUDGET_MS) break;
        build(world, stale[i].key, stale[i].chunkX, stale[i].chunkZ);
      }
    },

    dispose: dropAll
  };
}
