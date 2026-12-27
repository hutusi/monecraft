import { describe, expect, test } from "bun:test";
import { GameEngine } from "@/lib/game/engine/GameEngine";
import type { GameState } from "@/lib/game/engine/state";
import { createScreenWatch } from "./screenWatch";

function watched() {
  const { state } = new GameEngine({ seed: 1337, worldSize: { x: 32, y: 150, z: 32 } });
  let freed = 0;
  const watch = createScreenWatch(() => (freed += 1));
  /** How often the cursor was freed over two frames after this change. */
  const after = (change: (state: GameState) => void) => {
    freed = 0;
    change(state);
    watch(state);
    watch(state);
    return freed;
  };
  return { after };
}

describe("freeing the cursor for a screen", () => {
  test("once for each kind, and not when it goes", () => {
    const flags: Array<(state: GameState, up: boolean) => void> = [
      (state, up) => (state.player.inventoryOpen = up),
      (state, up) => (state.player.advancementsOpen = up),
      (state, up) => (state.player.isDead = up),
      (state, up) => (state.player.gameOver = up),
      (state, up) => (state.victory = up)
    ];
    const { after } = watched();
    expect(after(() => {})).toBe(0);
    for (const flag of flags) {
      expect(after((state) => flag(state, true))).toBe(1);
      expect(after((state) => flag(state, false))).toBe(0);
    }
  });

  // Back to playing with the victory screen still up, then a chest.
  test("again when a second screen joins one that was left standing", () => {
    const { after } = watched();
    expect(after((state) => (state.victory = true))).toBe(1);
    expect(after((state) => (state.player.inventoryOpen = true))).toBe(1);
  });

  test("a menu that pauses the game frees it on its own", () => {
    const { after } = watched();
    expect(after((state) => (state.paused = true))).toBe(0);
  });
});
