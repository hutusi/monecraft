import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createBlockChangeTracker } from "@/lib/game/engine/blockChanges";
import type { GameState } from "@/lib/game/engine/state";
import { BlockId, CHUNK_SIZE, VoxelWorld } from "@/lib/world";
import { createMinimapRenderer } from "./minimap";

/** Where each chunk image was put on the base canvas, in order. */
let painted: string[] = [];
let getContext: { mockRestore(): void };

beforeEach(() => {
  painted = [];
  // happy-dom has no 2D canvas: stand in for the few calls the map makes.
  const context = new Proxy(
    {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: (_image: unknown, x: number, y: number) => painted.push(`${x / CHUNK_SIZE},${y / CHUNK_SIZE}`)
    } as Record<string, unknown>,
    { get: (target, key) => target[key as string] ?? (() => {}), set: () => true }
  );
  getContext = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
});
afterEach(() => getContext.mockRestore());

function setup(x: number, z: number) {
  const world = new VoxelWorld(512, 4, 512, 1);
  const blockChanges = createBlockChangeTracker(world);
  const state = {
    world,
    blockChanges,
    dimension: "overworld",
    player: { position: { x, y: 2, z }, yaw: 0 },
    inventory: [],
    selectedSlot: 0
  } as unknown as GameState;
  const minimap = createMinimapRenderer(document.createElement("div"))!;
  let now = 0;
  /** Chunks painted by one sync, a full interval after the last. */
  const sync = () => {
    painted = [];
    minimap.sync(state, (now += 1000));
    return painted;
  };
  return { state, sync };
}

describe("minimap painting", () => {
  test("paints the chunks in view once, then nothing while the world stands still", () => {
    const { sync } = setup(256, 256);
    expect(sync()).toHaveLength(9 * 9); // 128 columns, plus the one the far edge touches
    expect(sync()).toEqual([]);
  });

  test("an edit repaints its own chunk; one outside the view waits until it is seen", () => {
    const { state, sync } = setup(256, 256);
    sync();
    state.blockChanges.set(264, 1, 264, BlockId.Stone);
    state.blockChanges.set(24, 1, 24, BlockId.Stone);
    expect(sync()).toEqual(["16,16"]);
    state.player.position.x = 24;
    state.player.position.z = 24;
    expect(sync()).toContain("1,1");
  });

  test("walking paints only the row that comes into view, and coming back paints nothing", () => {
    const { state, sync } = setup(260, 260);
    sync();
    state.player.position.x += CHUNK_SIZE;
    expect(sync()).toHaveLength(9);
    state.player.position.x -= CHUNK_SIZE;
    expect(sync()).toEqual([]);
  });

  test("stays inside the world at its corner, and starts over for a new world", () => {
    const { state, sync } = setup(0, 0);
    const corner = sync();
    expect(corner).toHaveLength(5 * 5);
    (state as { world: VoxelWorld }).world = new VoxelWorld(512, 4, 512, 2);
    expect(sync()).toEqual(corner);
  });
});
