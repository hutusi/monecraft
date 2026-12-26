import { beforeEach, describe, expect, test } from "bun:test";
import { MAX_OXYGEN } from "@/lib/game/config";
import { createPlayerState } from "@/lib/game/engine/players";
import type { PlayerState } from "@/lib/game/engine/state";
import { createSlot } from "@/lib/game/items";
import { applySelfDelta, buildSelfDelta, type SentSelf } from "./selfDelta";

/** `there` is the player on the server, `here` their client's copy. */
let there: PlayerState;
let here: PlayerState;
let sent: SentSelf;

/** One tick's delta, through JSON as on the wire, taken in by the client. */
function tick() {
  const delta = buildSelfDelta(there, sent);
  if (delta) applySelfDelta(here, JSON.parse(JSON.stringify(delta)));
  return delta;
}

beforeEach(() => {
  const player = () => createPlayerState("alice", { x: 8, y: 60, z: 8 }, { gameMode: "survival", gameOver: false });
  [there, here, sent] = [player(), player(), new Map()];
  tick();
});

describe("the self delta", () => {
  test("every field reaches the client, once", () => {
    there.inventory = [createSlot("emerald", 5), ...there.inventory.slice(1)];
    there.equippedArmor = { ...there.equippedArmor };
    there.selectedSlot = 4;
    there.hearts = 7;
    there.hunger = 11;
    there.oxygen = 5;
    there.xp = 42;
    there.isDead = true;
    there.gameOver = true;
    there.respawnTimer = 3;
    there.gameMode = "adventure";
    there.sleeping = true;
    there.effects.set("poison", 6);
    there.advancements.add("first_block");
    there.stats.set("blocks_mined", 9);
    there.craftingStation = "villager";
    there.activeVillagerProfession = "farmer";
    there.mountedVehicleId = 3;
    there.position.set(20, 61, 20);
    const delta = tick()!;

    // SELF_FIELDS is exhaustive by type; this keeps the list above exhaustive too.
    expect(Object.keys(delta).sort()).toEqual([...sent.keys(), "x", "y", "z"].sort());
    const same = [
      "selectedSlot",
      "hearts",
      "hunger",
      "oxygen",
      "xp",
      "isDead",
      "gameOver",
      "respawnTimer",
      "gameMode",
      "sleeping",
      "effects",
      "advancements",
      "stats"
    ] as const;
    for (const key of [...same, "craftingStation", "activeVillagerProfession", "mountedVehicleId", "position"] as const) expect(here[key]).toEqual(there[key]);
    expect(here.inventory[0]).toMatchObject({ id: "emerald", count: 5 });

    there.mountedVehicleId = null; // a rider's position travels every tick
    tick();
    expect(buildSelfDelta(there, sent)).toBeNull();
  });

  test("a drain too slow to send at once adds up until it is sent", () => {
    for (let i = 0; i < 100; i += 1) {
      there.oxygen -= 0.03;
      tick();
      expect(Math.abs(here.oxygen - there.oxygen)).toBeLessThan(0.3);
    }
    there.oxygen = MAX_OXYGEN - 0.1;
    tick();
    there.oxygen = MAX_OXYGEN;
    tick();
    expect(here.oxygen).toBe(MAX_OXYGEN);
  });

  test("a forgotten field is stated again, unchanged or not", () => {
    sent.delete("panel");
    expect(tick()).toEqual({ panel: null });
    sent.clear();
    expect(Object.keys(tick()!)).toContain("inventorySlots");
  });

  test("a closed panel closes only what the server opened", () => {
    here.inventoryOpen = true; // their own inventory key, which the server never hears of
    sent.delete("panel");
    tick();
    expect(here.inventoryOpen).toBe(true);
  });

  test("stats the client counts itself neither travel nor get overwritten", () => {
    here.stats.set("play_time", 50);
    there.stats.set("play_time", 10);
    expect(tick()).toBeNull();
    there.stats.set("mobs_killed", 1);
    tick();
    expect(here.stats.get("play_time")).toBe(50);
  });

  test("a rider's position travels while mounted and on the tick they get off, then stops", () => {
    there.mountedVehicleId = 3;
    expect(tick()).toMatchObject({ mountedVehicleId: 3, x: 8, z: 8 });
    there.position.x = 9;
    expect(tick()).toEqual({ x: 9, y: 60, z: 8 });
    there.mountedVehicleId = null;
    expect(tick()).toMatchObject({ mountedVehicleId: null, x: 9 });
    there.position.x = 10; // on foot again: their own client moves them
    expect(tick()).toBeNull();
  });

  test("on foot, being told everything again moves nobody", () => {
    tick();
    here.position.set(8.3, 61, 8);
    here.velocity.y = 5;
    sent.clear();
    tick();
    expect(here.position).toMatchObject({ x: 8.3, y: 61, z: 8 });
    expect(here.velocity.y).toBe(5);
  });

  test("a rider who got off in a lost frame still lands where the server put them", () => {
    there.mountedVehicleId = 3;
    tick();
    there.mountedVehicleId = null;
    there.position.x = 9;
    sent.clear();
    tick();
    expect(here).toMatchObject({ mountedVehicleId: null, position: { x: 9 } });
  });

  test("a game mode this client doesn't know is ignored", () => {
    applySelfDelta(here, { gameMode: "a_mode_from_the_future" });
    expect(here.gameMode).toBe("survival");
  });
});
