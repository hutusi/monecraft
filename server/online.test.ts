import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { BlockId } from "@/lib/world";
import { CHEST_SLOTS, EYE_HEIGHT, MAX_OXYGEN } from "@/lib/game/config";
import { CONTAINER_SLOT_BASE } from "@/lib/game/engine/commands";
import { EVENT_SCOPE } from "@/lib/game/engine/eventScope";
import { startRaid } from "@/lib/game/engine/systems/raid";
import { pushMob } from "@/lib/game/engine/systems/spawnDirector";
import { restoreVehicle } from "@/lib/game/engine/systems/vehicles";
import { ARMOR_SLOTS, createEmptySlot, createSlot, ITEM_DEFS } from "@/lib/game/items";
import { createScreenWatch } from "@/lib/game/play/screenWatch";
import { TRADES, tradeProfession } from "@/lib/game/trades";
import type { InventorySlot } from "@/lib/game/types";
import { drainEvents, openOnlineRoom, tickRoom, type OnlinePlayer, type OnlineRoom } from "./testSupport";

/**
 * What only shows with both real halves: real sessions on a real room
 * (testSupport.ts). `here` is a player as their own screen has them, `there` the
 * same player on the server.
 */
setDefaultTimeout(60_000);

let online: OnlineRoom;
afterEach(() => online?.close());

/** Puts `block` in front of the player at eye height, with a clear line to it, and faces them at it. */
async function standBefore(player: OnlinePlayer, block: BlockId): Promise<number> {
  const { state } = online.room.engine;
  const { x, y, z } = player.there.position;
  const [bx, by, bz] = [Math.floor(x), Math.floor(y + EYE_HEIGHT), Math.floor(z)];
  for (const dy of [-1, 0]) for (const dz of [0, -1, -2]) state.blockChanges.set(bx, by + dy, bz + dz, BlockId.Air);
  state.blockChanges.set(bx, by, bz - 2, block);
  await online.exchange();
  face(player);
  return state.world.index(bx, by, bz - 2);
}

function face(player: OnlinePlayer): void {
  player.here.yaw = 0; // looking down -Z
  player.here.pitch = 0;
}

/** Their inventory with these in its first slots. */
const holding = (player: OnlinePlayer, ...slots: InventorySlot[]) => [...slots, ...player.there.inventory.slice(slots.length)];

/** Right-click whatever they face, empty-handed. */
async function rightClick(player: OnlinePlayer): Promise<void> {
  player.session.dispatch({ type: "placeBlock" });
  await online.exchange();
}

/** What their HUD shows once their next frame is drawn. */
function screenOf(player: OnlinePlayer) {
  player.session.engine.step(0);
  return player.session.engine.getSnapshot();
}

const press = (player: OnlinePlayer) => player.session.dispatch({ type: "toggleInventory" }); // the inventory key

function expectNothingOpen(player: OnlinePlayer): void {
  for (const side of [player.here, player.there]) {
    expect(side).toMatchObject({ inventoryOpen: false, craftingStation: null, activeVillagerProfession: null, openContainerIndex: null });
  }
}

/** The proof that they aren't stuck: the server lets them swing. */
async function expectCanAct(player: OnlinePlayer): Promise<void> {
  online.room.engine.consumeEvents();
  let swung = false;
  const engine = online.room.engine as unknown as { emit(event: { type: string }, actor?: string): void };
  const emit = engine.emit;
  engine.emit = (event, actor) => {
    if (event.type === "attackSwung") swung = true;
    emit(event, actor);
  };
  player.session.dispatch({ type: "attack" });
  await online.exchange();
  engine.emit = emit;
  expect(swung).toBe(true);
}

describe("chests online", () => {
  test("a chest opens with what is in it, and closing it lets go", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const chest = await standBefore(alice, BlockId.Chest);
    const slots = Array.from({ length: CHEST_SLOTS }, () => createEmptySlot());
    slots[3] = createSlot("emerald", 5);
    online.room.engine.state.containers.set(chest, slots);

    await rightClick(alice);
    expect(alice.here).toMatchObject({ inventoryOpen: true, openContainerIndex: chest, craftingStation: null });
    const shown = screenOf(alice).container!;
    expect(shown).toHaveLength(CHEST_SLOTS); // not padded to the size of an inventory
    expect(shown[3]).toMatchObject({ id: "emerald", count: 5 });

    press(alice);
    await online.exchange();
    expectNothingOpen(alice);
    await expectCanAct(alice);
  });

  test("an empty chest opens too", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Chest);
    await rightClick(alice);
    expect(screenOf(alice).container).toHaveLength(CHEST_SLOTS);
  });

  test("two players in one chest see each other's moves", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    const chest = await standBefore(alice, BlockId.Chest);
    face(bob);
    bob.there.position.copy(alice.there.position);
    bob.here.position.copy(alice.there.position);
    alice.there.inventory = holding(alice, createSlot("emerald", 5));
    await rightClick(alice);
    await rightClick(bob);
    expect(bob.here.openContainerIndex).toBe(chest);

    alice.session.dispatch({ type: "moveStack", from: 0, to: CONTAINER_SLOT_BASE + 7 });
    await online.exchange();
    for (const player of [alice, bob]) expect(screenOf(player).container![7]).toMatchObject({ id: "emerald", count: 5 });
    expect(alice.here.inventory[0].id).toBeNull();

    const free = bob.here.inventory.findIndex((slot) => slot.id === null);
    bob.session.dispatch({ type: "moveStack", from: CONTAINER_SLOT_BASE + 7, to: free });
    await online.exchange();
    expect(bob.here.inventory[free]).toMatchObject({ id: "emerald", count: 5 });
    for (const player of [alice, bob]) expect(screenOf(player).container![7].id).toBeNull();
  });

  test("closing a chest and opening it again before the server's next tick still shows it", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const chest = await standBefore(alice, BlockId.Chest);
    await rightClick(alice);
    press(alice);
    await rightClick(alice); // one tick for both
    expect(alice.there.openContainerIndex).toBe(chest);
    expect(alice.here).toMatchObject({ inventoryOpen: true, openContainerIndex: chest });
  });

  test("a chest closed while the server is still announcing it stays closed", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Chest);
    await rightClick(alice);
    // A full delta, as after a stalled connection, says the chest is open and is still on its way…
    (online.room as unknown as { clients: Map<string, { sentSelf: Map<string, unknown> }> }).clients.get("alice")!.sentSelf.clear();
    tickRoom(online.room);
    press(alice); // …when she closes it.
    await online.exchange(2);
    expectNothingOpen(alice);
  });

  test("a chest that is broken or blown up closes for whoever had it open", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Chest);
    await rightClick(alice);
    const { state } = online.room.engine;
    const { x, y, z } = alice.there.position;
    state.blockChanges.set(Math.floor(x), Math.floor(y + EYE_HEIGHT), Math.floor(z) - 2, BlockId.Air);
    await online.exchange();
    expectNothingOpen(alice);
    await expectCanAct(alice);
  });

  test("dying closes the chest, and the player can act once respawned", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Chest);
    await rightClick(alice);
    (online.room.engine as unknown as { damageEnvironmental(p: unknown, n: number): void }).damageEnvironmental(alice.there, 99);
    await online.exchange();
    expect(alice.here.isDead).toBe(true);
    expectNothingOpen(alice);
    alice.session.dispatch({ type: "respawn" });
    await online.exchange(2);
    expect(alice.here.isDead).toBe(false);
    await expectCanAct(alice);
  });

  test("a reconnect with a chest open leaves neither side holding it", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Chest);
    await rightClick(alice);
    // What a rejoin amounts to: a fresh seat, and a full sync to the old replica.
    const slice = online.room.engine.removePlayer("alice");
    online.room.engine.addPlayer({ id: "alice", restore: slice });
    alice.session.dispatch({ type: "respawn" }); // anything to have traffic
    await online.room.handleMessage("alice", { t: "resync" });
    await online.exchange();
    expectNothingOpen(alice);
  });
});

describe("the player's own inventory online", () => {
  test("stays open through ticks and syncs that say nothing is open", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    press(alice);
    await online.room.handleMessage("alice", { t: "resync" }); // the full delta after it carries `panel: null`
    await online.exchange(2);
    expect(alice.here.inventoryOpen).toBe(true);
    expect(alice.there.inventoryOpen).toBe(false); // the server only knows what it opened
  });
});

describe("stations online", () => {
  for (const [name, block, station] of [
    ["furnace", BlockId.Furnace, "furnace"],
    ["brewing stand", BlockId.BrewingStand, "brewing"],
    ["enchanting table", BlockId.EnchantingTable, "enchanting"],
    ["anvil", BlockId.Anvil, "anvil"],
    ["grindstone", BlockId.Grindstone, "grindstone"]
  ] as const) {
    test(`the ${name} opens its panel and closes again`, async () => {
      online = await openOnlineRoom();
      const alice = await online.join("alice", "owner");
      await standBefore(alice, block);
      await rightClick(alice);
      expect(alice.here).toMatchObject({ inventoryOpen: true, craftingStation: station });
      press(alice);
      await online.exchange();
      expectNothingOpen(alice);
      await expectCanAct(alice);
    });
  }

  test("the advancements screen replaces an open station on both sides", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Furnace);
    await rightClick(alice);
    alice.session.dispatch({ type: "toggleAdvancements" });
    await online.exchange();
    expectNothingOpen(alice);
    expect(alice.here.advancementsOpen).toBe(true);
  });

  test("a villager opens with their own trades, and a trade goes through", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Air);
    const { state } = online.room.engine;
    const { x, y, z } = alice.there.position;
    pushMob(state, "villager", false, x, y, z - 2, () => 0.5);
    const villager = state.mobs.at(-1)!;
    const trade = TRADES[0];
    villager.profession = tradeProfession(trade.id)!;
    alice.there.inventory = holding(alice, ...trade.cost.map(({ slotId, count }) => createSlot(slotId, count)));

    alice.session.dispatch({ type: "placeBlock" });
    await online.exchange();
    expect(alice.here).toMatchObject({ inventoryOpen: true, craftingStation: "villager", activeVillagerProfession: villager.profession });
    alice.session.dispatch({ type: "craft", recipeId: trade.id });
    await online.exchange();
    expect(alice.here.inventory.some((slot) => slot.id === trade.result.slotId)).toBe(true);
    press(alice);
    await online.exchange();
    expectNothingOpen(alice);
    await expectCanAct(alice);
  });
});

describe("whose event it is", () => {
  test("opening, dying and respawning are heard by the player they happen to and nobody else", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    await standBefore(alice, BlockId.Chest);
    drainEvents(alice);
    drainEvents(bob);
    await rightClick(alice);
    (online.room.engine as unknown as { damageEnvironmental(p: unknown, n: number): void }).damageEnvironmental(alice.there, 99);
    await online.exchange();
    alice.session.dispatch({ type: "respawn" });
    await online.exchange(2);

    const personal = (player: OnlinePlayer) =>
      drainEvents(player)
        .filter((event) => EVENT_SCOPE[event.type] === "personal")
        .map((event) => `${event.type}@${event.playerId}`);
    expect(personal(alice)).toEqual(expect.arrayContaining(["openedContainer@alice", "died@alice", "respawned@alice"]));
    expect(personal(bob)).toEqual([]);
  });

  test("what happens in the world still reaches everyone", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    await standBefore(alice, BlockId.DoorNorthUpper);
    const { x, y, z } = alice.there.position;
    online.room.engine.state.blockChanges.set(Math.floor(x), Math.floor(y + EYE_HEIGHT) - 1, Math.floor(z) - 2, BlockId.DoorNorthLower);
    drainEvents(bob);
    await rightClick(alice);
    expect(drainEvents(bob)).toContainEqual(expect.objectContaining({ type: "doorToggled", playerId: "alice" }));
  });

  test("a friend's catch is a splash on the water, not a tug on your own rod", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    drainEvents(bob);
    const bobber = alice.there.position.clone().setZ(alice.there.position.z - 2);
    online.room.engine.state.blockChanges.set(Math.floor(bobber.x), Math.floor(bobber.y) - 1, Math.floor(bobber.z), BlockId.Water);
    alice.there.inventory = holding(alice, createSlot("fishing_rod", 1));
    alice.there.selectedSlot = 0;
    alice.there.fishing = { position: bobber, timer: 0, biting: false }; // about to bite
    await online.exchange();
    const fishing = (player: OnlinePlayer) => drainEvents(player).flatMap((event) => (event.type.startsWith("fishing") ? [event.type] : []));
    expect(fishing(alice)).toEqual(["fishingBite", "fishingSplash"]);
    expect(fishing(bob)).toEqual(["fishingSplash"]);
  });

  // Filtering goes by the player id, so a personal event without one would still reach everyone.
  test("the sound of earning XP is only for whoever earned it", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    const { state } = online.room.engine;
    const heard = () => [alice, bob].map((player) => drainEvents(player).filter((event) => event.type === "xpGained").length);
    await online.exchange();
    heard();

    // Alice hit it, but it dies later, of something else.
    pushMob(state, "zombie", true, 40, 60, 40, () => 0.5);
    state.mobs.at(-1)!.lastHitByPlayer = "alice";
    (online.room.engine as unknown as { removeMobAt(index: number): void }).removeMobAt(state.mobs.length - 1);
    await online.exchange();
    expect(heard()).toEqual([1, 0]);

    // Everyone is rewarded for a raid, and hears it once.
    pushMob(state, "villager", false, 40, 60, 40, () => 0.5);
    expect(startRaid(state, 40, 40)).toBe(true);
    state.raid!.wavesSpawned = state.raid!.totalWaves;
    await online.exchange();
    expect(state.raid).toBeNull();
    expect(heard()).toEqual([1, 1]);
  });

  test("every personal event of a busy minute names its player", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const { room } = online;
    const seen: Array<{ type: keyof typeof EVENT_SCOPE; playerId?: string }> = [];
    const engine = room.engine as unknown as { events: typeof seen; damageEnvironmental(p: unknown, n: number): void };
    const drain = room.engine.consumeEvents.bind(room.engine);
    room.engine.consumeEvents = () => {
      const events = drain();
      seen.push(...(events as typeof seen));
      return events;
    };
    alice.there.inventory = holding(alice, createSlot("bread", 3), createSlot("wood", 4));
    alice.there.hunger = 5;
    const run = (command: Parameters<typeof room.engine.dispatch>[0]) => room.engine.dispatch(command, "alice");
    run({ type: "eatFood" });
    run({ type: "craft", recipeId: "planks" });
    run({ type: "attack" });
    engine.damageEnvironmental(alice.there, 1);
    engine.damageEnvironmental(alice.there, 99);
    tickRoom(room, 80); // through the respawn countdown
    const personal = seen.filter((event) => EVENT_SCOPE[event.type] === "personal");
    for (const type of ["ateFood", "attackSwung", "playerHurt", "died", "respawned"] as const) expect(personal.map((event) => event.type)).toContain(type);
    expect(personal.filter((event) => event.playerId === undefined)).toEqual([]);
  });
});

describe("one player's doings leave the others alone", () => {
  test("a respawn takes back only that player's thrown spears", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    const { state } = online.room.engine;
    const spear = (id: number, owner: string) => ({
      id,
      itemId: "stone_spear",
      position: alice.there.position.clone().setY(120),
      velocity: alice.there.velocity.clone(),
      damage: 1,
      age: 0,
      owner,
      stuckTimer: null
    });
    state.thrownSpears = [spear(1, "alice"), spear(2, "bob")];
    alice.there.isDead = true;
    alice.there.respawnTimer = 0;
    tickRoom(online.room);
    expect(state.thrownSpears.map((s) => s.owner)).toEqual([bob.id]);
  });

  test("only its owner can tell a pet to sit", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    await standBefore(alice, BlockId.Air);
    const { state } = online.room.engine;
    const { x, y, z } = alice.there.position;
    pushMob(state, "wolf", false, x, y + 1, z - 2, () => 0.5);
    const wolf = state.mobs.at(-1)!;
    wolf.owner = "alice";
    wolf.faction = "ally";
    bob.there.position.copy(alice.there.position);
    for (const player of [alice, bob]) Object.assign(player.there, { yaw: 0, pitch: 0 });

    online.room.engine.dispatch({ type: "placeBlock" }, "bob");
    expect(wolf.sitting ?? false).toBe(false);
    online.room.engine.dispatch({ type: "placeBlock" }, "alice");
    expect(wolf.sitting).toBe(true);
  });

  test("every worn piece comes off, whatever slot it is in", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    for (const slot of ARMOR_SLOTS) {
      const piece = ITEM_DEFS.find((item) => item.armorSlot === slot)!;
      alice.there.equippedArmor = { ...alice.there.equippedArmor, [slot]: createSlot(piece.id, 1) };
    }
    await online.exchange();
    expect(ARMOR_SLOTS.every((slot) => alice.here.equippedArmor[slot] !== null)).toBe(true);
    for (const slot of ARMOR_SLOTS) alice.session.dispatch({ type: "unequipArmor", slot });
    await online.exchange();
    expect(ARMOR_SLOTS.filter((slot) => alice.here.equippedArmor[slot] !== null)).toEqual([]);
  });
});

describe("the bars online", () => {
  test("the breath bar empties underwater, as it does on the server", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const { state } = online.room.engine;
    const { x, y, z } = alice.there.position;
    state.blockChanges.set(Math.floor(x), Math.floor(y + EYE_HEIGHT), Math.floor(z), BlockId.Water);
    await online.exchange(105); // over 5 seconds, a third of a breath; surfacing then ends on a step too small to send by itself
    expect(alice.there.oxygen).toBeLessThan(7);
    expect(Math.abs(alice.here.oxygen - alice.there.oxygen)).toBeLessThan(0.3);

    state.blockChanges.set(Math.floor(x), Math.floor(y + EYE_HEIGHT), Math.floor(z), BlockId.Air);
    await online.exchange(40);
    expect(alice.there.oxygen).toBe(MAX_OXYGEN);
    expect(alice.here.oxygen).toBe(MAX_OXYGEN); // exactly full, or the bar never hides
  });
});

describe("someone joining between two ticks", () => {
  test("takes no news away from the players already there", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const { state } = online.room.engine;
    pushMob(state, "sheep", false, 40, 60, 40, () => 0.5);
    const mob = state.mobs[state.mobs.length - 1];
    await online.exchange(2);

    // What a command does to the world waits for the next tick to be told…
    const { x, y, z } = alice.there.position;
    restoreVehicle(state, "raft", x + 5, y, z, 1);
    const raft = state.vehicles[state.vehicles.length - 1];
    mob.hp = 1;
    await online.join("bob"); // …and Bob's whole-world sync comes first.
    await online.exchange(2);

    const seen = alice.session.engine.state;
    expect(seen.vehicles.map((vehicle) => vehicle.id)).toContain(raft.id);
    expect(seen.mobs.find((each) => each.id === mob.id)!.hp).toBe(1);
  });
});

describe("a server restart", () => {
  /** A server that has been up for an hour: its ticks, and with them its time, are far ahead of a new one's. */
  async function anHourIn(): Promise<[OnlinePlayer, OnlinePlayer]> {
    online = await openOnlineRoom();
    const players: [OnlinePlayer, OnlinePlayer] = [await online.join("alice", "owner"), await online.join("bob")];
    (online.room as unknown as { tickCount: number }).tickCount = 72_000;
    await online.exchange(3);
    return players;
  }

  test("everyone still sees everyone else move", async () => {
    const [alice, bob] = await anHourIn();
    await online.restart();
    for (const [mover, watcher] of [
      [alice, bob],
      [bob, alice]
    ]) {
      mover.there.position.x += 4;
      await online.exchange(12); // friends are drawn up to 450 ms in the past
      watcher.session.afterFrame(performance.now());
      expect(watcher.session.engine.state.players.get(mover.id)!.position.x).toBeCloseTo(mover.there.position.x, 1);
    }
  });

  // The server rewinds the mobs to the moment the stamp names before it looks for one to hit.
  test("an attack is stamped with the new server's time", async () => {
    const [alice] = await anHourIn();
    const draw = async () => {
      alice.session.afterFrame(performance.now());
      await online.exchange();
    };
    await draw(); // asks for the time
    await draw();
    await online.restart();
    const views: Array<number | undefined> = [];
    const handle = online.room.handleMessage.bind(online.room);
    online.room.handleMessage = (id, message) => {
      if (message.t === "cmd" && message.cmd.type === "attack") views.push(message.view);
      return handle(id, message);
    };
    alice.session.dispatch({ type: "attack" }); // before it has asked the new server
    await draw();
    await draw();
    alice.session.dispatch({ type: "attack" });
    await online.exchange();
    expect(views).toHaveLength(2);
    expect(views[0]).toBeUndefined();
    expect(views[1]).toBeLessThan(5000);
  });
});

describe("catching up after a dropped frame", () => {
  test("a chest that opened meanwhile still frees the cursor", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await standBefore(alice, BlockId.Chest);
    drainEvents(alice);
    let freed = 0;
    const watch = createScreenWatch(() => (freed += 1));
    watch(alice.session.engine.state);
    alice.lineFull = true;
    await rightClick(alice);
    expect(alice.there.openContainerIndex).not.toBeNull();
    alice.lineFull = false;
    await online.exchange(2);
    expect(drainEvents(alice).map((event) => event.type)).not.toContain("openedContainer"); // that news is gone for good
    expect(screenOf(alice).container).toHaveLength(CHEST_SLOTS);
    watch(alice.session.engine.state);
    expect(freed).toBe(1);
  });

  test("a jump goes on where it was", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    await online.exchange();
    alice.here.position.x += 0.3; // a step the server hasn't heard of yet
    alice.here.velocity.y = 5;
    const { x, y } = alice.here.position;
    alice.lineFull = true;
    await online.exchange();
    alice.there.xp = 7;
    alice.lineFull = false;
    await online.exchange(2);
    expect(alice.here.xp).toBe(7); // they did catch up
    expect(alice.here.position).toMatchObject({ x, y });
    expect(alice.here.velocity.y).toBe(5);
  });
});

describe("a whole ride within dropped frames", () => {
  // Their client never heard of it, so nothing tells it to go where they got off.
  for (const blocks of [3, 30]) {
    test(`leaves nobody in two places (${blocks} blocks)`, async () => {
      online = await openOnlineRoom();
      const alice = await online.join("alice", "owner");
      let now = performance.now();
      const draw = async () => {
        alice.session.afterFrame((now += 50)); // says where it has them
        await online.exchange();
      };
      await draw();
      alice.lineFull = true;
      alice.there.mountedVehicleId = 77;
      alice.there.position.x += blocks;
      for (let i = 0; i < 10; i += 1) await draw();
      alice.there.mountedVehicleId = null;
      alice.lineFull = false;
      await draw();
      expect(alice.here.position.x).toBeCloseTo(alice.there.position.x);
    });
  }
});

describe("the end of a game online", () => {
  type Inside = { damageEnvironmental(player: unknown, amount: number): void; removeMobAt(index: number): void };
  const inside = () => online.room.engine as unknown as Inside;
  /** Losing the cursor pauses the game, unless a screen explains why it went. */
  const pausesNow = (player: OnlinePlayer) => {
    player.session.dispatch({ type: "pause" });
    const { state } = player.session.engine;
    const { paused } = state;
    state.paused = false;
    return paused;
  };

  test("beating the boss is everyone's victory, and each closes their own screen", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    const { state } = online.room.engine;
    pushMob(state, "boss", true, 40, 60, 40, () => 0.5);
    state.mobs.at(-1)!.lastHitByPlayer = "alice";
    inside().removeMobAt(state.mobs.length - 1);
    await online.exchange();
    for (const player of [alice, bob]) {
      expect(screenOf(player).victory).toBe(true);
      expect(pausesNow(player)).toBe(false);
    }
    alice.session.dispatch({ type: "dismissVictory" });
    await online.exchange();
    expect([screenOf(alice).victory, screenOf(bob).victory]).toEqual([false, true]);
    expect(pausesNow(alice)).toBe(true);
  });

  test("a player whose frame was dropped just then still gets the victory screen, once", async () => {
    online = await openOnlineRoom();
    const alice = await online.join("alice", "owner");
    const { state } = online.room.engine;
    pushMob(state, "boss", true, 40, 60, 40, () => 0.5);
    alice.lineFull = true;
    inside().removeMobAt(state.mobs.length - 1);
    await online.exchange();
    expect(screenOf(alice).victory).toBe(false); // they can't know yet
    alice.lineFull = false;
    await online.exchange();
    expect(screenOf(alice).victory).toBe(true);
    alice.session.dispatch({ type: "dismissVictory" });
    await online.exchange(3);
    expect(screenOf(alice).victory).toBe(false);
  });

  test("dying in a hardcore world is game over for that player, also after rejoining", async () => {
    online = await openOnlineRoom({ hardcore: true });
    const alice = await online.join("alice", "owner");
    const bob = await online.join("bob");
    await online.exchange();
    press(alice); // their inventory is open when it happens
    inside().damageEnvironmental(alice.there, 99);
    await online.exchange();
    expect(screenOf(alice)).toMatchObject({ gameOver: true, gameMode: "spectator", inventoryOpen: false });
    expect(pausesNow(alice)).toBe(false);
    expect(screenOf(bob)).toMatchObject({ gameOver: false, gameMode: "survival" });

    const again = await online.join("alice", "owner");
    await online.exchange();
    expect(screenOf(again).gameOver).toBe(true);
  });
});
