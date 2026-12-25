import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import { BlockId } from "@/lib/world";
import { CHEST_SLOTS, EYE_HEIGHT, PORTAL_DWELL_SECONDS, SPAWNER_INTERVAL_SECONDS } from "@/lib/game/config";
import { applyEnchant } from "@/lib/game/enchantments";
import { createEmptySlot, createSlot } from "@/lib/game/items";
import { CONTAINER_SLOT_BASE, type Command } from "@/lib/game/engine/commands";
import { EVENT_SCOPE } from "@/lib/game/engine/eventScope";
import { GameEngine, type GameEngineOptions } from "@/lib/game/engine/GameEngine";
import { mustGetPlayer } from "@/lib/game/engine/players";
import type { FrameInput, GameEvent, MobState, PlayerId, PlayerState } from "@/lib/game/engine/state";
import { seedRedstoneCells } from "@/lib/game/engine/systems/redstone";
import { addEffect } from "@/lib/game/engine/systems/statusEffects";
import { frameInput } from "@/lib/game/engine/testSupport";
import type { MobKind } from "@/lib/game/types";

/**
 * The refactoring safety net: seeded engines play a scripted session, and each
 * stage pins a digest of the save, the HUD snapshot, how often that snapshot
 * changed, and every event emitted.
 * Moving engine code around must not change a digest; a deliberate behavior
 * change re-baselines the stages it touches (policy in docs/testing.md).
 */

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Key order is not behavior, so keys are sorted. The engine's Math.sin/hypot
 * may differ in the last bit between platforms, so numbers are rounded.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "number") return Math.round(v * 1000) / 1000 + 0;
    if (v instanceof Map || v instanceof Set) return [...v];
    if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));
    return v;
  });
}

const GOLDEN: Record<string, string> = {
  "arrive in the nether": "4ce544515a1794ac",
  boot: "640411818405523a",
  bow: "0ee53f9c83c103c5",
  "breed sheep": "eeac2f9f01b97bae",
  buckets: "eea17fe3c5903a27",
  "button and plate": "bdd66a9b50771a31",
  chest: "6291c506d3b5548c",
  "click on a chest": "e7726fca08bdb5cb",
  "click on a raft": "058673f55afb7644",
  "click on a villager": "42e68c29c6bb6fea",
  "click on a wild cat": "fcac1c5d5c856471",
  "click on an own pet": "683a0eadc187939b",
  "craft, sort and dress": "5bcc5e5ed8f3fbb3",
  "defeat the boss": "9aa035699d4d37e7",
  difficulty: "c7af4c063297ca99",
  door: "0bfa06a45b591214",
  "eat and drink": "21841504d0968361",
  "enchant and anvil": "78593273d5bcc03e",
  "everything asleep": "b60cda9185991144",
  "everything dead": "20a0c5f412b54eea",
  "everything in a panel": "c0e6b3cad72fa18a",
  "everything in adventure": "db68ac9dc8a72b89",
  "everything in creative": "602837a370470724",
  "everything in spectator": "d9d8947deee753ce",
  "everything in survival": "c32202e01d2ebde7",
  "everything, free to act": "2b22b5fe34806281",
  "fall, then die at an open chest": "5a585c7456e34481",
  farm: "ad3913f2b76d3834",
  fish: "95a2c49369fcc246",
  "full and looted chests": "ef7e68655ec7f6cc",
  grindstone: "0309c82095cd4017",
  "hardcore boot": "c97356cba2d9a391",
  "hardcore death": "0038027682e4d5b4",
  "lever, lamp and tnt": "37e401d7667270a2",
  "mine and place": "244580f3a4ef75b8",
  minecart: "a45ddc96c776717a",
  "modes, debug and pause": "2ed396d75364984d",
  "nether boot": "aff6d74f37f25ea7",
  "nether death and respawn": "95a1f54e3bb82cd3",
  "nether play": "5650f2468ec343ef",
  "play on": "4fb61d8ac428766c",
  portal: "6592d6282cc3339d",
  raft: "5a7403d08cb44732",
  raidLost: "508ce2133fa63498",
  raidWon: "4d62c55d11a27961",
  reload: "9138172b6d86e835",
  "rescued from below the world": "1311afaa8eade2c2",
  "respawn at the bed": "31cde69f0ba66015",
  "return home": "082ca901e5340be9",
  "server death and respawn": "b79c96a09ea810b8",
  "server joins": "be80a4748345ec96",
  "server leaves and rejoins": "0bc563fdd603c272",
  "server poses and a hard landing": "a2f7abd73042e01c",
  "server shares a chest": "66f5bfa04bc1543f",
  sleep: "7091394815c539db",
  spawner: "b351a0634dcadcca",
  "spear, then a creeper": "cab6db01c962ac4b",
  "station 26": "1a4f2ae814fcfa49",
  "station 51": "b968c14d45f80211",
  "station 52": "9b62cf41d6b3ee4d",
  "station 53": "99b1ba7286104611",
  "station 54": "35562f3a3408ad1f",
  "summon the boss": "0d634578a8cc1964",
  sword: "0b306abc028c6d25",
  "tame and sit a wolf": "c61db48774f5ed6f",
  trade: "d582b3d9eb412eac",
  "walk the terrain at dawn": "d87d0e1d481c04b3",
  "chest open": "1384b32e584d4557",
  "treasure found": "aad5f0533b22906b",
  "treasure map": "da0c08000a590f16"
};

/** The middle of a world small enough to boot in under 100 ms and big enough to hold land and villages. */
const SIZE = 128;
const X = SIZE / 2;
const Z = SIZE / 2;

class Session {
  readonly digests: Record<string, string> = {};
  readonly commands = new Set<string>();
  readonly events = new Set<string>();
  readonly engine: GameEngine;
  floor = 0;
  /** What happened, stamped with the tick it happened on: order between systems is behavior too. */
  private log: Array<{ tick: number; event: GameEvent }> = [];
  private tick = 0;
  /** How often the HUD would have re-rendered: the snapshot must keep its identity while nothing visible changes. */
  private renders = 0;
  private nextMob = 9000;

  constructor(options: GameEngineOptions = {}) {
    this.engine = new GameEngine({ seed: 1337, rng: mulberry32(42), worldSize: { x: SIZE, y: 150, z: SIZE }, ...options });
    this.engine.subscribe(() => (this.renders += 1));
  }

  get player(): PlayerState {
    return this.engine.state.player;
  }

  /** A cleared stone room, so each stage meets the blocks and mobs it sets up and not the terrain's. */
  room(floor = this.engine.state.world.highestSolidY(X, Z)): void {
    this.floor = floor;
    for (let x = X - 9; x <= X + 9; x += 1) {
      for (let z = Z - 9; z <= Z + 9; z += 1) {
        for (let y = floor - 2; y <= floor; y += 1) this.block(x, y, z, BlockId.Stone);
        for (let y = floor + 1; y <= floor + 12; y += 1) this.block(x, y, z, BlockId.Air);
      }
    }
    this.stand();
  }

  block(x: number, y: number, z: number, id: BlockId): void {
    if (this.engine.state.world.get(x, y, z) !== id) this.engine.state.blockChanges.set(x, y, z, id);
  }

  stand(playerId?: PlayerId): void {
    const player = playerId ? mustGetPlayer(this.engine.state, playerId) : this.player;
    player.position.set(X + 0.5, this.floor + 1, Z + 0.5);
    player.velocity.set(0, 0, 0);
    this.look(0, 0, playerId);
  }

  /** Yaw 0 faces -Z: the cell two blocks ahead at eye height is where `front` puts things. */
  look(yaw: number, pitch: number, playerId?: PlayerId): void {
    const player = playerId ? mustGetPlayer(this.engine.state, playerId) : this.player;
    this.engine.applyLook(yaw - player.yaw, pitch - player.pitch, playerId);
  }

  front(id: BlockId): number {
    this.block(X, this.floor + 2, Z - 1, BlockId.Air);
    this.block(X, this.floor + 2, Z - 2, id);
    return this.engine.state.world.index(X, this.floor + 2, Z - 2);
  }

  hold(itemId: string, count = 1, slot = 0): void {
    this.player.inventory = this.player.inventory.map((s, i) => (i === slot ? createSlot(itemId, count) : s));
    this.act({ type: "selectSlot", index: slot });
  }

  act(command: Command, playerId?: PlayerId): void {
    this.commands.add(command.type);
    this.engine.dispatch(command, playerId);
    this.collect();
  }

  step(dt: number, frame?: FrameInput): void {
    this.engine.step(dt, frame);
    this.tick += 1;
    this.collect();
  }

  private collect(): void {
    for (const event of this.engine.consumeEvents()) {
      this.events.add(event.type);
      this.log.push({ tick: this.tick, event });
    }
  }

  click(itemId?: string, count = 1): void {
    if (itemId) this.hold(itemId, count);
    this.act({ type: "placeBlock" });
  }

  run(seconds: number, frame = frameInput(), dt = 1 / 60): void {
    for (let i = 0; i < Math.round(seconds / dt); i += 1) this.step(dt, frame);
  }

  mob(kind: MobKind, ahead: number, overrides: Partial<MobState> = {}): MobState {
    const mob: MobState = {
      id: (this.nextMob += 1),
      kind,
      hostile: false,
      faction: "wild",
      targetId: null,
      retargetTimer: 0,
      hp: 20,
      position: new THREE.Vector3(X + 0.5, this.floor + 1 + EYE_HEIGHT - 0.6, Z + 0.5 - ahead),
      direction: new THREE.Vector3(1, 0, 0),
      yaw: 0,
      turnTimer: 5,
      speed: 0,
      moveSpeed: 0,
      detectRange: 0,
      attackDamage: 0,
      attackCooldown: 1,
      attackTimer: 0,
      halfHeight: 0.6,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer: 0,
      ...overrides
    };
    this.engine.state.mobs.push(mob);
    return mob;
  }

  /** Death by zombie, down whichever path the engine owns: hurt, die, drop out of panels, respawn. */
  slay(player: PlayerState): void {
    this.engine.state.mobs = [];
    this.mob("zombie", 0, {
      hostile: true,
      faction: "hostile",
      detectRange: 20,
      attackDamage: 400,
      position: player.position.clone().add(new THREE.Vector3(0.8, 0.6, 0))
    });
  }

  /** Midday with nothing hostile about, for the stages that aren't about fighting. */
  calm(): void {
    this.engine.state.mobs = this.engine.state.mobs.filter((mob) => !mob.hostile);
    this.engine.state.dayClock = 60;
  }

  mark(stage: string): void {
    this.collect();
    const snapshot = { ...this.engine.getSnapshot(), api: null }; // the api is the engine itself
    const seen = canonical({ save: this.engine.serialize(), snapshot, renders: this.renders, log: this.log });
    this.log = [];
    this.renders = 0;
    this.digests[stage] = new Bun.CryptoHasher("sha256").update(seen).digest("hex").slice(0, 16);
  }
}

function playSurvival(): Session {
  const s = new Session();
  const { state } = s.engine;
  s.mark("boot");

  s.run(2);
  s.run(1.5, frameInput({ keys: ["KeyW"] }));
  s.run(1.5, frameInput({ keys: ["KeyW", "Space"], sprint: true }));
  s.run(1, frameInput({ keys: ["KeyA", "KeyC"] }));
  s.run(1, frameInput({ keys: ["KeyS", "KeyD"] }));
  s.mark("walk the terrain at dawn");

  s.room();
  s.calm();
  s.front(BlockId.Stone);
  s.hold("stone_pickaxe");
  s.run(4, frameInput({ mineHeld: true }));
  s.stand();
  s.front(BlockId.Stone);
  s.click("dirt", 5);
  s.click("torch", 2);
  s.front(BlockId.Air);
  s.act({ type: "unstuck" });
  s.stand();
  s.mark("mine and place");

  s.hold("wood", 20);
  s.act({ type: "craft", recipeId: "planks" });
  s.act({ type: "craft", recipeId: "charcoal" }); // refused: no furnace open
  s.act({ type: "craft", recipeId: "furnace" });
  s.act({ type: "toggleInventory" });
  s.act({ type: "swapSlots", from: 0, to: 5 });
  s.act({ type: "moveStack", from: 5, to: 20 });
  s.act({ type: "toggleInventory" });
  for (const armor of ["helmet", "face_mask", "neck_protection", "chestplate", "leggings", "boots"] as const) {
    s.hold(armor);
    s.act({ type: "toggleEquipArmor", index: 0 });
  }
  s.act({ type: "unequipArmor", slot: "face_mask" });
  s.act({ type: "toggleAdvancements" });
  s.act({ type: "toggleAdvancements" });
  s.mark("craft, sort and dress");

  for (const station of [BlockId.Furnace, BlockId.BrewingStand, BlockId.EnchantingTable, BlockId.Anvil, BlockId.Grindstone]) {
    s.front(station);
    s.hold("wood", 3);
    s.act({ type: "placeBlock" });
    s.act({ type: "craft", recipeId: "charcoal" });
    s.mark(`station ${station}`);
    s.act({ type: "closePanels" });
  }
  const chest = s.front(BlockId.Chest);
  s.click("dirt", 9);
  s.act({ type: "moveStack", from: 0, to: CONTAINER_SLOT_BASE + 3 });
  s.act({ type: "swapSlots", from: 1, to: CONTAINER_SLOT_BASE });
  expect(state.containers.get(chest)?.[3].id).toBe("dirt");
  s.mark("chest open");
  s.act({ type: "pause" }); // refused: the panel owns this Escape
  s.act({ type: "closePanels" });
  s.mark("chest");

  s.player.xp = 5000;
  s.front(BlockId.EnchantingTable);
  s.click("stone_sword");
  s.act({ type: "enchant", enchant: "sharpness" });
  s.act({ type: "closePanels" });
  s.front(BlockId.Anvil);
  s.act({ type: "placeBlock" });
  s.act({ type: "anvilRename", name: "Bee" });
  s.player.inventory = s.player.inventory.map((slot, i) =>
    i === 0
      ? { ...slot, durability: 9 }
      : i === 1
        ? applyEnchant({ ...createSlot("stone_sword", 1), durability: 20 }, "looting")
        : i === 2
          ? createSlot("cobble", 4)
          : slot
  );
  s.act({ type: "anvilRepair" });
  s.act({ type: "anvilCombine" });
  s.act({ type: "closePanels" });
  s.mark("enchant and anvil");
  s.front(BlockId.Grindstone);
  s.act({ type: "placeBlock" });
  s.act({ type: "grindstoneStrip" });
  s.act({ type: "closePanels" });
  s.front(BlockId.Air);
  s.mark("grindstone");

  s.player.hunger = 8;
  for (const food of ["bread", "rotten_flesh", "rotten_flesh", "rotten_flesh", "cooked_beef"]) {
    s.hold(food, 2);
    s.act({ type: "eatFood" });
  }
  s.player.hearts = 12;
  for (const potion of ["speed", "strength", "regeneration", "fire_resistance", "water_breathing", "haste", "resistance", "jump_boost"]) {
    s.hold(`potion_${potion}`);
    s.act({ type: "drinkPotion" });
  }
  s.run(3, frameInput({ keys: ["KeyW", "Space"] }));
  s.mark("eat and drink");
  s.player.effects.clear();
  addEffect(s.player, "speed", 0.5);
  s.run(1);
  s.stand();

  const ground = { x: X, y: s.floor, z: Z - 2 };
  const atGround = Math.atan2(-(EYE_HEIGHT + 0.1), 2);
  s.block(ground.x, ground.y, ground.z, BlockId.Grass);
  s.look(0, atGround);
  s.click("wood_hoe");
  s.click("seeds", 3);
  s.click("bone_meal", 3);
  s.mark("farm");
  s.block(ground.x, ground.y + 1, ground.z, BlockId.Air);
  s.block(ground.x, ground.y, ground.z, BlockId.Grass);
  s.click("sapling", 1);
  s.click("bone_meal", 5);
  s.block(ground.x, ground.y + 1, ground.z, BlockId.Air);
  s.block(ground.x, ground.y, ground.z, BlockId.Water);
  s.click("bucket");
  s.block(ground.x, ground.y, ground.z, BlockId.Stone);
  s.click("water_bucket");
  s.room(s.floor);
  s.front(BlockId.Lava);
  s.click("bucket");
  s.look(0, atGround);
  s.click("lava_bucket");
  s.look(0, 0);
  s.front(BlockId.Lava);
  s.click("water_bucket");
  s.mark("buckets");
  s.room(s.floor);

  s.look(0, atGround);
  s.click("door", 1);
  s.look(0, 0);
  s.act({ type: "placeBlock" });
  s.mark("door");
  s.room(s.floor);
  const atFloorItem = Math.atan2(-(EYE_HEIGHT - 0.4), 2);
  s.look(0, atGround);
  s.click("lever");
  s.block(X + 1, s.floor + 1, Z - 2, BlockId.RedstoneLamp);
  s.block(X - 1, s.floor + 1, Z - 2, BlockId.Tnt);
  seedRedstoneCells(state);
  s.look(0, atFloorItem);
  s.act({ type: "placeBlock" });
  s.run(6);
  s.mark("lever, lamp and tnt");
  s.room(s.floor);
  s.player.hearts = 20;
  s.look(0, atGround);
  s.click("stone_button");
  s.look(0, atFloorItem);
  s.act({ type: "placeBlock" });
  s.run(2);
  s.look(0, atGround);
  s.block(X, s.floor + 1, Z - 2, BlockId.Air);
  s.click("pressure_plate");
  s.player.position.z -= 2;
  s.run(0.5);
  s.stand();
  s.run(1);
  s.mark("button and plate");
  s.room(s.floor);
  s.player.hearts = 20;
  s.player.isDead = false;

  for (let x = X - 3; x <= X + 3; x += 1) for (let z = Z - 7; z <= Z - 2; z += 1) s.block(x, s.floor, z, BlockId.Water);
  s.look(0, -0.45);
  s.click("fishing_rod");
  s.run(1);
  s.act({ type: "placeBlock" }); // reel in empty
  s.act({ type: "placeBlock" });
  for (let i = 0; i < 60 * 40 && !state.player.fishing?.biting; i += 1) s.run(1 / 60);
  s.act({ type: "placeBlock" });
  s.mark("fish");
  s.click("raft");
  s.act({ type: "placeBlock" });
  s.run(2, frameInput({ keys: ["KeyW"] }));
  s.run(0.5, frameInput({ keys: ["KeyC"] }));
  s.mark("raft");
  s.room(s.floor);
  for (let x = X - 6; x <= X + 6; x += 1) s.block(x, s.floor + 1, Z - 2, BlockId.Rail);
  for (const x of [X - 2, X + 2]) s.block(x, s.floor + 1, Z - 2, BlockId.DetectorRail);
  seedRedstoneCells(state);
  s.look(0, atFloorItem);
  s.click("minecart");
  s.act({ type: "placeBlock" });
  s.run(1.5, frameInput({ keys: ["KeyW"] }));
  s.run(0.5, frameInput({ keys: ["KeyC"] }));
  s.mark("minecart");
  s.run(2);
  state.vehicles = [];
  s.player.mountedVehicleId = null;
  s.room(s.floor);
  s.click("raft"); // refused: no water
  const full = s.front(BlockId.Chest);
  s.act({ type: "placeBlock" });
  s.act({ type: "closePanels" });
  state.containers.set(
    full,
    Array.from({ length: CHEST_SLOTS }, () => createSlot("stone", 64))
  );
  s.player.inventory = s.player.inventory.map(() => createSlot("dirt", 64));
  s.run(8, frameInput({ mineHeld: true })); // refused: its contents have nowhere to go
  s.player.inventory = s.player.inventory.map(() => createEmptySlot());
  for (const sites of [state.dungeonChestIndices, state.shipwreckChestIndices, state.buriedTreasureChestIndices, state.fortressChestIndices]) {
    s.front(BlockId.Air);
    state.lootedWorldgenChests.clear();
    state.containers.clear();
    sites.add(s.front(BlockId.Chest));
    s.act({ type: "placeBlock" });
    s.act({ type: "closePanels" });
    sites.delete(full);
  }
  s.mark("full and looted chests");
  s.room(s.floor);
  state.mobs = [];
  s.calm();

  s.mob("wolf", 2);
  s.hold("bone", 20);
  for (let i = 0; i < 12; i += 1) s.act({ type: "placeBlock" });
  s.hold("dirt", 1);
  s.act({ type: "placeBlock" });
  s.mark("tame and sit a wolf");
  state.mobs = [];
  s.mob("sheep", 2);
  s.click("wheat", 2);
  s.mob("sheep", 1.4);
  s.click("wheat", 2);
  s.run(4);
  s.mark("breed sheep");
  state.mobs = [];
  s.mob("villager", 2, { faction: "villager", profession: "farmer" });
  s.click("wheat", 12);
  s.act({ type: "craft", recipeId: "trade_wheat" });
  s.hold("coal", 12);
  s.act({ type: "craft", recipeId: "trade_coal" }); // refused: not a farmer's trade
  s.act({ type: "closePanels" });
  s.mark("trade");
  state.mobs = [];

  const zombie = { hostile: true, faction: "hostile", speed: 1.5, detectRange: 20, attackDamage: 2 } as const;
  s.mob("zombie", 2, { ...zombie, hp: 9 });
  s.hold("stone_sword");
  for (let i = 0; i < 6; i += 1) {
    s.act({ type: "attack" });
    s.run(0.3);
  }
  s.mark("sword");
  s.stand();
  s.mob("skeleton", 6, { ...zombie, kind: "skeleton", hp: 12 });
  s.mob("cow", 2);
  s.hold("arrow", 12, 1);
  s.hold("bow");
  for (let i = 0; i < 4; i += 1) {
    s.act({ type: "attack" });
    s.run(1);
  }
  s.mark("bow");
  s.stand();
  s.mob("zombie", 5, { ...zombie, hp: 30 });
  s.click("stone_spear");
  s.run(1.5);
  s.mob("creeper", 4, { ...zombie, kind: "creeper", hp: 20 });
  s.run(5);
  s.mark("spear, then a creeper");

  s.room(s.floor);
  s.player.hearts = 20;
  s.player.isDead = false;
  state.mobs = [];
  s.click("boss_summoner", 2);
  s.act({ type: "placeBlock" }); // refused: one already walks
  s.run(0.5);
  s.mark("summon the boss");
  s.stand();
  const boss = state.mobs.find((mob) => mob.kind === "boss")!;
  boss.hp = 1;
  boss.position.set(X + 0.5, s.floor + 1 + boss.halfHeight, Z - 1.5);
  s.hold("diamond_sword");
  s.act({ type: "attack" });
  expect(state.victory).toBe(true);
  s.act({ type: "dismissVictory" });
  s.mark("defeat the boss");

  state.mobs = [];
  s.player.hearts = 20;
  state.villageSites.push({ x: X, z: Z });
  for (const result of ["raidWon", "raidLost"]) {
    s.calm();
    state.mobs = [];
    s.mob("villager", -5, { faction: "villager", profession: "cleric" });
    s.click("ominous_horn", 2);
    s.act({ type: "placeBlock" }); // refused: already under way
    for (let i = 0; i < 60 && state.raid; i += 1) {
      s.run(0.5);
      s.player.hearts = 20;
      state.mobs = state.mobs.filter((mob) => (result === "raidWon" ? mob.kind !== "raider" : mob.kind !== "villager"));
    }
    s.mark(result);
  }
  state.mobs = [];
  state.dungeonSpawnerIndices.add(s.front(BlockId.Spawner));
  s.run(SPAWNER_INTERVAL_SECONDS + 1);
  state.dungeonSpawnerIndices.clear();
  s.mark("spawner");
  s.act({ type: "setDifficulty", difficulty: "peaceful" });
  s.run(1);
  s.act({ type: "setDifficulty", difficulty: "hard" });
  s.mark("difficulty");

  s.player.hearts = 20;
  s.player.isDead = false;
  s.stand();
  s.act({ type: "setGameMode", mode: "creative" });
  s.act({ type: "creativeGiveItem", itemId: "obsidian" });
  s.act({ type: "toggleFlight" });
  s.run(1, frameInput({ keys: ["Space", "KeyW"] }));
  s.act({ type: "setGameMode", mode: "spectator" });
  s.run(1, frameInput({ keys: ["KeyC"] }));
  s.act({ type: "setGameMode", mode: "adventure" });
  s.run(0.5);
  s.act({ type: "setGameMode", mode: "survival" });
  s.act({ type: "toggleDebug" });
  s.run(0.5);
  s.act({ type: "toggleDebug" });
  s.act({ type: "toggleCameraView" });
  s.act({ type: "pause" });
  s.run(0.5, frameInput({ keys: ["KeyW"] }));
  s.act({ type: "resume" });
  s.mark("modes, debug and pause");

  s.room(s.floor);
  s.front(BlockId.Bed);
  s.calm();
  s.act({ type: "placeBlock" }); // refused: daylight
  state.dayClock = 200;
  s.run(0.05);
  state.mobs = [];
  s.act({ type: "placeBlock" });
  s.act({ type: "wakeUp" }); // too late: the fade has begun
  s.run(3);
  s.mark("sleep");
  s.front(BlockId.Chest);
  s.click("dirt", 1);
  s.player.position.y += 9;
  s.run(2);
  s.act({ type: "closePanels" });
  s.act({ type: "placeBlock" });
  s.slay(s.player);
  s.run(2);
  expect(s.player.isDead).toBe(true);
  s.mark("fall, then die at an open chest");
  s.act({ type: "respawn" });
  s.run(4);
  s.mark("respawn at the bed");
  s.player.position.y = -20;
  s.run(6);
  s.mark("rescued from below the world");
  return s;
}

/** Lights a portal, waits in it, and boots the nether from the save the shell would write. */
function playTravel(): Session[] {
  const s = new Session();
  s.room();
  s.calm();
  const interior = { x: X, y: s.floor + 1, z: Z - 3 };
  for (let x = -1; x <= 2; x += 1)
    for (let y = -1; y <= 3; y += 1) if (x < 0 || x > 1 || y < 0 || y > 2) s.block(interior.x + x, interior.y + y, interior.z, BlockId.Obsidian);
  s.block(interior.x - 1, interior.y, interior.z, BlockId.Air);
  s.look(0, Math.atan2(-(EYE_HEIGHT + 0.1), 3));
  s.click("flint_and_steel"); // refused: a gap in the frame
  s.block(interior.x - 1, interior.y, interior.z, BlockId.Obsidian);
  s.click("flint_and_steel");
  s.player.position.set(X + 1, s.floor + 1, Z - 2.5);
  s.run(PORTAL_DWELL_SECONDS + 1);
  s.mark("portal");
  const there = new Session({ save: s.engine.serializeForTravel("nether", { ...interior }), rng: mulberry32(9) });
  expect(there.engine.state.dimension).toBe("nether");
  there.run(5);
  there.mark("arrive in the nether");
  const back = new Session({ save: there.engine.serializeForTravel("overworld", { ...interior }), rng: mulberry32(11) });
  back.run(1);
  back.mark("return home");
  return [s, there, back];
}

/** One right-click, several things that could claim it: pins which one wins for every held item. */
function playClicks(): Session {
  const s = new Session();
  const { state } = s.engine;
  s.room();
  s.calm();
  state.villageSites.push({ x: X, z: Z });
  const targets: Record<string, () => void> = {
    "a chest": () => undefined,
    "an own pet": () => s.mob("wolf", 1.2, { faction: "ally", owner: s.player.id }),
    "a wild cat": () => s.mob("cat", 1.2),
    "a villager": () => s.mob("villager", 1.2, { faction: "villager", profession: "cleric" }),
    "a raft": () => state.vehicles.push({ id: 77, kind: "raft", position: new THREE.Vector3(X + 0.5, s.floor + 2.4, Z - 0.7), yaw: 0, rider: null })
  };
  const items = ["stone_spear", "bone", "raw_fish", "wheat", "boss_summoner", "ominous_horn", "fishing_rod", "minecart", "flint_and_steel", "wood_hoe", "dirt"];
  for (const [name, setUp] of Object.entries(targets)) {
    for (const item of items) {
      state.mobs = [];
      state.vehicles = [];
      state.thrownSpears = [];
      state.raid = null;
      s.player.mountedVehicleId = null;
      s.player.timers.spearThrowCooldown = 0;
      s.player.fishing = null;
      s.stand();
      s.front(BlockId.Chest);
      setUp();
      s.click(item, 2);
      s.act({ type: "closePanels" });
    }
    s.mark(`click on ${name}`);
  }
  return s;
}

/** Follows a treasure map: the compass appears with it, turns with the player, and goes once the chest is looted. */
function playCompass(): Session {
  const s = new Session();
  const { state } = s.engine;
  s.room();
  s.calm();
  state.treasureSites = [{ x: X + 20, y: s.floor, z: Z - 15, index: 1 }];
  s.hold("treasure_map");
  s.run(1);
  s.run(1, frameInput({ keys: ["KeyW"] }));
  expect(s.engine.getSnapshot().treasure).not.toBeNull();
  s.mark("treasure map");
  state.lootedWorldgenChests.add(1);
  s.run(0.1);
  s.mark("treasure found");
  return s;
}

/** Tries every action, with something in hand each could work on, in the states that refuse some of them. */
function playRefusals(): Session {
  const s = new Session();
  const { state } = s.engine;
  s.room();
  s.calm();
  const tryEverything = () => {
    s.player.hunger = 10;
    s.player.xp = 3000;
    for (const [item, type] of [
      ["bread", "eatFood"],
      ["potion_speed", "drinkPotion"],
      ["dirt", "placeBlock"],
      ["stone_sword", "attack"],
      ["helmet", "grindstoneStrip"]
    ] as const) {
      s.hold(item);
      s.act({ type });
    }
    s.act({ type: "toggleEquipArmor", index: 0 });
    s.act({ type: "unequipArmor", slot: "helmet" });
    s.hold("stone_sword");
    s.act({ type: "enchant", enchant: "sharpness" });
    s.act({ type: "anvilRename", name: "No" });
    s.act({ type: "anvilRepair" });
    s.act({ type: "anvilCombine" });
    s.hold("wood", 8, 1);
    s.act({ type: "craft", recipeId: "planks" });
    s.act({ type: "swapSlots", from: 1, to: 6 });
    s.act({ type: "moveStack", from: 6, to: 7 });
    s.act({ type: "creativeGiveItem", itemId: "obsidian" });
    s.act({ type: "toggleFlight" });
    s.act({ type: "toggleFlight" });
    s.act({ type: "toggleInventory" });
    s.act({ type: "toggleInventory" });
    s.act({ type: "toggleAdvancements" });
    s.act({ type: "toggleAdvancements" });
    s.act({ type: "unstuck" });
    s.act({ type: "pause" });
    s.act({ type: "resume" });
  };
  const reset = () => {
    s.stand();
    s.front(BlockId.Stone);
    s.player.hearts = 20;
  };
  reset();
  tryEverything();
  s.mark("everything, free to act");
  for (const mode of ["creative", "adventure", "spectator", "survival"] as const) {
    s.act({ type: "setGameMode", mode });
    reset();
    tryEverything();
    s.mark(`everything in ${mode}`);
  }
  reset();
  s.act({ type: "toggleInventory" });
  tryEverything();
  s.mark("everything in a panel");
  s.act({ type: "closePanels" });
  reset();
  s.front(BlockId.Bed);
  state.dayClock = 200;
  s.run(0.05);
  state.mobs = [];
  s.act({ type: "placeBlock" });
  expect(state.sleepTimer).toBeGreaterThan(0);
  tryEverything();
  s.mark("everything asleep");
  s.run(3);
  s.calm();
  reset();
  s.slay(s.player);
  s.run(0.5);
  expect(s.player.isDead).toBe(true);
  tryEverything();
  s.mark("everything dead");
  return s;
}

/** A save that went through JSON boots the same world and keeps playing the same way. */
function playReload(from: Session): Session {
  const s = new Session({ save: JSON.parse(JSON.stringify(from.engine.serialize())), rng: mulberry32(7) });
  s.mark("reload");
  s.run(6, frameInput({ keys: ["KeyW"], sprint: true }));
  s.mark("play on");
  return s;
}

function playHardcore(): Session {
  const s = new Session({ hardcore: true, gameMode: "creative", difficulty: "easy" });
  s.mark("hardcore boot");
  s.act({ type: "setGameMode", mode: "creative" }); // refused
  s.act({ type: "setDifficulty", difficulty: "peaceful" }); // refused
  s.run(0.5);
  s.slay(s.player);
  s.run(6);
  expect(s.player.gameOver).toBe(true);
  s.mark("hardcore death");
  return s;
}

function playServer(): Session {
  const s = new Session({ authority: "server", bootPlayer: false, headless: true });
  const { state } = s.engine;
  const tick = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 20); i += 1) s.step(0.05);
  };
  s.engine.addPlayer({ id: "ann" });
  s.engine.addPlayer({ id: "bo", gameMode: "creative" });
  s.floor = state.world.highestSolidY(X, Z);
  s.mark("server joins");
  for (let x = X - 4; x <= X + 4; x += 1)
    for (let z = Z - 4; z <= Z + 4; z += 1) for (let y = s.floor + 1; y <= s.floor + 24; y += 1) s.block(x, y, z, BlockId.Air);

  const ann = mustGetPlayer(state, "ann");
  s.stand("ann");
  s.stand("bo");
  s.engine.setPlayerInput("ann", frameInput({ keys: ["KeyW"], sprint: true }));
  for (let i = 0; i < 20; i += 1) {
    s.engine.applyRemotePose("ann", { x: ann.position.x, y: ann.position.y, z: ann.position.z - 0.1, yaw: 0, pitch: 0, onGround: true }, 0.05);
    s.step(0.05);
  }
  expect(s.engine.applyRemotePose("ann", { x: 5, y: 90, z: 5, yaw: 0, pitch: 0, onGround: true }, 0.05).accepted).toBe(false);
  ann.position.y = s.floor + 13;
  ann.onGround = false;
  const land = { x: ann.position.x, y: s.floor + 1, z: ann.position.z, yaw: 0, pitch: 0, onGround: true };
  expect(s.engine.applyRemotePose("ann", land, 0.5).accepted).toBe(true);
  tick(1);
  expect(ann.hearts).toBeLessThan(20);
  s.mark("server poses and a hard landing");

  s.stand("ann");
  s.front(BlockId.Chest);
  s.act({ type: "placeBlock" }, "ann");
  s.act({ type: "placeBlock" }, "bo");
  s.act({ type: "moveStack", from: 1, to: CONTAINER_SLOT_BASE + 1 }, "ann");
  s.act({ type: "closePanels" }, "bo");
  s.act({ type: "closePanels" }, "ann");
  s.act({ type: "pause" }, "bo"); // ignored: a shared world never pauses
  expect(state.paused).toBe(false);
  tick(0.5);
  s.mark("server shares a chest");

  s.slay(ann);
  tick(2);
  expect(ann.isDead).toBe(true);
  tick(4);
  s.mark("server death and respawn");
  const saved = s.engine.removePlayer("ann");
  tick(1);
  s.engine.addPlayer({ id: "ann", restore: saved });
  tick(1);
  s.mark("server leaves and rejoins");
  return s;
}

function playNether(): Session {
  const s = new Session({ dimension: "nether" });
  s.mark("nether boot");
  s.run(3, frameInput({ keys: ["KeyW"] }));
  s.room(40);
  s.front(BlockId.Bed);
  s.act({ type: "placeBlock" }); // refused: no mornings here
  s.front(BlockId.Air);
  s.look(0, -0.7);
  s.click("water_bucket");
  s.run(6);
  s.mark("nether play");
  s.stand();
  s.slay(s.player);
  s.run(6);
  s.mark("nether death and respawn");
  return s;
}

/** Every command, so a new one fails typecheck here until the script plays it. */
const COMMANDS: Record<Command["type"], true> = {
  selectSlot: true,
  toggleInventory: true,
  closePanels: true,
  toggleAdvancements: true,
  craft: true,
  swapSlots: true,
  moveStack: true,
  toggleEquipArmor: true,
  unequipArmor: true,
  eatFood: true,
  drinkPotion: true,
  enchant: true,
  anvilCombine: true,
  anvilRepair: true,
  anvilRename: true,
  grindstoneStrip: true,
  placeBlock: true,
  attack: true,
  toggleFlight: true,
  creativeGiveItem: true,
  setGameMode: true,
  setDifficulty: true,
  unstuck: true,
  pause: true,
  resume: true,
  toggleDebug: true,
  toggleCameraView: true,
  respawn: true,
  dismissVictory: true,
  wakeUp: true
};

describe("the golden session", () => {
  const survival = playSurvival();
  const sessions = [survival, playReload(survival), playHardcore(), ...playTravel(), playClicks(), playCompass(), playRefusals(), playServer(), playNether()];

  test("reaches every command and every event the engine can emit", () => {
    const played = new Set(sessions.flatMap((s) => [...s.commands]));
    expect(Object.keys(COMMANDS).filter((type) => !played.has(type))).toEqual([]);
    const emitted = new Set(sessions.flatMap((s) => [...s.events]));
    // The server's Room announces a change of dimension, not the engine.
    expect(Object.keys(EVENT_SCOPE).filter((type) => !emitted.has(type))).toEqual(["playerDimension"]);
  });

  test("plays out exactly as recorded", () => {
    expect(Object.assign({}, ...sessions.map((s) => s.digests))).toEqual(GOLDEN);
  });
});
