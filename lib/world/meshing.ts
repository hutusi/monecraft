import * as THREE from "three";
import { ATLAS_COLUMNS, ATLAS_ROWS, tileIndexFor } from "./atlas";
import { BlockId } from "./blocks";
import { doorBounds, isDoorBlock } from "./doors";
import { isRailBlock, railAxis, railBounds } from "./rails";
import { isRedstoneOverlay, redstoneBounds } from "./redstone";
import { isPartialBlock, shapeBoxes, type ShapeBox } from "./slabs";
import { VoxelWorld } from "./voxelWorld";

export type GeometryLayers = {
  opaque: THREE.BufferGeometry;
  glass: THREE.BufferGeometry;
};

const FACE_DEFS: {
  dir: [number, number, number];
  corners: [number, number, number][];
}[] = [
  {
    dir: [1, 0, 0],
    corners: [
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
      [1, 0, 1]
    ]
  },
  {
    dir: [-1, 0, 0],
    corners: [
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
      [0, 0, 0]
    ]
  },
  {
    dir: [0, 1, 0],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0]
    ]
  },
  {
    dir: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1]
    ]
  },
  {
    dir: [0, 0, 1],
    corners: [
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
      [0, 0, 1]
    ]
  },
  {
    dir: [0, 0, -1],
    corners: [
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
      [1, 0, 0]
    ]
  }
];

/** Outward faces of a block, as the atlas names them. */
const FACE_NAMES = ["top", "bottom", "side"] as const;

/** UV corners (u0, v0, u1, v1) per block and face, filled on first use. */
const uvCache = new Map<number, readonly [number, number, number, number]>();

function tileUV(block: number, ny: number): readonly [number, number, number, number] {
  const face = ny > 0 ? 0 : ny < 0 ? 1 : 2;
  const key = block * 3 + face;
  let uv = uvCache.get(key);
  if (!uv) {
    const tile = tileIndexFor(block, FACE_NAMES[face]);
    const col = tile % ATLAS_COLUMNS;
    const row = Math.floor(tile / ATLAS_COLUMNS);
    const pad = 0.0008;
    uv = [col / ATLAS_COLUMNS + pad, row / ATLAS_ROWS + pad, (col + 1) / ATLAS_COLUMNS - pad, (row + 1) / ATLAS_ROWS - pad];
    uvCache.set(key, uv);
  }
  return uv;
}

/** Drawn as one or more inset boxes rather than a full cube (and so never hiding a neighbor's face). */
const isBoxShaped = (block: number): boolean => isDoorBlock(block) || isRedstoneOverlay(block) || isRailBlock(block) || isPartialBlock(block);
/** Full cubes you can see into: they show every face except the ones against their own kind. */
const isSeeThrough = (block: number): boolean => block === BlockId.Water || block === BlockId.Glass || block === BlockId.NetherPortal;

const BOX_SHAPED = Uint8Array.from({ length: 256 }, (_, block) => Number(isBoxShaped(block)));
const SEE_THROUGH = Uint8Array.from({ length: 256 }, (_, block) => Number(isSeeThrough(block)));
/** Blocks that completely cover the face of whatever stands next to them. */
const HIDES_FACE = Uint8Array.from({ length: 256 }, (_, block) => Number(block !== BlockId.Air && !isBoxShaped(block) && !isSeeThrough(block)));

/**
 * Four vertices per face, sharing two triangles through an index. Only position
 * and UV need floats: normals are axis-aligned, shade is 1 of a few grays, and
 * light has 16 levels (n/15 is exactly 17n/255), so those are bytes the GPU
 * expands back to 0..1 — 140 bytes a face against 312 for six all-float
 * vertices. Byte attributes are padded to four, the stride GPUs require.
 */
class QuadBuffer {
  private capacity = 2048;
  private quads = 0;
  private positions = new Float32Array(this.capacity * 12);
  private uvs = new Float32Array(this.capacity * 8);
  private normals = new Int8Array(this.capacity * 16);
  private colors = new Uint8Array(this.capacity * 16);
  private lights = new Uint8Array(this.capacity * 16);

  clear(): void {
    this.quads = 0;
  }

  /** Starts a face; its four corner() calls follow. Shade, light and normal are flat across it. */
  face(nx: number, ny: number, nz: number, shade: number, sky: number, blockLight: number): void {
    if (this.quads === this.capacity) this.grow();
    const gray = Math.round(shade * 255);
    for (let at = this.quads * 16; at < this.quads * 16 + 16; at += 4) {
      this.normals[at] = nx * 127;
      this.normals[at + 1] = ny * 127;
      this.normals[at + 2] = nz * 127;
      this.colors[at] = this.colors[at + 1] = this.colors[at + 2] = gray;
      this.colors[at + 3] = 255;
      this.lights[at] = sky * 17;
      this.lights[at + 1] = blockLight * 17;
    }
    this.quads += 1;
  }

  corner(i: number, x: number, y: number, z: number, u: number, v: number): void {
    const vertex = (this.quads - 1) * 4 + i;
    this.positions[vertex * 3] = x;
    this.positions[vertex * 3 + 1] = y;
    this.positions[vertex * 3 + 2] = z;
    this.uvs[vertex * 2] = u;
    this.uvs[vertex * 2 + 1] = v;
  }

  /** Copies out just what was written; the buffer itself is kept for the next chunk. */
  toGeometry(): THREE.BufferGeometry {
    const vertices = this.quads * 4;
    const index = vertices > 0xffff ? new Uint32Array(this.quads * 6) : new Uint16Array(this.quads * 6);
    for (let quad = 0; quad < this.quads; quad += 1) {
      const first = quad * 4;
      index.set([first, first + 1, first + 2, first, first + 2, first + 3], quad * 6);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.setAttribute("position", new THREE.BufferAttribute(this.positions.slice(0, vertices * 3), 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(this.normals.slice(0, vertices * 4), 4, true));
    geometry.setAttribute("color", new THREE.BufferAttribute(this.colors.slice(0, vertices * 4), 4, true));
    geometry.setAttribute("uv", new THREE.BufferAttribute(this.uvs.slice(0, vertices * 2), 2));
    // (skyExposure, blockLight), each 0..1, combined with daylight by the world
    // material's shader patch.
    geometry.setAttribute("aLight", new THREE.BufferAttribute(this.lights.slice(0, vertices * 4), 4, true));
    geometry.computeBoundingSphere();
    return geometry;
  }

  private grow(): void {
    this.capacity *= 2;
    const enlarge = <T extends Float32Array | Int8Array | Uint8Array>(from: T, to: T): T => {
      to.set(from);
      return to;
    };
    this.positions = enlarge(this.positions, new Float32Array(this.capacity * 12));
    this.uvs = enlarge(this.uvs, new Float32Array(this.capacity * 8));
    this.normals = enlarge(this.normals, new Int8Array(this.capacity * 16));
    this.colors = enlarge(this.colors, new Uint8Array(this.capacity * 16));
    this.lights = enlarge(this.lights, new Uint8Array(this.capacity * 16));
  }
}

const opaqueQuads = new QuadBuffer();
const glassQuads = new QuadBuffer();

/** Every block of a region in one mesh, glass included (buildGeometryLayersRegion splits it out). */
export function buildGeometryRegion(
  world: VoxelWorld,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  minY = 0,
  maxY = world.sizeY - 1
): THREE.BufferGeometry {
  opaqueQuads.clear();
  meshRegion(world, minX, maxX, minZ, maxZ, minY, maxY, opaqueQuads, opaqueQuads);
  return opaqueQuads.toGeometry();
}

/**
 * Splits clear glass from opaque terrain so the renderer can use blending
 * without weakening depth writes for the rest of the world.
 */
export function buildGeometryLayersRegion(
  world: VoxelWorld,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  minY = 0,
  maxY = world.sizeY - 1
): GeometryLayers {
  opaqueQuads.clear();
  glassQuads.clear();
  meshRegion(world, minX, maxX, minZ, maxZ, minY, maxY, opaqueQuads, glassQuads);
  return { opaque: opaqueQuads.toGeometry(), glass: glassQuads.toGeometry() };
}

/** Top faces are brightest, sides darkest — a cheap directional cue on top of the scene lights. */
function faceShade(ny: number): number {
  return ny > 0 ? 1 : ny < 0 ? 0.95 : 0.9;
}

/** Ambient occlusion, flat across the face: darker for each solid block around the cell it opens into. */
function faceOcclusion(world: VoxelWorld, x: number, y: number, z: number, nx: number, ny: number, nz: number): number {
  const sx = x + nx;
  const sy = y + ny;
  const sz = z + nz;
  let occ = 0;
  if (world.isSolid(sx + nz, sy, sz - nx)) occ += 1;
  if (world.isSolid(sx - nz, sy, sz + nx)) occ += 1;
  if (world.isSolid(sx, sy + 1, sz)) occ += 1;
  if (world.isSolid(sx, sy - 1, sz)) occ += 1;
  return Math.max(0.8, 1 - occ * 0.06);
}

/** One box inside cell (x, y, z), every face drawn: these shapes neither hide nor lose faces to a neighbor. */
function meshBox(world: VoxelWorld, target: QuadBuffer, block: number, x: number, y: number, z: number, box: ShapeBox, rotateTopUV = false): void {
  for (const { dir, corners } of FACE_DEFS) {
    const [nx, ny, nz] = dir;
    // Light comes from the voxel the face opens into, flat across the face.
    target.face(nx, ny, nz, faceShade(ny), world.getSky(x + nx, y + ny, z + nz), world.getBlockLight(x + nx, y + ny, z + nz));
    const [u0, v0, u1, v1] = tileUV(block, ny);
    // Rotating the top-face texture 90° (rails oriented by their neighbors)
    // is a permutation of the corner UV assignment, not a new tile.
    const turn = rotateTopUV && ny > 0 ? 1 : 0;
    for (let i = 0; i < 4; i += 1) {
      const [cx, cy, cz] = corners[i];
      const uv = (i + turn) % 4;
      target.corner(
        i,
        x + (cx ? box.maxX : box.minX),
        y + (cy ? box.maxY : box.minY),
        z + (cz ? box.maxZ : box.minZ),
        uv < 2 ? u0 : u1,
        uv === 1 || uv === 2 ? v0 : v1
      );
    }
  }
}

/** Doors, redstone overlays, rails, slabs and stairs: the same boxes their collision and selection use. */
function meshBoxShaped(world: VoxelWorld, target: QuadBuffer, block: number, x: number, y: number, z: number): void {
  if (isDoorBlock(block)) {
    const { minX, maxX, minZ, maxZ } = doorBounds(block)!;
    meshBox(world, target, block, x, y, z, { minX, maxX, minY: 0, maxY: 1, minZ, maxZ });
  } else if (isRedstoneOverlay(block)) {
    meshBox(world, target, block, x, y, z, redstoneBounds(block)!);
  } else if (isRailBlock(block)) {
    // Oriented along the track by rotating the top texture; the shape is symmetric.
    meshBox(world, target, block, x, y, z, railBounds(), railAxis(world, x, y, z) === "z");
  } else {
    for (const box of shapeBoxes(block)!) meshBox(world, target, block, x, y, z, box);
  }
}

/**
 * Appends the visible faces of a region: hidden faces skipped, flat ambient
 * occlusion baked into the vertex shade, atlas UVs, and the light of the voxel
 * each face opens into.
 *
 * Reads one block beyond the region on every side (corners included), so a
 * change there calls for this region to be meshed again — ChunkRevisions.touch
 * mirrors that reach.
 */
function meshRegion(
  world: VoxelWorld,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  minY: number,
  maxY: number,
  opaque: QuadBuffer,
  glass: QuadBuffer
): void {
  const { blocks } = world;
  const fromX = Math.max(0, minX);
  const toX = Math.min(world.sizeX - 1, maxX);
  const toZ = Math.min(world.sizeZ - 1, maxZ);
  const toY = Math.min(world.sizeY - 1, maxY);
  for (let y = Math.max(0, minY); y <= toY; y += 1) {
    for (let z = Math.max(0, minZ); z <= toZ; z += 1) {
      for (let x = fromX, idx = world.index(fromX, y, z); x <= toX; x += 1, idx += 1) {
        const block = blocks[idx];
        if (block === BlockId.Air) continue;
        const target = block === BlockId.Glass ? glass : opaque;
        if (BOX_SHAPED[block]) {
          meshBoxShaped(world, target, block, x, y, z);
          continue;
        }
        for (const { dir, corners } of FACE_DEFS) {
          const nx = dir[0];
          const ny = dir[1];
          const nz = dir[2];
          const neighbor = world.get(x + nx, y + ny, z + nz);
          if (SEE_THROUGH[block] ? neighbor === block : HIDES_FACE[neighbor]) continue;
          const shade = faceShade(ny) * faceOcclusion(world, x, y, z, nx, ny, nz);
          target.face(nx, ny, nz, shade, world.getSky(x + nx, y + ny, z + nz), world.getBlockLight(x + nx, y + ny, z + nz));
          const uv = tileUV(block, ny);
          for (let i = 0; i < 4; i += 1) {
            const corner = corners[i];
            target.corner(i, x + corner[0], y + corner[1], z + corner[2], i < 2 ? uv[0] : uv[2], i === 1 || i === 2 ? uv[1] : uv[3]);
          }
        }
      }
    }
  }
}
