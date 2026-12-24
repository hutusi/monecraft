import { describe, expect, test } from "bun:test";
import { createBlockChangeTracker } from "@/lib/game/engine/blockChanges";
import {
  BlockId,
  buildGeometryLayersRegion,
  buildGeometryRegion,
  CHUNK_SIZE,
  computeFullLight,
  generateNetherWorld,
  generateWorld,
  VoxelWorld
} from "@/lib/world";

/** Every face of a region as sortable text, one line per quad, whatever order they were built in. */
function facesOf(geometry: ReturnType<typeof buildGeometryRegion>): string[] {
  const faces: string[] = [];
  const attributes = ["position", "normal", "color", "uv", "aLight"].map((name) => geometry.getAttribute(name));
  const quads = geometry.getAttribute("position").count / 4;
  for (let quad = 0; quad < quads; quad += 1) {
    faces.push(attributes.map(({ array, itemSize }) => array.slice(quad * 4 * itemSize, (quad + 1) * 4 * itemSize).join(",")).join("|"));
  }
  return faces;
}

const chunkFaces = (world: VoxelWorld, chunkX: number, chunkZ: number): string => {
  const [x, z] = [chunkX * CHUNK_SIZE, chunkZ * CHUNK_SIZE];
  const { opaque, glass } = buildGeometryLayersRegion(world, x, x + CHUNK_SIZE - 1, z, z + CHUNK_SIZE - 1);
  return [...facesOf(opaque), "—", ...facesOf(glass)].join("\n");
};

describe("ChunkRevisions.touch", () => {
  /** The chunks an edit at (x, z) moved, as "cx,cz". */
  function touched(x: number, z: number, size = 48): string[] {
    const { chunks } = new VoxelWorld(size, 8, size, 1);
    chunks.touch(x, z);
    const moved: string[] = [];
    for (let cz = 0; cz < chunks.countZ; cz += 1) for (let cx = 0; cx < chunks.countX; cx += 1) if (chunks.at(cx, cz) > 0) moved.push(`${cx},${cz}`);
    return moved;
  }

  test("inside a chunk: only that chunk", () => {
    expect(touched(24, 24)).toEqual(["1,1"]);
  });

  test("on a border: the chunk across it too; on a corner: all four", () => {
    expect(touched(16, 24)).toEqual(["0,1", "1,1"]);
    expect(touched(24, 31)).toEqual(["1,1", "1,2"]);
    expect(touched(31, 31)).toEqual(["1,1", "2,1", "1,2", "2,2"]);
  });

  test("the edge of the world has nothing across it, even when it cuts a chunk short", () => {
    expect(touched(0, 0)).toEqual(["0,0"]);
    expect(touched(39, 39, 40)).toEqual(["2,2"]);
  });
});

describe("meshing chunk by chunk", () => {
  const worlds: Array<[string, () => VoxelWorld]> = [
    ["overworld", () => (generateWorld(overworld), overworld)],
    ["nether", () => (generateNetherWorld(nether), nether)]
  ];
  const overworld = new VoxelWorld(40, 150, 56, 1337); // not a multiple of the chunk size on purpose
  const nether = new VoxelWorld(40, 150, 56, 1337);
  for (const [name, generate] of worlds) {
    test(`${name}: the chunks together are exactly the whole region, face for face`, () => {
      const world = generate();
      world.light = computeFullLight(world);
      const pieces: string[] = [];
      for (let cz = 0; cz < world.chunks.countZ; cz += 1) {
        for (let cx = 0; cx < world.chunks.countX; cx += 1) {
          const [x, z] = [cx * CHUNK_SIZE, cz * CHUNK_SIZE];
          pieces.push(...facesOf(buildGeometryRegion(world, x, x + CHUNK_SIZE - 1, z, z + CHUNK_SIZE - 1)));
        }
      }
      const whole = facesOf(buildGeometryRegion(world, 0, world.sizeX - 1, 0, world.sizeZ - 1));
      expect(pieces.length).toBe(whole.length);
      expect(pieces.sort().join("\n") === whole.sort().join("\n")).toBe(true);
    }, 60_000);
  }
});

// The promise the renderer relies on: if a chunk's revision didn't move, its
// mesh is still right. Checked against a full remesh after every edit, with
// lights, glass, rails and tunnels landing on and around chunk borders.
test("after any edit, every chunk whose mesh would differ has a new revision", () => {
  const world = new VoxelWorld(48, 40, 48, 7);
  for (let x = 0; x < 48; x += 1) for (let z = 0; z < 48; z += 1) for (let y = 0; y < 20; y += 1) world.set(x, y, z, BlockId.Stone);
  world.light = computeFullLight(world);
  const tracker = createBlockChangeTracker(world);
  const all = [0, 1, 2].flatMap((cz) => [0, 1, 2].map((cx) => ({ cx, cz })));
  let meshes = all.map(({ cx, cz }) => chunkFaces(world, cx, cz));
  const revisions = all.map(({ cx, cz }) => world.chunks.at(cx, cz));

  const palette = [BlockId.Air, BlockId.Air, BlockId.Torch, BlockId.Glass, BlockId.Stone, BlockId.Rail, BlockId.Water, BlockId.StoneSlab, BlockId.Lava];
  const spots = [14, 15, 16, 17, 24, 30, 31, 32, 33];
  let seed = 99;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
  let moved = 0;
  for (let edit = 0; edit < 120; edit += 1) {
    tracker.set(spots[pick(spots.length)], 14 + pick(8), spots[pick(spots.length)], palette[pick(palette.length)]);
    const next = all.map(({ cx, cz }) => chunkFaces(world, cx, cz));
    all.forEach(({ cx, cz }, i) => {
      const revision = world.chunks.at(cx, cz);
      if (next[i] !== meshes[i]) {
        expect(`edit ${edit} chunk ${cx},${cz} moved: ${revision !== revisions[i]}`).toBe(`edit ${edit} chunk ${cx},${cz} moved: true`);
        moved += 1;
      }
      revisions[i] = revision;
    });
    meshes = next;
  }
  expect(moved).toBeGreaterThan(100); // the edits really did exercise it
}, 60_000);

test("digging in daylight relights its own chunk only; an edit that changes nothing moves nothing", () => {
  const world = new VoxelWorld(48, 40, 48, 7);
  for (let x = 0; x < 48; x += 1) for (let z = 0; z < 48; z += 1) for (let y = 0; y < 20; y += 1) world.set(x, y, z, BlockId.Stone);
  world.light = computeFullLight(world);
  const tracker = createBlockChangeTracker(world);
  const snapshot = () => [0, 1, 2].flatMap((cz) => [0, 1, 2].map((cx) => world.chunks.at(cx, cz)));
  tracker.set(24, 19, 24, BlockId.Air);
  expect(snapshot().filter((revision) => revision > 0)).toHaveLength(1);
  const before = snapshot();
  tracker.set(24, 19, 24, BlockId.Air);
  expect(snapshot()).toEqual(before);
});
