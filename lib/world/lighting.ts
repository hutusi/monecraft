import { BlockId } from "./blocks";
import { isRailBlock } from "./rails";
import { isRedstoneOverlay } from "./redstone";
import { VoxelWorld } from "./voxelWorld";

/**
 * Per-voxel light. Two 0..15 channels packed into one byte per voxel:
 *
 *   light[idx] = (skyLight << 4) | blockLight
 *
 * - **Sky light** falls straight down from the open sky at full strength and
 *   bleeds sideways into shadow, so caves are dark and the surface is lit. The
 *   renderer modulates it by the day/night factor at draw time (the scene sun +
 *   hemisphere), so the same baked value dims at night without re-meshing.
 * - **Block light** radiates from emitters (torches, lava) and is independent of
 *   the day/night cycle — a torch lights a cave at midnight.
 *
 * The whole field is a DERIVED cache: it is recomputed from world.blocks at load
 * (computeFullLight) and patched locally on every block edit (applyEdit). It is
 * never serialized — see docs/save-format.md.
 */

export const MAX_LIGHT = 15;

// Sentinel "fully blocks light" opacity. Any value >= MAX_LIGHT stops light dead
// within the 0..15 range, so unknown/solid blocks cast a full shadow.
const OPAQUE = MAX_LIGHT;

const SKY_SHIFT = 4;
const BLOCK_MASK = 0x0f;
const SKY_MASK = 0xf0;

// Neighbor offsets; index 3 ([0,-1,0]) is straight down, used for the sunlight
// rule (sky light falls down a clear column at full strength).
const NEIGHBORS: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1]
];
const DOWN = 3;

/**
 * Extra light absorbed when light enters this block, on top of the 1-per-step
 * cost of horizontal/diagonal spread. 0 = fully transparent (air, glass), small
 * values attenuate (water, leaves), OPAQUE fully blocks. New blocks default to
 * OPAQUE — a solid block casts shadow until classified otherwise.
 */
export function opacity(block: BlockId): number {
  // Redstone overlays (wire, lever, button, plate, torch) are tiny shapes far
  // from filling their cell — they must not black it out. The lamp is a full
  // cube and stays default-opaque (an opaque emitter, like lava). Rails are
  // the same flat-overlay shape.
  if (isRedstoneOverlay(block) || isRailBlock(block)) return 0;
  switch (block) {
    case BlockId.Air:
    case BlockId.Glass:
    case BlockId.NetherPortal:
      return 0;
    case BlockId.Leaves:
    case BlockId.Water:
    case BlockId.Kelp:
      return 1;
    default:
      return OPAQUE;
  }
}

/** True if the block stops light entirely (cannot be lit, cannot transmit). */
export function isLightBlocker(block: BlockId): boolean {
  return opacity(block) >= OPAQUE;
}

/**
 * Block light a source block emits (0 = not a light source). Torch and lava are
 * added with their blocks in later commits; the default keeps every other block
 * dark.
 */
export function emission(block: BlockId): number {
  switch (block) {
    case BlockId.Torch:
      return 14;
    case BlockId.Lava:
      return MAX_LIGHT;
    // A lit redstone torch glows dimmer than a real torch; the powered lamp is
    // a full-strength light source. Their off variants emit nothing — a power
    // toggle swaps the id, and applyEdit re-derives emission at the cell.
    case BlockId.RedstoneTorch:
      return 7;
    case BlockId.RedstoneLampOn:
      return MAX_LIGHT;
    // The lit portal surface glows a shade under a torch — enough to read as
    // active and to light its chamber, without washing out torch placement.
    case BlockId.NetherPortal:
      return 11;
    // Glowstone matches the torch: the nether's natural (and portable) light.
    case BlockId.Glowstone:
      return 14;
    default:
      return 0;
  }
}

/** opacity() and emission() as tables: the full bake asks both of every voxel in the world. */
const OPACITY = Uint8Array.from({ length: 256 }, (_, block) => opacity(block));
const EMISSION = Uint8Array.from({ length: 256 }, (_, block) => emission(block));

/**
 * Light level reaching a (non-blocking) neighbor from a source at `level`.
 * Sky light falling straight DOWN costs only the neighbor's opacity (sunlight is
 * free vertically at any level, matching the bake's column pass); every other
 * direction, and all block light, also pays the 1-per-step spread cost.
 */
function propagated(level: number, down: boolean, nb: number, sky: boolean): number {
  return sky && down ? level - OPACITY[nb] : level - 1 - OPACITY[nb];
}

export function skyLightAt(light: Uint8Array, idx: number): number {
  return light[idx] >> SKY_SHIFT;
}

export function blockLightAt(light: Uint8Array, idx: number): number {
  return light[idx] & BLOCK_MASK;
}

function getChannel(light: Uint8Array, idx: number, sky: boolean): number {
  return sky ? light[idx] >> SKY_SHIFT : light[idx] & BLOCK_MASK;
}

/** Writes one channel; `before`, when given, keeps each cell's value from before its first write. */
function setChannel(light: Uint8Array, idx: number, value: number, sky: boolean, before?: LightBefore): void {
  if (before && !before.has(idx)) before.set(idx, light[idx]);
  light[idx] = sky ? (value << SKY_SHIFT) | (light[idx] & BLOCK_MASK) : (light[idx] & SKY_MASK) | value;
}

type LightBefore = Map<number, number>;

/**
 * Bake both light channels for the whole world from world.blocks. Returns a
 * freshly allocated light field the caller owns (VoxelWorld holds it). One-time
 * cost at world load, over ~39M voxels — hence the lookup tables and the single
 * pass per layer instead of calls per cell.
 */
export function computeFullLight(world: VoxelWorld): Uint8Array {
  const { blocks, sizeX, sizeZ } = world;
  const layer = sizeX * sizeZ;
  const light = new Uint8Array(blocks.length);

  // Above the highest block there is only open sky: fill it in one go.
  let top = blocks.length - 1;
  while (top >= 0 && blocks[top] === BlockId.Air) top -= 1;
  const roof = Math.floor(top / layer) + 1; // first all-air layer
  light.fill(MAX_LIGHT << SKY_SHIFT, roof * layer);

  // Column pass: sunlight falls straight down for free (no per-step cost) until
  // it hits opacity, so an open column reaches the ground at full strength.
  // Emitters are collected on the way.
  const sunlight = new Uint8Array(layer).fill(MAX_LIGHT);
  const emitters: number[] = [];
  for (let y = roof - 1; y >= 0; y -= 1) {
    const base = y * layer;
    for (let column = 0; column < layer; column += 1) {
      const block = blocks[base + column];
      const sky = Math.max(0, sunlight[column] - OPACITY[block]);
      sunlight[column] = sky;
      const emit = EMISSION[block];
      light[base + column] = (sky << SKY_SHIFT) | emit;
      if (emit > 0) emitters.push(base + column);
    }
  }

  // Horizontal bleed into shadow. Pulling light INTO the dim cells, rather than
  // testing what every sunlit cell could give away, looks at a handful of cells:
  // a cell at 14 or more has nothing to gain sideways.
  const lit: number[] = [];
  for (let idx = 0; idx < roof * layer; idx += 1) {
    const current = light[idx] >> SKY_SHIFT;
    if (current >= MAX_LIGHT - 1) continue;
    const cost = OPACITY[blocks[idx]];
    if (cost >= OPAQUE) continue;
    const x = idx % sizeX;
    const z = Math.floor(idx / sizeX) % sizeZ;
    let best = 0;
    if (x > 0) best = light[idx - 1] >> SKY_SHIFT;
    if (x < sizeX - 1) best = Math.max(best, light[idx + 1] >> SKY_SHIFT);
    if (z > 0) best = Math.max(best, light[idx - sizeX] >> SKY_SHIFT);
    if (z < sizeZ - 1) best = Math.max(best, light[idx + sizeX] >> SKY_SHIFT);
    if (idx >= layer) best = Math.max(best, light[idx - layer] >> SKY_SHIFT);
    if (idx + layer < light.length) {
      const above = light[idx + layer] >> SKY_SHIFT;
      if (above > 1) best = Math.max(best, above + 1); // falling costs no step — but level 1 never spreads (see flood)
    }
    const gained = best - 1 - cost;
    if (gained > current) {
      setChannel(light, idx, gained, true);
      lit.push(idx);
    }
  }
  flood(world, light, lit, true);
  flood(world, light, emitters, false);
  return light;
}

/**
 * Patch both light channels after a single block edit. world.blocks must already
 * reflect the edit. Uses the standard remove-then-refill flood, which visits
 * only the cells the edit actually changed — cheap for a normal edit, and
 * bounded by the shaft depth when a column is capped or opened.
 *
 * Marks the chunks whose light came out different. Compared at the end rather
 * than on every write, because the flood tears down and rebuilds many cells to
 * the value they had — digging in daylight rewrites dozens and changes none.
 */
export function applyEdit(world: VoxelWorld, light: Uint8Array, x: number, y: number, z: number): void {
  if (!world.inBounds(x, y, z)) return;
  const idx = world.index(x, y, z);
  const before: LightBefore = new Map();
  const block = world.blocks[idx] as BlockId;

  // Block light: drop the cell, remove what it had lit, then refill from any
  // surviving sources plus the new block's own emission.
  const oldBlock = light[idx] & BLOCK_MASK;
  setChannel(light, idx, 0, false, before);
  const blockRefill = removeChannel(world, light, idx, oldBlock, false, before);
  const emit = emission(block);
  if (emit > 0) {
    setChannel(light, idx, emit, false, before);
    blockRefill.push(idx);
  }
  flood(world, light, blockRefill, false, before);

  // Sky light: same dance. The removal honors the sunlight rule, so capping a
  // clear column cascades the shadow straight down it.
  const oldSky = light[idx] >> SKY_SHIFT;
  setChannel(light, idx, 0, true, before);
  const skyRefill = removeChannel(world, light, idx, oldSky, true, before);
  // The open sky above the world is an implicit sunlight source the in-bounds
  // remove/refill can't discover. When the edited cell is in the top layer and
  // now transmits, reseed its direct sunlight (matching the bake's column pass)
  // so reopening a ceiling block re-floods the column instead of underlighting.
  if (y === world.sizeY - 1 && !isLightBlocker(block)) {
    const seed = MAX_LIGHT - opacity(block);
    if (seed > skyLightAt(light, idx)) {
      setChannel(light, idx, seed, true, before);
      skyRefill.push(idx);
    }
  }
  flood(world, light, skyRefill, true, before);

  for (const [cell, was] of before) {
    if (light[cell] !== was) world.chunks.touch(cell % world.sizeX, Math.floor(cell / world.sizeX) % world.sizeZ);
  }
}

/**
 * Remove the light a cell used to cast, starting from (sx,sy,sz) which has
 * already been zeroed in `light`. Returns the indices of surviving independent
 * sources (and adjacent emitters) to refill from. The sky channel honors the
 * sunlight rule: a downward neighbor still at full strength was lit by the
 * column above, so it is torn down too.
 */
function removeChannel(world: VoxelWorld, light: Uint8Array, startIdx: number, startLevel: number, sky: boolean, before: LightBefore): number[] {
  const { blocks, sizeX, sizeZ } = world;
  const layer = sizeX * sizeZ;
  const refill: number[] = [];
  const sources: number[] = [];
  const idxQueue: number[] = [startIdx];
  const levelQueue: number[] = [startLevel];
  let head = 0;
  while (head < idxQueue.length) {
    const idx = idxQueue[head];
    const level = levelQueue[head];
    head += 1;
    const y = Math.floor(idx / layer);
    const rem = idx - y * layer;
    const z = Math.floor(rem / sizeX);
    const x = rem - z * sizeX;
    for (let d = 0; d < NEIGHBORS.length; d += 1) {
      const nx = x + NEIGHBORS[d][0];
      const ny = y + NEIGHBORS[d][1];
      const nz = z + NEIGHBORS[d][2];
      if (!world.inBounds(nx, ny, nz)) continue;
      const nidx = world.index(nx, ny, nz);
      const nb = world.blocks[nidx] as BlockId;
      if (isLightBlocker(nb)) {
        // A blocker holds no flooded light, but a lit emitter (lava) is a fixed
        // source the refill must spread from.
        if (!sky && emission(nb) > 0) refill.push(nidx);
        continue;
      }
      const nl = getChannel(light, nidx, sky);
      // What this cell, at `level`, would have given the neighbor. If the
      // neighbor is no brighter than that, it was lit by us — tear it down and
      // cascade; otherwise it has an independent source the refill spreads from.
      const wouldGive = propagated(level, d === DOWN, nb, sky);
      if (nl !== 0 && nl <= wouldGive) {
        setChannel(light, nidx, 0, sky, before);
        idxQueue.push(nidx);
        levelQueue.push(nl);
        if (!sky && EMISSION[nb] > 0) sources.push(nidx);
      } else if (nl > wouldGive && nl > 0) {
        refill.push(nidx);
      }
    }
  }
  // A see-through source (a redstone torch, a portal) standing in brighter light
  // was torn down with it. It still gives its own — but only once everything is
  // down, or the next cell over would take it for borrowed light again.
  for (const idx of sources) {
    setChannel(light, idx, EMISSION[blocks[idx]], sky, before);
    refill.push(idx);
  }
  return refill;
}

/**
 * Breadth-first light spread shared by both channels and by the bake and the
 * incremental refill. Uses a head pointer rather than Array.shift for O(1)
 * dequeue on large frontiers. For the sky channel, light at full strength
 * propagating straight down stays at full strength (sunlight). Level 1 is where
 * light ends: it never spreads, not even down, where the step would be free.
 */
function flood(world: VoxelWorld, light: Uint8Array, queue: number[], sky: boolean, before?: LightBefore): void {
  const { blocks, sizeX, sizeZ } = world;
  const layer = sizeX * sizeZ;
  const spread = (from: number, to: number, down: boolean): void => {
    const nb = blocks[to];
    if (OPACITY[nb] >= OPAQUE) return;
    const target = propagated(getChannel(light, from, sky), down, nb, sky);
    if (target > getChannel(light, to, sky)) {
      setChannel(light, to, target, sky, before);
      queue.push(to);
    }
  };
  for (let head = 0; head < queue.length; head += 1) {
    const idx = queue[head];
    if (getChannel(light, idx, sky) <= 1) continue;
    const x = idx % sizeX;
    const z = Math.floor(idx / sizeX) % sizeZ;
    if (x < sizeX - 1) spread(idx, idx + 1, false);
    if (x > 0) spread(idx, idx - 1, false);
    if (idx + layer < light.length) spread(idx, idx + layer, false);
    if (idx >= layer) spread(idx, idx - layer, true);
    if (z < sizeZ - 1) spread(idx, idx + sizeX, false);
    if (z > 0) spread(idx, idx - sizeX, false);
  }
}
