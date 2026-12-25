import { describe, expect, test } from "bun:test";
import { eventsFor } from "@/lib/game/engine/eventScope";
import type { AttributedGameEvent } from "@/lib/game/engine/state";

describe("eventsFor", () => {
  const mine: AttributedGameEvent = { type: "died", playerId: "alice" };
  const theirs: AttributedGameEvent = { type: "died", playerId: "bob" };
  const nobodys: AttributedGameEvent = { type: "died" };

  test("keeps a player's own personal events and drops everyone else's", () => {
    expect(eventsFor("alice", [mine, theirs])).toEqual([mine]);
  });

  test("world events reach everyone, whoever caused them", () => {
    const blast = { type: "explosion", playerId: "bob", x: 0, y: 0, z: 0 } as unknown as AttributedGameEvent;
    expect(eventsFor("alice", [blast])).toEqual([blast]);
  });

  test("a personal event that names nobody is sent rather than lost", () => {
    expect(eventsFor("alice", [nobodys])).toEqual([nobodys]);
  });
});
