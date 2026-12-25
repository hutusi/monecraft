import { describe, expect, test } from "bun:test";
import type { AttributedGameEvent } from "@/lib/game/engine/state";
import { eventFeedback, type Viewer } from "./eventFeedback";

const friendly: Viewer = { playerId: "me", playerName: (id) => (id === "friend" ? "Robin" : id) };

describe("what the shell does about an event", () => {
  test("anything that puts a clickable panel up frees the cursor and drops the keys", () => {
    const events: AttributedGameEvent[] = [
      { type: "died" },
      { type: "gameOver" },
      { type: "bossDefeated", x: 0, y: 0, z: 0 },
      { type: "openedStation", station: "furnace" },
      { type: "openedContainer" }
    ];
    for (const event of events) expect(eventFeedback(event, null)).toEqual({ clearKeys: true, freeCursor: true });
  });

  test("respawning drops the keys but leaves the cursor where it is", () => {
    expect(eventFeedback({ type: "respawned" }, null)).toEqual({ clearKeys: true });
  });

  test("a swing moves the arm and says nothing", () => {
    expect(eventFeedback({ type: "attackSwung" }, null)).toEqual({ swing: true });
  });

  test("sleep and portal refusals say why", () => {
    const toast = (event: AttributedGameEvent) => eventFeedback(event, null).toast;
    expect(toast({ type: "sleepDenied", reason: "daylight" })).toBe("You can only sleep at night");
    expect(toast({ type: "sleepDenied", reason: "dimension" })).toBe("You can't sleep here");
    expect(toast({ type: "sleepDenied", reason: "hostiles" })).toBe("Monsters are nearby");
    expect(toast({ type: "portalDenied", reason: "invalidFrame" })).toBe("The frame is incomplete");
  });

  test("a pickup lists its items by name", () => {
    const items = [
      { itemId: "dirt", count: 2 },
      { itemId: "emerald", count: 1 }
    ];
    expect(eventFeedback({ type: "pickedUp", items }, null).toast).toBe("+2 Dirt, +1 Emerald");
  });

  test("only treasure earns a toast when fishing", () => {
    const at = { x: 0, y: 0, z: 0 };
    expect(eventFeedback({ type: "fishingCaught", items: [{ itemId: "raw_fish", count: 1 }], ...at }, null)).toEqual({});
    expect(eventFeedback({ type: "fishingCaught", items: [{ itemId: "emerald", count: 1 }], ...at }, null).toast).toBe("Reeled in treasure: Emerald!");
  });

  // One trip raises both events online; two toasts would replace each other.
  test("a trip through a portal is announced once, alone or online", () => {
    const travel: AttributedGameEvent = { type: "dimensionTravel", target: "nether", anchor: { x: 0, y: 0, z: 0 } };
    const arrived: AttributedGameEvent = { type: "playerDimension", playerId: "me", dimension: "nether" };
    const announced = { toast: "Entering the Nether…", toastMs: 2000 };
    expect(eventFeedback(travel, null)).toEqual(announced);
    expect(eventFeedback(travel, friendly)).toEqual({});
    expect(eventFeedback(arrived, friendly)).toEqual(announced);
  });

  test("a friend's trip is told by name", () => {
    const toast = (dimension: "nether" | "overworld") => eventFeedback({ type: "playerDimension", playerId: "friend", dimension }, friendly).toast;
    expect(toast("nether")).toBe("Robin entered the Nether");
    expect(toast("overworld")).toBe("Robin returned to the Overworld");
  });

  test("everything else is left to the renderer and the audio", () => {
    expect(eventFeedback({ type: "jumped" }, null)).toEqual({});
  });
});
