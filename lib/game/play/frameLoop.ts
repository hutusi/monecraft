import { eventsFor } from "@/lib/game/engine/eventScope";
import type { GameEngine } from "@/lib/game/engine/GameEngine";
import type { AttributedGameEvent, FrameInput } from "@/lib/game/engine/state";
import { createAccumulator } from "@/lib/game/engine/tickDriver";
import type { NetworkSession } from "@/lib/net/NetworkSession";

/** `rewinds`: the world in memory can't be trusted, so the last save is what comes back. */
export type Crash = { rewinds: boolean };

/**
 * One animation frame after another: step the simulation, present what happened,
 * send what the server needs, draw.
 *
 * An error ends the loop: repeating it 60 times a second helps nobody. Where it
 * came from decides what may be saved. From drawing or sound, the world itself is
 * fine. From inside the simulation, it may be half-way through a change.
 */
export function startFrameLoop(deps: {
  engine: Pick<GameEngine, "step" | "consumeEvents" | "serialize">;
  online: Pick<NetworkSession, "playerId" | "drainEvents" | "afterFrame"> | null;
  /** Read every step: the controller behind it can be swapped mid-game. */
  input: () => FrameInput;
  present: (event: AttributedGameEvent) => void;
  /** `seconds`: how much was simulated since the last call. */
  draw: (nowMs: number, seconds: number) => void;
  onFirstFrame: () => void;
  onCrash: (crash: Crash) => void;
}): { stop(): void } {
  const { engine, online } = deps;
  // Bounded catch-up substeps keep simulated time tracking wall time on slow
  // frames (software GL), instead of running the world in slow motion.
  const accumulator = createAccumulator({ startMs: performance.now() });
  let request = 0;
  let firstFrame = true;
  let simulating = false;

  const simulate = (now: number) => {
    simulating = true;
    const seconds = accumulator.advance(now, (dt) => engine.step(dt, deps.input()));
    const local = engine.consumeEvents();
    // What the server reports (mob deaths, other players' edits, …) joins what
    // happened here, so both look and sound the same.
    const events = online ? eventsFor(online.playerId, [...local, ...online.drainEvents()]) : local;
    simulating = false;
    return { seconds, events };
  };

  const frame = () => {
    const now = performance.now();
    const { seconds, events } = simulate(now);
    for (const event of events) deps.present(event);
    online?.afterFrame(now);
    deps.draw(now, seconds);
    if (firstFrame) {
      firstFrame = false;
      deps.onFirstFrame();
    }
  };

  /** Drawing may only have been the first to trip over a broken world, so ask it for a save. */
  const canStillSave = (): boolean => {
    if (simulating) return false;
    try {
      engine.serialize();
      return true;
    } catch {
      return false;
    }
  };

  const run = () => {
    try {
      frame();
    } catch (error) {
      console.error("the game loop stopped:", error);
      deps.onCrash({ rewinds: !canStillSave() });
      return;
    }
    request = requestAnimationFrame(run);
  };
  request = requestAnimationFrame(run);
  return { stop: () => cancelAnimationFrame(request) };
}
