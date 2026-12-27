import { screensUp } from "@/lib/game/engine/players";
import type { GameState } from "@/lib/game/engine/state";

/**
 * Calls `onScreenUp` on the frame a screen comes up that has something to click:
 * the cursor has to be free by then, and no key held any more. It is asked once
 * per screen, so a player who goes back to playing behind one is left alone.
 *
 * It reads the state rather than wait for the events that announce these screens.
 * Online, a client that missed a frame gets its state back but never the events,
 * and would be left looking at an open chest with no cursor.
 */
export function createScreenWatch(onScreenUp: () => void): (state: GameState) => void {
  let before: boolean[] = [];
  return (state) => {
    const now = screensUp(state, state.player);
    if (now.some((up, screen) => up && !before[screen])) onScreenUp();
    before = now;
  };
}
