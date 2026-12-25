import { CHUNK_SIZE, type VoxelWorld } from "@/lib/world";
import type { GameState } from "@/lib/game/engine/state";
import { columnColor } from "./minimapColors";

/**
 * Top-right minimap: a north-up, top-down view of the columns around the
 * player. The world is painted once, chunk by chunk as each first comes into
 * view, onto a canvas with one pixel per column; a chunk is painted again only
 * when its revision moves (block edits). Panning is just a different crop.
 */

const SAMPLE_SIZE = 128; // columns shown per side
const SYNC_INTERVAL_MS = 100;
const CANVAS_CSS_SIZE = 144;

export type MinimapRenderer = {
  sync(state: GameState, now: number): void;
  dispose(): void;
};

export function createMinimapRenderer(container: HTMLElement): MinimapRenderer | null {
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_SIZE;
  canvas.height = SAMPLE_SIZE;
  canvas.className = "minimap-canvas";
  canvas.style.width = `${CANVAS_CSS_SIZE}px`;
  canvas.style.height = `${CANVAS_CSS_SIZE}px`;
  const ctx = canvas.getContext("2d");

  const base = document.createElement("canvas");
  const baseCtx = base.getContext("2d");

  if (!ctx || !baseCtx) return null;
  container.appendChild(canvas);

  let lastSync = Number.NEGATIVE_INFINITY;
  let painted: VoxelWorld | null = null;
  /** The revision each chunk was painted at; absent = not painted yet. */
  const revisions = new Map<number, number>();

  const paintChunk = (world: VoxelWorld, chunkX: number, chunkZ: number, roofed: boolean) => {
    const originX = chunkX * CHUNK_SIZE;
    const originZ = chunkZ * CHUNK_SIZE;
    const image = baseCtx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
    for (let pz = 0; pz < CHUNK_SIZE; pz += 1) {
      for (let px = 0; px < CHUNK_SIZE; px += 1) {
        if (originX + px >= world.sizeX || originZ + pz >= world.sizeZ) continue; // outside the world: transparent
        const i = (pz * CHUNK_SIZE + px) * 4;
        const [r, g, b] = columnColor(world, originX + px, originZ + pz, roofed);
        image.data[i] = r;
        image.data[i + 1] = g;
        image.data[i + 2] = b;
        image.data[i + 3] = 255;
      }
    }
    baseCtx.putImageData(image, originX, originZ);
  };

  const paintView = (state: GameState, left: number, top: number) => {
    const { world } = state;
    if (world !== painted) {
      painted = world;
      revisions.clear();
      base.width = world.sizeX; // also clears it
      base.height = world.sizeZ;
    }
    const { countX, countZ } = world.chunks;
    const toX = Math.min(countX - 1, Math.floor((left + SAMPLE_SIZE) / CHUNK_SIZE));
    const toZ = Math.min(countZ - 1, Math.floor((top + SAMPLE_SIZE) / CHUNK_SIZE));
    for (let chunkZ = Math.max(0, Math.floor(top / CHUNK_SIZE)); chunkZ <= toZ; chunkZ += 1) {
      for (let chunkX = Math.max(0, Math.floor(left / CHUNK_SIZE)); chunkX <= toX; chunkX += 1) {
        const key = chunkX + chunkZ * countX;
        const revision = world.chunks.at(chunkX, chunkZ);
        if (revisions.get(key) === revision) continue;
        paintChunk(world, chunkX, chunkZ, state.dimension === "nether");
        revisions.set(key, revision);
      }
    }
  };

  return {
    sync(state: GameState, now: number) {
      if (now - lastSync < SYNC_INTERVAL_MS) return;
      lastSync = now;

      const px = state.player.position.x;
      const pz = state.player.position.z;
      const left = px - SAMPLE_SIZE / 2;
      const top = pz - SAMPLE_SIZE / 2;
      paintView(state, left, top);

      ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(base, -left, -top);

      // Red X markers for unlooted buried treasure while a treasure map is held.
      if (state.inventory[state.selectedSlot]?.id === "treasure_map") {
        ctx.strokeStyle = "#e23b2e";
        ctx.lineWidth = 1.5;
        for (const site of state.treasureSites) {
          if (state.lootedWorldgenChests.has(site.index)) continue;
          const mx = site.x + 0.5 - px + SAMPLE_SIZE / 2;
          const mz = site.z + 0.5 - pz + SAMPLE_SIZE / 2;
          if (mx < 3 || mz < 3 || mx > SAMPLE_SIZE - 3 || mz > SAMPLE_SIZE - 3) continue;
          ctx.beginPath();
          ctx.moveTo(mx - 3, mz - 3);
          ctx.lineTo(mx + 3, mz + 3);
          ctx.moveTo(mx + 3, mz - 3);
          ctx.lineTo(mx - 3, mz + 3);
          ctx.stroke();
        }
      }

      // Player arrow (yaw 0 looks toward -Z, i.e. up/north on the map).
      const cx = SAMPLE_SIZE / 2;
      ctx.save();
      ctx.translate(cx, cx);
      ctx.rotate(-state.player.yaw);
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#1a1a1a";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, -5);
      ctx.lineTo(4, 4);
      ctx.lineTo(0, 1.5);
      ctx.lineTo(-4, 4);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    },

    dispose() {
      canvas.remove();
    }
  };
}
