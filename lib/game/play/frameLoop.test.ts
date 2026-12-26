import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { createIdleInput, type AttributedGameEvent } from "@/lib/game/engine/state";
import type { SaveData } from "@/lib/game/types";
import { startFrameLoop, type Crash } from "./frameLoop";

let queued: FrameRequestCallback[];
let now: number;
let spies: Array<Mock<(...args: never[]) => unknown>>;

beforeEach(() => {
  queued = [];
  now = 1000;
  spies = [
    spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => queued.push(callback)),
    spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => void queued.splice(id - 1, 1)),
    spyOn(performance, "now").mockImplementation(() => now),
    spyOn(console, "error").mockImplementation(() => {})
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

/** Runs the frame the loop asked for, if it did. */
function nextFrame(ms = 20): boolean {
  const callback = queued.shift();
  now += ms;
  callback?.(now);
  return callback !== undefined;
}

type Broken = "step" | "present" | "draw" | "serialize" | null;

function harness(opts: { online?: AttributedGameEvent[]; events?: AttributedGameEvent[] } = {}) {
  const log: string[] = [];
  const crashes: Crash[] = [];
  const broken = new Set<Broken>();
  const part = (name: Exclude<Broken, null>, note: string) => {
    log.push(note);
    if (broken.has(name)) throw new Error(`${name} failed`);
  };
  let events = opts.events ?? [];
  const loop = startFrameLoop({
    engine: {
      step: () => part("step", "step"),
      consumeEvents: () => {
        const happened = events;
        events = [];
        return happened;
      },
      serialize: () => {
        if (broken.has("serialize")) throw new Error("nothing to save");
        return {} as SaveData;
      }
    },
    online: opts.online ? { playerId: "me", drainEvents: () => opts.online!.splice(0), afterFrame: () => log.push("send") } : null,
    input: createIdleInput,
    present: (event) => part("present", event.type),
    draw: () => part("draw", "draw"),
    onFirstFrame: () => log.push("first frame"),
    onCrash: (crash) => crashes.push(crash)
  });
  return { log, crashes, loop, breakDown: (...parts: Broken[]) => parts.forEach((name) => broken.add(name)) };
}

describe("a frame", () => {
  test("steps, presents what happened, then draws, and says once that there is something to see", () => {
    const { log } = harness({ events: [{ type: "jumped" }] });
    nextFrame();
    expect(log).toEqual(["step", "jumped", "draw", "first frame"]);
    log.length = 0;
    nextFrame();
    expect(log).toEqual(["step", "draw"]);
  });

  test("online, it also presents what the server reported, but not what is another player's own business", () => {
    const online: AttributedGameEvent[] = [{ type: "wokeUp" }, { type: "advancementUnlocked", id: "a", name: "A", playerId: "friend" }];
    const { log } = harness({ events: [{ type: "jumped", playerId: "me" }], online });
    nextFrame();
    expect(log).toEqual(["step", "jumped", "wokeUp", "send", "draw", "first frame"]);
  });

  test("a slow frame is caught up in several small steps", () => {
    const { log } = harness();
    nextFrame(150);
    expect(log.filter((entry) => entry === "step")).toHaveLength(3);
  });

  test("stopping calls off the frame that was asked for", () => {
    const { loop, log } = harness();
    nextFrame();
    log.length = 0;
    loop.stop();
    expect(nextFrame()).toBe(false);
    expect(log).toEqual([]);
  });
});

// Getting this wrong either throws away good progress or saves a broken world.
describe("an error ends the loop", () => {
  const crashIn = (...parts: Broken[]) => {
    const h = harness({ events: [{ type: "jumped" }] });
    h.breakDown(...parts);
    nextFrame();
    return { ...h, ranOn: nextFrame() };
  };

  test("while drawing or presenting: the world is fine and can be saved", () => {
    for (const part of ["draw", "present"] as const) {
      const { crashes, ranOn } = crashIn(part);
      expect(crashes).toEqual([{ rewinds: false }]);
      expect(ranOn).toBe(false);
    }
  });

  test("while simulating: the world may be half-way through a change", () => {
    const { crashes, log, ranOn } = crashIn("step");
    expect(crashes).toEqual([{ rewinds: true }]);
    expect(log).toEqual(["step"]);
    expect(ranOn).toBe(false);
  });

  test("while drawing a world that can't be saved either", () => {
    expect(crashIn("draw", "serialize").crashes).toEqual([{ rewinds: true }]);
  });
});
