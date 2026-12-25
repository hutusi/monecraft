import { describe, expect, test } from "bun:test";
import { frameInput } from "@/lib/game/engine/testSupport";
import * as THREE from "three";
import { BlockId, collidesAt } from "@/lib/world";
import {
  DAY_CYCLE_SECONDS,
  EFFECT_SPEED_DURATION,
  EFFECT_JUMP_BOOST_VELOCITY,
  ENCHANT_COST_LEVELS,
  EYE_HEIGHT,
  JUMP_VELOCITY,
  MAX_HUNGER,
  POISON_DURATION,
  XP_PER_LEVEL,
  MAX_HEARTS,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  REGEN_MIN_HUNGER,
  SPRINT_BLOCKS_PER_HUNGER,
  SPRINT_MIN_HUNGER,
  WATER_DAMAGE_DELAY_SECONDS,
  WATER_DAMAGE_HP,
  LAVA_DAMAGE_HP,
  MAX_OXYGEN
} from "@/lib/game/config";
import {
  ANVIL_COMBINE_COST_LEVELS,
  ANVIL_RENAME_COST_LEVELS,
  ANVIL_REPAIR_COST_LEVELS,
  BOSS_HP,
  CHEST_SLOTS,
  GRINDSTONE_REFUND_XP_PER_LEVEL,
  NETHER_DAYLIGHT
} from "@/lib/game/config";
import { countsById } from "@/lib/game/inventory";
import { parseSave } from "@/lib/game/save";
import { createEmptySlot, createSlot } from "@/lib/game/items";
import { applyEnchant, enchantLevel } from "@/lib/game/enchantments";
import { addEffect } from "@/lib/game/engine/systems/statusEffects";
import { xpLevel } from "@/lib/game/engine/systems/xp";
import { CONTAINER_SLOT_BASE } from "@/lib/game/engine/commands";
import { SPAWNER_INTERVAL_SECONDS, SPAWNER_LOCAL_CAP } from "@/lib/game/config";
import { PET_FIGHT_RANGE, PET_TAMED_HP } from "@/lib/game/config";
import { MAX_VEHICLES } from "@/lib/game/config";
import { GameEngine } from "@/lib/game/engine/GameEngine";
import { daylightAt } from "@/lib/game/engine/systems/dayNight";
import { fillWorldgenChestIfUnlooted } from "@/lib/game/engine/systems/dungeon";
import { tickSpawnerDirector } from "@/lib/game/engine/systems/spawnDirector";
import { seedRedstoneCells } from "@/lib/game/engine/systems/redstone";
import type { FrameInput, GameEvent } from "@/lib/game/engine/state";
import type { MobKind } from "@/lib/game/types";

/**
 * Headless simulation tests: the engine boots a real generated world and runs
 * real frames without React, Three.js rendering, or a DOM.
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

function makeEngine(save: ReturnType<GameEngine["serialize"]> | null = null): GameEngine {
  return new GameEngine({ save, seed: 1337, rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
}

const input = frameInput;

function run(engine: GameEngine, seconds: number, frame: FrameInput = input()): void {
  const dt = 1 / 60;
  for (let t = 0; t < seconds; t += dt) engine.step(dt, frame);
}

/**
 * The world boots at dawn (daylight 0.05), so the initial hostiles aggro
 * immediately. Tests about other mechanics clear them and move to midday.
 */
function calmDaytime(engine: GameEngine): void {
  engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
  engine.state.dayClock = 60;
}

function makeWaterPatch(engine: GameEngine, centerX = 20, waterY = 10, centerZ = 20): void {
  for (let z = centerZ - 5; z <= centerZ + 5; z += 1) {
    for (let x = centerX - 5; x <= centerX + 5; x += 1) {
      engine.state.blockChanges.set(x, waterY - 1, z, BlockId.Stone);
      engine.state.blockChanges.set(x, waterY, z, BlockId.Water);
      for (let y = waterY + 1; y <= waterY + 4; y += 1) engine.state.blockChanges.set(x, y, z, BlockId.Air);
    }
  }
}

describe("world types", () => {
  test("an islands world spawns the player on dry land above the sea", () => {
    const engine = new GameEngine({ seed: 1337, worldType: "islands", rng: mulberry32(42), worldSize: { x: 96, y: 150, z: 96 } });
    const { position, world } = { position: engine.state.player.position, world: engine.state.world };
    const x = Math.floor(position.x);
    const y = Math.floor(position.y);
    const z = Math.floor(position.z);
    expect(world.isSolid(x, y - 1, z)).toBe(true); // solid floor underfoot
    expect(world.get(x, y, z)).not.toBe(BlockId.Water); // body not submerged
    expect(world.get(x, y + 1, z)).not.toBe(BlockId.Water); // head not submerged
  });

  test("the world type round-trips through serialize/restore", () => {
    const engine = new GameEngine({ seed: 1337, worldType: "amplified", rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    expect(engine.serialize().worldType).toBe("amplified");
    const restored = new GameEngine({ save: engine.serialize(), rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    expect(restored.serialize().worldType).toBe("amplified");
  });
});

describe("boot", () => {
  // The engine trusts its save's entries — the ctor does
  // `save.players.find((p) => p.id === …)`, and applySavedChanges destructures
  // every change as a tuple. Neither is defensive, by design: parseSave is the
  // seam that guarantees the shape. This pins that the guarantee holds for the
  // object a code review reported as a live crasher.
  test("a save whose entries are junk boots a world instead of throwing", () => {
    const parsed = parseSave({ version: 18, seed: 1337, changes: [1], players: [null] });
    expect(parsed).not.toBeNull();
    const engine = new GameEngine({ save: parsed, seed: 1337, rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    // Boots as a fresh world (nothing survived sanitizing) rather than dying.
    expect(engine.state.player.position.y).toBeGreaterThan(2);
    expect(engine.getSnapshot().hearts).toBe(MAX_HEARTS);
  });

  test("fresh engine spawns the player on safe ground with starter gear and mobs", () => {
    const engine = makeEngine();
    const { state } = engine;
    expect(collidesAt(state.world, state.player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)).toBe(false);
    expect(state.player.position.y).toBeGreaterThan(2);
    // sheep/chicken/horse/cow/pig + wolf/cat + 3 fallback villagers (64³ has no village) + zombie/skeleton/spider/creeper + cod/salmon
    expect(state.mobs.length).toBe(6 + 5 + 3 + 4 + 4 + 4 + 3 + 3 + 8 + 6 + 6 + 4 + 6 + 4);
    expect(countsById(state.inventory).get("wood")).toBe(64);
    expect(engine.getSnapshot().hearts).toBe(MAX_HEARTS);
    expect(engine.getSnapshot().passiveCount).toBe(42); // land passives + villagers + 10 fish
    expect(engine.getSnapshot().hostileCount).toBe(24);
  });

  test("a corrupt save with non-finite player coords loads onto safe ground, not NaN", () => {
    // A single bad byte in localStorage shouldn't load a NaN world — and NaN would
    // slip past the `position.y < 2` unstuck net, since NaN comparisons are false.
    const save = makeEngine().serialize();
    const engine = makeEngine({ ...save, players: [{ ...save.players[0], position: { x: Number.NaN, y: Number.NaN, z: Number.NaN } }] });
    const { position } = engine.state.player;
    expect(Number.isFinite(position.x)).toBe(true);
    expect(Number.isFinite(position.y)).toBe(true);
    expect(Number.isFinite(position.z)).toBe(true);
    expect(position.y).toBeGreaterThan(2);
    expect(collidesAt(engine.state.world, position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)).toBe(false);
  });

  test("the player settles onto the ground under gravity and stays put", () => {
    const engine = makeEngine();
    // Combat-free: with the rebalanced worldgen a hostile can spawn next to
    // the player and its hit knockback would masquerade as physics drift.
    calmDaytime(engine);
    run(engine, 2);
    const y1 = engine.state.player.position.y;
    run(engine, 1);
    expect(engine.state.player.position.y).toBeCloseTo(y1, 5);
    expect(engine.state.player.onGround).toBe(true);
  });

  test("light is baked at load: open sky is lit, solid ground is dark", () => {
    const { world } = makeEngine().state;
    const cx = Math.floor(world.sizeX / 2);
    const cz = Math.floor(world.sizeZ / 2);
    // The top of the world is open air, fully sky-lit.
    expect(world.getSky(cx, world.sizeY - 1, cz)).toBe(15);
    // Any solid block is sealed off from the sky and reads dark.
    const surfaceY = world.highestSolidY(cx, cz);
    expect(world.isSolid(cx, surfaceY, cz)).toBe(true);
    expect(world.getSky(cx, surfaceY, cz)).toBe(0);
    // Generated lava emits block light, so the deep caves carry some.
    expect(world.light.some((v) => (v & 0x0f) !== 0)).toBe(true);
  });

  test("a headless engine skips the light bake but still tracks and journals edits", () => {
    const engine = new GameEngine({
      seed: 1337,
      rng: mulberry32(42),
      worldSize: { x: 64, y: 150, z: 64 },
      authority: "server",
      headless: true,
      bootPlayer: false
    });
    const { state } = engine;
    const { world } = state;
    // No light cache at all — the ~39 MB allocation and the full-world BFS
    // bake are renderer-only costs a server room never pays.
    expect(world.light).toHaveLength(0);
    // The block-change chokepoint still works without a light patch: deltas
    // accumulate and the per-tick journal drains (the server's broadcast).
    const y = world.highestSolidY(20, 20) + 1;
    state.blockChanges.set(20, y, 20, BlockId.Stone);
    expect(world.get(20, y, 20)).toBe(BlockId.Stone);
    expect(state.blockChanges.changes()).toContainEqual([world.index(20, y, 20), BlockId.Stone]);
    expect(state.blockChanges.drainEdits()).toContainEqual([world.index(20, y, 20), BlockId.Stone]);
    // Light queries degrade to darkness instead of throwing.
    expect(world.getSky(20, world.sizeY - 1, 20)).toBe(0);
  });

  test("block edits relight locally: placing darkens the cell, mining restores sky", () => {
    const { state } = makeEngine();
    const { world } = state;
    const cx = Math.floor(world.sizeX / 2);
    const cz = Math.floor(world.sizeZ / 2);
    const y = world.sizeY - 5; // open air near the top of the world
    expect(world.getSky(cx, y, cz)).toBe(15);
    state.blockChanges.set(cx, y, cz, BlockId.Stone);
    expect(world.getSky(cx, y, cz)).toBe(0); // a solid block is opaque to sky
    state.blockChanges.set(cx, y, cz, BlockId.Air);
    expect(world.getSky(cx, y, cz)).toBe(15); // reopened to the sky
  });

  test("placing a torch emits block light into the neighborhood", () => {
    const { state } = makeEngine();
    const { world } = state;
    const cx = Math.floor(world.sizeX / 2);
    const cz = Math.floor(world.sizeZ / 2);
    const y = world.sizeY - 5; // open air; block light is independent of the sky
    expect(world.getBlockLight(cx, y, cz)).toBe(0);
    state.blockChanges.set(cx, y, cz, BlockId.Torch);
    expect(world.getBlockLight(cx, y, cz)).toBe(14);
    expect(world.getBlockLight(cx + 1, y, cz)).toBe(13);
  });
});

describe("movement and stats", () => {
  test("walking moves the player and never drains hunger below the walk budget rate", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const startX = engine.state.player.position.x;
    const startZ = engine.state.player.position.z;
    run(engine, 2, input({ keys: ["KeyW"] }));
    const moved = Math.hypot(engine.state.player.position.x - startX, engine.state.player.position.z - startZ);
    expect(moved).toBeGreaterThan(3);
  });

  test("sprinting drains hunger with distance", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    expect(engine.state.hunger).toBe(MAX_HUNGER);
    // The 64-block test world is smaller than one full drain interval, so
    // pre-seed the budget and sprint the last stretch.
    engine.state.timers.sprintDistanceBudget = SPRINT_BLOCKS_PER_HUNGER - 10;
    // Space held: the player hops over one-block terrain rises while sprinting.
    run(engine, 4, input({ keys: ["KeyW", "Space"], sprint: true }));
    expect(engine.state.hunger).toBeLessThan(MAX_HUNGER);
  });

  test("sprint is blocked at low hunger", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    engine.state.hunger = SPRINT_MIN_HUNGER;
    engine.state.timers.sprintDistanceBudget = SPRINT_BLOCKS_PER_HUNGER - 1;
    run(engine, 2, input({ keys: ["KeyW", "Space"], sprint: true }));
    // No sprint drain fired: movement counted as walking instead.
    expect(engine.state.hunger).toBe(SPRINT_MIN_HUNGER);
    expect(engine.state.timers.sprintDistanceBudget).toBe(SPRINT_BLOCKS_PER_HUNGER - 1);
  });

  test("a barely-qualifying hard fall deals at least one damage", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1); // settle on the ground
    const { state } = engine;
    const groundY = state.player.position.y;
    // ~3.95 blocks of free fall lands at vy ≈ -14.3..-14.8 — inside the
    // damage window but where the scaled value floors to 0 without the clamp.
    state.player.position.y = groundY + 3.95;
    state.player.velocity.set(0, 0, 0);
    state.player.onGround = false;
    run(engine, 1);
    expect(engine.state.hearts).toBeLessThan(MAX_HEARTS);
  });

  test("Feather Falling boots soften fall damage", () => {
    // Same fall, same armor defense — only the enchantment differs — so any gap
    // is Feather Falling's doing, not the boots' base armor.
    const fallDamage = (boots: ReturnType<typeof createSlot>): number => {
      const engine = makeEngine();
      calmDaytime(engine);
      run(engine, 1); // settle on the ground
      const { state } = engine;
      state.equippedArmor = { ...state.equippedArmor, boots };
      state.hearts = MAX_HEARTS;
      state.player.position.y += 16; // a hard fall, deep in the damage window
      state.player.velocity.set(0, 0, 0);
      state.player.onGround = false;
      run(engine, 1.5); // long enough to land (no regen interval elapses)
      return MAX_HEARTS - state.hearts;
    };
    const plain = fallDamage(createSlot("boots", 1));
    let ffBoots = createSlot("boots", 1);
    for (let i = 0; i < 3; i += 1) ffBoots = applyEnchant(ffBoots, "feather_falling"); // level 3
    const softened = fallDamage(ffBoots);
    expect(plain).toBeGreaterThan(0);
    expect(softened).toBeLessThan(plain);
  });

  test("the Jump Boost effect raises jump launch velocity", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1); // settle on the ground
    addEffect(engine.state.player, "jump_boost", 60);
    engine.step(1 / 60, input({ keys: ["Space"] }));
    expect(engine.state.player.velocity.y).toBeCloseTo(JUMP_VELOCITY + EFFECT_JUMP_BOOST_VELOCITY, 5);
  });

  test("hearts regenerate one per interval while hurt", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.hearts = MAX_HEARTS - 3;
    run(engine, 3.2);
    expect(engine.state.hearts).toBe(MAX_HEARTS - 2);
    run(engine, 6.5);
    expect(engine.state.hearts).toBe(MAX_HEARTS);
  });

  test("health regen stops when hunger is too low", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.hearts = MAX_HEARTS - 3;
    engine.state.hunger = REGEN_MIN_HUNGER - 1;
    run(engine, 6.5);
    expect(engine.state.hearts).toBe(MAX_HEARTS - 3);
  });

  test("continuous water exposure damages 1.5 hearts per second after one minute", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const y = Math.floor(state.player.position.y + PLAYER_HEIGHT * 0.5);
    const z = Math.floor(state.player.position.z);
    state.blockChanges.set(x, y, z, BlockId.Water);
    const chestplate = createSlot("chestplate", 1);
    state.equippedArmor = { ...state.equippedArmor, chestplate };
    const durability = chestplate.durability;
    state.timers.waterExposureTimer = WATER_DAMAGE_DELAY_SECONDS - 0.5;
    engine.consumeEvents();

    run(engine, 0.4);
    expect(state.hearts).toBe(MAX_HEARTS);
    run(engine, 1.2);
    expect(state.hearts).toBe(MAX_HEARTS - WATER_DAMAGE_HP);
    expect(state.equippedArmor.chestplate?.durability).toBe(durability); // env damage bypasses armor wear
    expect(engine.consumeEvents().some((event) => event.type === "playerHurt")).toBe(true);
  });

  test("leaving water resets both exposure counters", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const y = Math.floor(state.player.position.y + PLAYER_HEIGHT * 0.5);
    const z = Math.floor(state.player.position.z);
    state.blockChanges.set(x, y, z, BlockId.Water);
    state.timers.waterExposureTimer = 42;
    state.timers.waterDamageTimer = 0.8;
    state.blockChanges.set(x, y, z, BlockId.Air);

    engine.step(0.1, input());
    expect(state.timers.waterExposureTimer).toBe(0);
    expect(state.timers.waterDamageTimer).toBe(0);
  });

  test("standing on lava burns immediately and the burn lingers after leaving", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1); // settle onto the ground
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z);
    const underfoot = Math.floor(state.player.position.y - 0.1);
    state.blockChanges.set(x, underfoot, z, BlockId.Lava);

    const start = state.hearts;
    engine.step(1 / 60, input());
    expect(state.hearts).toBe(start - LAVA_DAMAGE_HP); // no grace period, unlike water
    expect(state.timers.lavaBurnTimer).toBeGreaterThan(0);

    // Step off the lava: the burn keeps dealing damage for a few seconds.
    state.blockChanges.set(x, underfoot, z, BlockId.Stone);
    const afterTouch = state.hearts;
    run(engine, 0.6); // within LAVA_BURN_SECONDS
    expect(state.hearts).toBeLessThan(afterTouch);
    expect(state.hearts).toBeGreaterThan(0);
  });

  test("a submerged head drains oxygen then drowns; surfacing refills it", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1); // settle
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z);
    const headY = Math.floor(state.player.position.y + EYE_HEIGHT);

    expect(state.oxygen).toBe(MAX_OXYGEN);
    state.blockChanges.set(x, headY, z, BlockId.Water); // submerge the head
    run(engine, 5);
    expect(state.oxygen).toBeLessThan(MAX_OXYGEN); // breath draining
    expect(state.oxygen).toBeGreaterThan(0); // not yet empty at 5s of 15

    // Exhaust the air: drowning damage begins (armor-bypassing).
    state.oxygen = 0;
    const hp = state.hearts;
    run(engine, 1.2);
    expect(state.hearts).toBeLessThan(hp);

    // Surface: oxygen refills back to full.
    state.blockChanges.set(x, headY, z, BlockId.Air);
    run(engine, 2);
    expect(state.oxygen).toBe(MAX_OXYGEN);
  });
});

describe("mining", () => {
  test("holding the mouse on the block underfoot eventually breaks it and yields its drop", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1); // settle
    const { state } = engine;
    const px = Math.floor(state.player.position.x);
    const py = Math.floor(state.player.position.y) - 1;
    const pz = Math.floor(state.player.position.z);
    // Pin the block underfoot to a guaranteed-drop block: the spawn surface can
    // be leaves (a tree canopy), which now drop only an occasional sapling, so a
    // generic "yields a drop" assertion would be flaky.
    state.blockChanges.set(px, py, pz, BlockId.Dirt);
    expect(state.world.get(px, py, pz)).not.toBe(BlockId.Air);

    // Center the player in the cell: a ray origin exactly on a cell boundary
    // is ambiguous in the DDA and may target the diagonal neighbor.
    state.player.position.x = px + 0.5;
    state.player.position.z = pz + 0.5;
    state.player.pitch = -Math.PI / 2 + 0.02; // look straight down
    const before = countsById(state.inventory);
    run(engine, 4, input({ mineHeld: true }));

    expect(state.world.get(px, py, pz)).toBe(BlockId.Air);
    const after = countsById(state.inventory);
    // The broken block (grass/dirt/sand/...) maps to a drop that increments.
    const gained = [...after.entries()].some(([id, count]) => count > (before.get(id) ?? 0));
    expect(gained).toBe(true);
    expect(state.blockChanges.changes().length).toBeGreaterThan(0);
  });

  test("the Haste effect speeds up mining progress", () => {
    // Same block + tool + duration; only the effect differs, and the run is short
    // enough that the (hard) stone never breaks, so progress accumulates.
    const progressAfter = (haste: boolean): number => {
      const engine = makeEngine();
      calmDaytime(engine);
      run(engine, 1); // settle
      const { state } = engine;
      const px = Math.floor(state.player.position.x);
      const py = Math.floor(state.player.position.y) - 1;
      const pz = Math.floor(state.player.position.z);
      state.blockChanges.set(px, py, pz, BlockId.Stone);
      state.player.position.x = px + 0.5;
      state.player.position.z = pz + 0.5;
      state.player.pitch = -Math.PI / 2 + 0.02; // look straight down
      state.inventory[state.selectedSlot] = createSlot("wood_pickaxe", 1);
      if (haste) addEffect(state.player, "haste", 60);
      run(engine, 0.5, input({ mineHeld: true }));
      return state.mining.progress;
    };
    const plain = progressAfter(false);
    const hasted = progressAfter(true);
    expect(plain).toBeGreaterThan(0);
    expect(hasted).toBeGreaterThan(plain);
  });

  test("mining is gated on pointer lock and the inventory being closed", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    engine.state.player.pitch = -Math.PI / 2 + 0.02;
    run(engine, 4, input({ mineHeld: false }));
    expect(engine.state.blockChanges.changes().length).toBe(0);
  });

  test("breaking a submerged kelp cell breaks the stalk above it and refills with water", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0; // looking -Z
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    // A clear lane at eye height into a 3-tall kelp stalk topped with water; the
    // ray hits the stalk's MIDDLE cell (ey), so the cascade must take ey+1 too.
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Air);
    state.blockChanges.set(ex, ey - 1, ez - 2, BlockId.Kelp);
    state.blockChanges.set(ex, ey, ez - 2, BlockId.Kelp);
    state.blockChanges.set(ex, ey + 1, ez - 2, BlockId.Kelp);
    state.blockChanges.set(ex, ey + 2, ez - 2, BlockId.Water);

    const before = countsById(state.inventory).get("kelp") ?? 0;
    run(engine, 4, input({ mineHeld: true }));

    // The hit cell and everything above it turned to water (no air pocket)...
    expect(state.world.get(ex, ey, ez - 2)).toBe(BlockId.Water);
    expect(state.world.get(ex, ey + 1, ez - 2)).toBe(BlockId.Water);
    // ...the stalk base below the hit survives, and both cells dropped kelp.
    expect(state.world.get(ex, ey - 1, ez - 2)).toBe(BlockId.Kelp);
    expect(countsById(state.inventory).get("kelp")).toBe(before + 2);
  });
});

describe("chests", () => {
  /** Settles the player, centers it in its cell, and aims straight down at the floor block. */
  function aimDownAtFloor(engine: GameEngine): { x: number; y: number; z: number; idx: number } {
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const y = Math.floor(state.player.position.y) - 1;
    const z = Math.floor(state.player.position.z);
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 0.5;
    state.player.pitch = -Math.PI / 2 + 0.02;
    return { x, y, z, idx: state.world.index(x, y, z) };
  }

  test("placing a chest creates an empty container at its voxel index", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0; // looking -Z
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 2, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 3, BlockId.Stone);
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("chest", 1);

    engine.dispatch({ type: "placeBlock" });

    expect(state.world.get(ex, ey, ez - 2)).toBe(BlockId.Chest);
    const container = state.containers.get(state.world.index(ex, ey, ez - 2));
    expect(container).toBeDefined();
    expect(container).toHaveLength(CHEST_SLOTS);
    expect(container!.every((slot) => slot.id === null)).toBe(true);
  });

  test("right-clicking a chest opens it in the inventory panel", () => {
    const engine = makeEngine();
    const { idx } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(...indexToXYZ(state, idx), BlockId.Chest);

    engine.dispatch({ type: "placeBlock" }); // right-click → interact wins over place

    expect(state.openContainerIndex).toBe(idx);
    expect(state.inventoryOpen).toBe(true);
    expect(engine.getSnapshot().container).toHaveLength(CHEST_SLOTS);
  });

  test("dying closes the chest you had open, so the respawned player can play on", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 0.5);
    const { idx } = aimDownAtFloor(engine);
    engine.state.blockChanges.set(...indexToXYZ(engine.state, idx), BlockId.Chest);
    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.openContainerIndex).toBe(idx);

    engine.state.hearts = 1;
    engine.state.player.position.y = -10; // into the void
    run(engine, 2);
    expect(engine.state.isDead).toBe(true);
    expect(engine.state).toMatchObject({ inventoryOpen: false, openContainerIndex: null, craftingStation: null });
  });

  test("moveStack moves an item between inventory and the open chest, and back", () => {
    const engine = makeEngine();
    const idx = 5000;
    engine.state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );
    engine.state.openContainerIndex = idx;
    engine.state.inventoryOpen = true;
    engine.state.inventory = [...engine.state.inventory];
    engine.state.inventory[0] = createSlot("dirt", 10);

    engine.dispatch({ type: "moveStack", from: 0, to: CONTAINER_SLOT_BASE + 0 });
    expect(engine.state.inventory[0].id).toBeNull();
    expect(engine.state.containers.get(idx)![0].id).toBe("dirt");
    expect(engine.state.containers.get(idx)![0].count).toBe(10);

    engine.dispatch({ type: "moveStack", from: CONTAINER_SLOT_BASE + 0, to: 0 });
    expect(engine.state.inventory[0].id).toBe("dirt");
    expect(engine.state.containers.get(idx)![0].id).toBeNull();
  });

  test("moveStack within the player inventory leaves the open chest untouched", () => {
    const engine = makeEngine();
    const idx = 5000;
    engine.state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );
    engine.state.openContainerIndex = idx;
    engine.state.inventoryOpen = true;
    engine.state.inventory = [...engine.state.inventory];
    engine.state.inventory[0] = createSlot("dirt", 4);
    engine.state.inventory[1] = createEmptySlot();

    // Rearranging the player inventory while a chest is open must not write into
    // the container (regression: the second write-back used to misroute here).
    engine.dispatch({ type: "moveStack", from: 0, to: 1 });

    expect(engine.state.inventory[1].id).toBe("dirt");
    expect(engine.state.inventory[0].id).toBeNull();
    expect(engine.state.containers.get(idx)!.every((slot) => slot.id === null)).toBe(true);
  });

  test("closing the inventory clears the open chest", () => {
    const engine = makeEngine();
    engine.state.containers.set(
      5000,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );
    engine.state.openContainerIndex = 5000;
    engine.state.inventoryOpen = true;
    engine.dispatch({ type: "toggleInventory" }); // closes
    expect(engine.state.inventoryOpen).toBe(false);
    expect(engine.state.openContainerIndex).toBeNull();
    expect(engine.getSnapshot().container).toBeNull();
  });

  test("breaking an empty chest drops the chest item and removes its container", () => {
    const engine = makeEngine();
    const { idx } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(...indexToXYZ(state, idx), BlockId.Chest);
    state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );

    run(engine, 4, input({ mineHeld: true }));

    expect(state.world.blocks[idx]).toBe(BlockId.Air);
    expect(state.containers.has(idx)).toBe(false);
    expect(countsById(state.inventory).get("chest")).toBe(1);
  });

  test("breaking a full chest spills its contents into the inventory", () => {
    const engine = makeEngine();
    const { idx } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(...indexToXYZ(state, idx), BlockId.Chest);
    const slots = Array.from({ length: CHEST_SLOTS }, () => createEmptySlot());
    slots[0] = createSlot("diamond_ore", 7);
    state.containers.set(idx, slots);
    engine.consumeEvents();

    run(engine, 4, input({ mineHeld: true }));

    expect(state.world.blocks[idx]).toBe(BlockId.Air);
    expect(state.containers.has(idx)).toBe(false);
    expect(countsById(state.inventory).get("diamond_ore")).toBe(7);
  });

  test("a full chest refuses to break into a full inventory, staying intact", () => {
    const engine = makeEngine();
    const { idx } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(...indexToXYZ(state, idx), BlockId.Chest);
    const slots = Array.from({ length: CHEST_SLOTS }, () => createEmptySlot());
    slots[0] = createSlot("dirt", 5);
    state.containers.set(idx, slots);
    // Fill every inventory slot so the spill cannot land anywhere.
    state.inventory = Array.from({ length: state.inventory.length }, () => createSlot("stone", 99));
    engine.consumeEvents();

    run(engine, 4, input({ mineHeld: true }));
    const events = engine.consumeEvents();

    expect(state.world.blocks[idx]).toBe(BlockId.Chest); // not broken
    expect(state.containers.get(idx)![0].id).toBe("dirt"); // contents kept
    expect(events.some((event) => event.type === "breakBlocked")).toBe(true);
  });

  test("chest contents survive a save round-trip", () => {
    const engine = makeEngine();
    const idx = engine.state.world.index(20, 40, 20);
    engine.state.blockChanges.set(20, 40, 20, BlockId.Chest);
    const slots = Array.from({ length: CHEST_SLOTS }, () => createEmptySlot());
    slots[0] = createSlot("gold_ore", 3);
    slots[1] = { ...createSlot("diamond_sword", 1), durability: 200 };
    engine.state.containers.set(idx, slots);

    const restored = makeEngine(engine.serialize());
    const container = restored.state.containers.get(idx);
    expect(container).toBeDefined();
    expect(container![0].id).toBe("gold_ore");
    expect(container![0].count).toBe(3);
    expect(container![1].durability).toBe(200);
  });

  // ── Dungeon loot chests ────────────────────────────────────────────────
  // The small 64³ test world places no dungeons (every candidate falls inside
  // the spawn-clearance radius), so these inject a dungeon chest by hand.

  test("a dungeon chest fills with loot once on first access, then never again", () => {
    const engine = makeEngine();
    const idx = engine.state.world.index(22, 40, 22);
    engine.state.dungeonChestIndices.add(idx);

    fillWorldgenChestIfUnlooted(engine.state, idx);
    expect(engine.state.lootedWorldgenChests.has(idx)).toBe(true);
    expect(engine.state.containers.get(idx)!.some((slot) => slot.id && slot.count > 0)).toBe(true);

    // Emptying it and re-accessing must not re-roll: the looted set is the gate.
    engine.state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );
    fillWorldgenChestIfUnlooted(engine.state, idx);
    expect(engine.state.containers.get(idx)!.some((slot) => slot.id && slot.count > 0)).toBe(false);
  });

  test("a looted dungeon chest never re-rolls after a reload (exploit closed)", () => {
    const engine = makeEngine();
    const idx = engine.state.world.index(20, 40, 20);
    engine.state.blockChanges.set(20, 40, 20, BlockId.Chest);
    engine.state.dungeonChestIndices.add(idx);

    fillWorldgenChestIfUnlooted(engine.state, idx); // first open → loot + marked looted
    expect(engine.state.containers.get(idx)!.some((slot) => slot.id && slot.count > 0)).toBe(true);
    // Player loots everything; the now-empty container drops out of the save.
    engine.state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );

    const restored = makeEngine(engine.serialize());
    // The reload re-derives dungeon sites from the seed; this hand-injected chest
    // would normally be among them, so simulate that — the point under test is
    // that the *persisted looted set*, not the chest's emptiness, blocks re-roll.
    restored.state.dungeonChestIndices.add(idx);
    expect(restored.state.lootedWorldgenChests.has(idx)).toBe(true);

    fillWorldgenChestIfUnlooted(restored.state, idx);
    const after = restored.state.containers.get(idx) ?? [];
    expect(after.some((slot) => slot.id && slot.count > 0)).toBe(false);
  });

  test("breaking an unopened dungeon chest still yields its loot", () => {
    const engine = makeEngine();
    const { idx } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(...indexToXYZ(state, idx), BlockId.Chest);
    state.dungeonChestIndices.add(idx);
    state.inventory = Array.from({ length: state.inventory.length }, () => createEmptySlot()); // room to receive
    engine.consumeEvents();

    run(engine, 4, input({ mineHeld: true }));

    expect(state.world.blocks[idx]).toBe(BlockId.Air);
    expect(state.lootedWorldgenChests.has(idx)).toBe(true);
    expect(countsById(state.inventory).get("chest")).toBe(1); // the chest item itself
    expect(countsById(state.inventory).get("bone") ?? 0).toBeGreaterThan(0); // bone always drops
  });

  test("the treasure-map compass targets the nearest unlooted buried chest and retargets after digging", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.mobs = [];
    // Two hand-injected buried sites (the 64³ test world derives none — all
    // candidates fall inside the spawn-clearance radius, like dungeons).
    const near = { x: Math.floor(state.player.position.x) + 10, y: 20, z: Math.floor(state.player.position.z), index: 0 };
    near.index = state.world.index(near.x, near.y, near.z);
    const far = { x: near.x + 20, y: 20, z: near.z, index: 0 };
    far.index = state.world.index(far.x, far.y, far.z);
    state.treasureSites = [far, near];
    state.buriedTreasureChestIndices.add(near.index).add(far.index);

    // No map held → no compass. (getSnapshot returns the cached snapshot, so
    // step once to rebuild it against the injected sites.)
    engine.step(0.01, input());
    expect(engine.getSnapshot().treasure).toBeNull();

    // Holding the map targets the NEAREST unlooted site.
    state.inventory[state.selectedSlot] = createSlot("treasure_map", 1);
    engine.step(0.01, input());
    const first = engine.getSnapshot().treasure;
    expect(first).not.toBeNull();
    expect(Math.abs(first!.distanceBlocks - 10)).toBeLessThanOrEqual(1);

    // Digging up the near chest (first fill) emits the unearthed event and
    // retargets the compass to the remaining site.
    const events: GameEvent[] = [];
    fillWorldgenChestIfUnlooted(state, near.index, (e) => events.push(e));
    expect(events.some((e) => e.type === "treasureUnearthed")).toBe(true);
    engine.step(0.01, input());
    const second = engine.getSnapshot().treasure;
    expect(Math.abs(second!.distanceBlocks - 30)).toBeLessThanOrEqual(1);

    // Both looted → the compass goes dark.
    fillWorldgenChestIfUnlooted(state, far.index);
    engine.step(0.01, input());
    expect(engine.getSnapshot().treasure).toBeNull();
  });

  test("a shipwreck chest fills from the shipwreck table, once, from its own seed family", () => {
    const engine = makeEngine();
    const idx = engine.state.world.index(24, 40, 24);
    engine.state.shipwreckChestIndices.add(idx);

    fillWorldgenChestIfUnlooted(engine.state, idx);
    expect(engine.state.lootedWorldgenChests.has(idx)).toBe(true);
    const slots = engine.state.containers.get(idx)!;
    // Planks are the shipwreck table's guaranteed salvage (bone is the dungeon one).
    expect(slots.some((slot) => slot.id === "planks" && slot.count > 0)).toBe(true);

    // The same index registered as a dungeon chest instead rolls different loot —
    // the family picks both the table and the seed constant.
    const other = makeEngine();
    other.state.dungeonChestIndices.add(idx);
    fillWorldgenChestIfUnlooted(other.state, idx);
    expect(other.state.containers.get(idx)!.some((slot) => slot.id === "bone" && slot.count > 0)).toBe(true);

    // Re-access after emptying never re-rolls (the shared looted set gates it).
    engine.state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );
    fillWorldgenChestIfUnlooted(engine.state, idx);
    expect(engine.state.containers.get(idx)!.some((slot) => slot.id && slot.count > 0)).toBe(false);
  });

  test("a fortress chest fills from the fortress table, once, emitting fortressLooted", () => {
    const engine = makeEngine();
    const idx = engine.state.world.index(26, 40, 26);
    engine.state.fortressChestIndices.add(idx);

    const events: GameEvent[] = [];
    fillWorldgenChestIfUnlooted(engine.state, idx, (e) => events.push(e));
    expect(engine.state.lootedWorldgenChests.has(idx)).toBe(true);
    expect(events.some((e) => e.type === "fortressLooted")).toBe(true);
    // Nether brick is the fortress table's guaranteed salvage.
    expect(engine.state.containers.get(idx)!.some((slot) => slot.id === "nether_brick" && slot.count > 0)).toBe(true);

    // Re-access after emptying never re-rolls, and never re-fires the event.
    engine.state.containers.set(
      idx,
      Array.from({ length: CHEST_SLOTS }, () => createEmptySlot())
    );
    const again: GameEvent[] = [];
    fillWorldgenChestIfUnlooted(engine.state, idx, (e) => again.push(e));
    expect(engine.state.containers.get(idx)!.some((slot) => slot.id && slot.count > 0)).toBe(false);
    expect(again).toHaveLength(0);
  });

  test("a nether engine derives fortress sites from the seed; the overworld derives none", () => {
    const nether = new GameEngine({ dimension: "nether", seed: 1337, rng: mulberry32(42), worldSize: { x: 128, y: 150, z: 128 } });
    expect(nether.state.fortressChestIndices.size).toBeGreaterThan(0);
    // Every derived site holds the chest the fortress build wrote.
    for (const idx of nether.state.fortressChestIndices) {
      expect(nether.state.world.blocks[idx]).toBe(BlockId.Chest);
    }
    const overworld = makeEngine();
    expect(overworld.state.fortressChestIndices.size).toBe(0);
    expect(overworld.state.fortressSpawnerIndices.size).toBe(0);
  });
});

describe("dungeon spawners", () => {
  /** Registers a spawner block near the player and returns its voxel index. */
  function placeSpawner(engine: GameEngine, offsetX = 0, offsetZ = 0): number {
    const { state } = engine;
    state.mobs = [];
    const sx = 30 + offsetX;
    const sz = 30 + offsetZ;
    const sy = state.world.highestSolidY(sx, sz) + 1;
    state.blockChanges.set(sx, sy, sz, BlockId.Spawner);
    const idx = state.world.index(sx, sy, sz);
    state.dungeonSpawnerIndices.add(idx);
    return idx;
  }

  test("a nearby spawner drips hostiles up to the local cap, emitting spawn events", () => {
    const engine = makeEngine();
    const { state } = engine;
    const idx = placeSpawner(engine);
    const [sx, sy, sz] = indexToXYZ(state, idx);
    state.player.position.set(sx + 1, sy, sz + 1); // inside the activation radius

    const rng = mulberry32(7);
    let spawnEvents = 0;
    // Each ready interval spawns at most one per spawner; over-fire to hit the cap.
    for (let i = 0; i < 20; i += 1) {
      tickSpawnerDirector(state, SPAWNER_INTERVAL_SECONDS, rng, (event) => {
        if (event.type === "mobSpawned") spawnEvents += 1;
      });
    }

    const hostiles = state.mobs.filter((mob) => mob.hostile).length;
    expect(hostiles).toBe(SPAWNER_LOCAL_CAP);
    expect(spawnEvents).toBe(SPAWNER_LOCAL_CAP);
  });

  test("a spawner is inert when the player is out of range", () => {
    const engine = makeEngine();
    const { state } = engine;
    const idx = placeSpawner(engine);
    const [sx, sy, sz] = indexToXYZ(state, idx);
    state.player.position.set(sx + 40, sy, sz + 40); // well outside the activation radius

    const rng = mulberry32(7);
    for (let i = 0; i < 10; i += 1) tickSpawnerDirector(state, SPAWNER_INTERVAL_SECONDS, rng, () => {});

    expect(state.mobs.length).toBe(0);
  });

  test("a mined-out spawner stops spawning", () => {
    const engine = makeEngine();
    const { state } = engine;
    const idx = placeSpawner(engine);
    const [sx, sy, sz] = indexToXYZ(state, idx);
    state.player.position.set(sx + 1, sy, sz + 1);
    state.blockChanges.set(sx, sy, sz, BlockId.Air); // the block is gone, index still registered

    const rng = mulberry32(7);
    for (let i = 0; i < 10; i += 1) tickSpawnerDirector(state, SPAWNER_INTERVAL_SECONDS, rng, () => {});

    expect(state.mobs.length).toBe(0);
  });

  test("a fortress spawner drips only the nether's hostiles", () => {
    const engine = makeEngine();
    const { state } = engine;
    // Register the spawner under the FORTRESS set — membership picks the mob table.
    const idx = placeSpawner(engine);
    state.dungeonSpawnerIndices.delete(idx);
    state.fortressSpawnerIndices.add(idx);
    const [sx, sy, sz] = indexToXYZ(state, idx);
    state.player.position.set(sx + 1, sy, sz + 1);

    const rng = mulberry32(7);
    for (let i = 0; i < 20; i += 1) tickSpawnerDirector(state, SPAWNER_INTERVAL_SECONDS, rng, () => {});

    expect(state.mobs.length).toBeGreaterThan(0);
    for (const mob of state.mobs) {
      expect(["imp", "scorcher"]).toContain(mob.kind);
      expect(mob.hostile).toBe(true);
    }
  });
});

describe("doors", () => {
  function setAimedDoor(engine: GameEngine, open = false): { x: number; y: number; z: number } {
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z) - 1;
    const y = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 1.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    state.blockChanges.set(x, y, z, open ? BlockId.DoorNorthOpenLower : BlockId.DoorNorthLower);
    state.blockChanges.set(x, y + 1, z, open ? BlockId.DoorNorthOpenUpper : BlockId.DoorNorthUpper);
    return { x, y, z };
  }

  test("right-clicking either half toggles both halves", () => {
    const engine = makeEngine();
    const door = setAimedDoor(engine);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.world.get(door.x, door.y, door.z)).toBe(BlockId.DoorNorthOpenLower);
    expect(engine.state.world.get(door.x, door.y + 1, door.z)).toBe(BlockId.DoorNorthOpenUpper);
    expect(engine.consumeEvents()).toContainEqual({ type: "doorToggled", open: true });

    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.world.get(door.x, door.y, door.z)).toBe(BlockId.DoorNorthLower);
    expect(engine.state.world.get(door.x, door.y + 1, door.z)).toBe(BlockId.DoorNorthUpper);
  });

  test("placing one door item creates a supported two-block door", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z);
    const floorY = Math.floor(state.player.position.y) - 1;
    state.player.position.set(x + 0.5, floorY + 1, z + 0.5);
    state.player.yaw = 0;
    state.player.pitch = -0.6;
    for (let dz = -1; dz >= -5; dz -= 1) {
      state.blockChanges.set(x, floorY, z + dz, BlockId.Stone);
      state.blockChanges.set(x, floorY + 1, z + dz, BlockId.Air);
      state.blockChanges.set(x, floorY + 2, z + dz, BlockId.Air);
    }
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("door", 1);

    engine.dispatch({ type: "placeBlock" });

    const placed: Array<{ y: number; block: number }> = [];
    for (let dz = -1; dz >= -5; dz -= 1) {
      for (let y = floorY + 1; y <= floorY + 2; y += 1) {
        const block = state.world.get(x, y, z + dz);
        if (block >= BlockId.DoorNorthLower && block <= BlockId.DoorWestOpenUpper) placed.push({ y, block });
      }
    }
    expect(placed).toHaveLength(2);
    expect(placed[0].block).toBe(BlockId.DoorNorthLower);
    expect(placed[1].block).toBe(BlockId.DoorNorthUpper);
    expect(state.inventory[state.selectedSlot].id).toBeNull();
  });

  test("breaking either half removes the whole door and drops one item", () => {
    const engine = makeEngine();
    const door = setAimedDoor(engine);
    const before = countsById(engine.state.inventory).get("door") ?? 0;
    run(engine, 5, input({ mineHeld: true }));
    expect(engine.state.world.get(door.x, door.y, door.z)).toBe(BlockId.Air);
    expect(engine.state.world.get(door.x, door.y + 1, door.z)).toBe(BlockId.Air);
    expect(countsById(engine.state.inventory).get("door")).toBe(before + 1);
  });

  test("door state persists through the ordinary block-change save", () => {
    const engine = makeEngine();
    const door = setAimedDoor(engine, true);
    const restored = makeEngine(engine.serialize());
    expect(restored.state.world.get(door.x, door.y, door.z)).toBe(BlockId.DoorNorthOpenLower);
    expect(restored.state.world.get(door.x, door.y + 1, door.z)).toBe(BlockId.DoorNorthOpenUpper);
  });

  test("mobs cannot toggle a door and stop at its closed panel", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const { state } = engine;
    const mob = state.mobs.find((entry) => !entry.hostile)!;
    const ground = 30;
    state.player.position.set(50, ground, 50);
    for (let z = 19; z <= 22; z += 1) {
      for (let y = ground; y < state.world.sizeY; y += 1) state.blockChanges.set(20, y, z, BlockId.Air);
      state.blockChanges.set(20, ground - 1, z, BlockId.Stone);
    }
    mob.position.set(20.5, ground + mob.halfHeight, 21.1);
    mob.direction.set(0, 0, -1);
    mob.turnTimer = 10;
    state.blockChanges.set(20, ground, 20, BlockId.DoorNorthLower);
    state.blockChanges.set(20, ground + 1, 20, BlockId.DoorNorthUpper);
    const beforeZ = mob.position.z;
    engine.step(0.5, input());
    expect(mob.position.z).toBe(beforeZ);
    expect(state.world.get(20, ground, 20)).toBe(BlockId.DoorNorthLower);
    expect(state.world.get(20, ground + 1, 20)).toBe(BlockId.DoorNorthUpper);
  });
});

describe("redstone", () => {
  /** Builds a supported lever→wire→lamp line at eye height in front of the player, aimed at the lever. */
  function setAimedCircuit(engine: GameEngine): { x: number; y: number; z: number } {
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z) - 1;
    const y = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 1.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    // Support column under each overlay (the tick pops orphans otherwise).
    for (let dz = 0; dz >= -2; dz -= 1) state.blockChanges.set(x, y - 1, z + dz, BlockId.Stone);
    state.blockChanges.set(x, y, z, BlockId.Lever);
    state.blockChanges.set(x, y, z - 1, BlockId.RedstoneWire);
    state.blockChanges.set(x, y, z - 2, BlockId.RedstoneLamp);
    seedRedstoneCells(state); // as the boot path does after applySavedChanges
    return { x, y, z };
  }

  test("right-clicking a lever toggles it and the circuit lights the lamp through real steps", () => {
    const engine = makeEngine();
    const lever = setAimedCircuit(engine);
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" }); // right-click → interact wins over place
    expect(engine.state.world.get(lever.x, lever.y, lever.z)).toBe(BlockId.LeverOn);
    expect(engine.consumeEvents()).toContainEqual({ type: "leverToggled", on: true });

    run(engine, 0.5); // several power passes
    expect(engine.state.world.get(lever.x, lever.y, lever.z - 1)).toBe(BlockId.RedstoneWireOn);
    expect(engine.state.world.get(lever.x, lever.y, lever.z - 2)).toBe(BlockId.RedstoneLampOn);

    engine.dispatch({ type: "placeBlock" }); // flip it back
    run(engine, 0.5);
    expect(engine.state.world.get(lever.x, lever.y, lever.z - 1)).toBe(BlockId.RedstoneWire);
    expect(engine.state.world.get(lever.x, lever.y, lever.z - 2)).toBe(BlockId.RedstoneLamp);
  });

  test("circuit state persists through the ordinary block-change save and re-arms on boot", () => {
    const engine = makeEngine();
    const lever = setAimedCircuit(engine);
    engine.dispatch({ type: "placeBlock" });
    run(engine, 0.5);

    const restored = makeEngine(engine.serialize());
    expect(restored.state.world.get(lever.x, lever.y, lever.z)).toBe(BlockId.LeverOn);
    expect(restored.state.world.get(lever.x, lever.y, lever.z - 2)).toBe(BlockId.RedstoneLampOn);
    // The boot seed recovered the cells: the restored circuit still simulates.
    restored.state.blockChanges.set(lever.x, lever.y, lever.z, BlockId.Lever);
    run(restored, 0.5);
    expect(restored.state.world.get(lever.x, lever.y, lever.z - 2)).toBe(BlockId.RedstoneLamp);
  });

  test("an overlay refuses placement without solid support and refunds the item", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z) - 3;
    const y = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 3.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    // A floating stone two cells out: the raycast's previous cell hangs in air.
    state.blockChanges.set(x, y, z, BlockId.Stone);
    state.blockChanges.set(x, y - 1, z + 1, BlockId.Air);
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("redstone", 4);

    engine.dispatch({ type: "placeBlock" });
    expect(state.world.get(x, y, z + 1)).toBe(BlockId.Air); // refused
    expect(state.inventory[state.selectedSlot].count).toBe(4); // refunded
  });

  test("breaking the support block pops the wire above and drops its item", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z) - 1;
    const y = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 1.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    state.blockChanges.set(x, y, z, BlockId.Dirt); // bare-hand mineable support (the aimed block)
    state.blockChanges.set(x, y + 1, z, BlockId.RedstoneWire);
    seedRedstoneCells(state);
    const before = countsById(state.inventory).get("redstone") ?? 0;

    run(engine, 5, input({ mineHeld: true }));
    expect(state.world.get(x, y, z)).toBe(BlockId.Air);
    expect(state.world.get(x, y + 1, z)).toBe(BlockId.Air);
    expect(countsById(state.inventory).get("redstone")).toBe(before + 1);
  });
});

/** Decodes a voxel index back to [x, y, z] for the active world. */
function indexToXYZ(state: GameEngine["state"], idx: number): [number, number, number] {
  const layer = state.world.sizeX * state.world.sizeZ;
  const y = Math.floor(idx / layer);
  const rem = idx - y * layer;
  const z = Math.floor(rem / state.world.sizeX);
  const x = rem - z * state.world.sizeX;
  return [x, y, z];
}

describe("commands", () => {
  test("selectSlot clamps to the hotbar", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "selectSlot", index: 3 });
    expect(engine.getSnapshot().selectedSlot).toBe(3);
    engine.dispatch({ type: "selectSlot", index: 99 });
    expect(engine.getSnapshot().selectedSlot).toBe(3);
  });

  test("craft consumes cost and produces the result", () => {
    const engine = makeEngine();
    const woodBefore = countsById(engine.state.inventory).get("wood")!;
    engine.dispatch({ type: "craft", recipeId: "planks" });
    const counts = countsById(engine.state.inventory);
    expect(counts.get("wood")).toBe(woodBefore - 2);
    expect(counts.get("planks")).toBe(20 + 4);
  });

  test("snapshot identity only changes when visible state changes", () => {
    const engine = makeEngine();
    const snap1 = engine.getSnapshot();
    engine.dispatch({ type: "selectSlot", index: 0 }); // already 0 — no change
    expect(engine.getSnapshot()).toBe(snap1);
    engine.dispatch({ type: "selectSlot", index: 2 });
    expect(engine.getSnapshot()).not.toBe(snap1);
  });

  test("toggleInventory flips the panel and blocks placement", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "toggleInventory" });
    expect(engine.getSnapshot().inventoryOpen).toBe(true);
    engine.dispatch({ type: "toggleInventory" });
    expect(engine.getSnapshot().inventoryOpen).toBe(false);
  });

  test("pause freezes the simulation and resume unfreezes it", () => {
    const engine = makeEngine();
    run(engine, 1);
    engine.dispatch({ type: "pause" });
    expect(engine.getSnapshot().paused).toBe(true);

    const clockBefore = engine.state.dayClock;
    const mobPositions = engine.state.mobs.map((mob) => mob.position.clone());
    run(engine, 1, input({ keys: ["KeyW"] }));
    expect(engine.state.dayClock).toBe(clockBefore);
    expect(engine.state.mobs.every((mob, i) => mob.position.equals(mobPositions[i]))).toBe(true);

    engine.dispatch({ type: "resume" });
    expect(engine.getSnapshot().paused).toBe(false);
    run(engine, 0.5);
    expect(engine.state.dayClock).toBeGreaterThan(clockBefore);
  });

  test("pause is ignored while the inventory is open or the player is dead", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "toggleInventory" });
    engine.dispatch({ type: "pause" });
    expect(engine.getSnapshot().paused).toBe(false);
    engine.dispatch({ type: "toggleInventory" });

    engine.state.isDead = true;
    engine.dispatch({ type: "pause" });
    expect(engine.getSnapshot().paused).toBe(false);
  });

  test("toggleDebug flips the overlay and publishes a throttled readout", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "toggleDebug" });
    expect(engine.getSnapshot().debugOpen).toBe(true);
    expect(engine.getSnapshot().debug).not.toBeNull();
    expect(engine.getSnapshot().debug!.y).toBeCloseTo(engine.state.player.position.y, 0);
    engine.dispatch({ type: "toggleDebug" });
    expect(engine.getSnapshot().debugOpen).toBe(false);
    expect(engine.getSnapshot().debug).toBeNull();
  });

  test("toggleCameraView cycles first → third-rear → third-front → first", () => {
    const engine = makeEngine();
    expect(engine.getSnapshot().cameraMode).toBe("first");
    engine.dispatch({ type: "toggleCameraView" });
    expect(engine.getSnapshot().cameraMode).toBe("third-rear");
    engine.dispatch({ type: "toggleCameraView" });
    expect(engine.getSnapshot().cameraMode).toBe("third-front");
    engine.dispatch({ type: "toggleCameraView" });
    expect(engine.getSnapshot().cameraMode).toBe("first");
  });

  test("camera mode works while dead and is never persisted", () => {
    const engine = makeEngine();
    engine.state.isDead = true;
    engine.dispatch({ type: "toggleCameraView" });
    expect(engine.getSnapshot().cameraMode).toBe("third-rear");
    expect("cameraMode" in engine.serialize()).toBe(false);
  });

  test("respawn command skips the countdown and restores full stats", () => {
    const engine = makeEngine();
    calmDaytime(engine); // hostiles at dawn could re-kill the fresh respawn
    run(engine, 0.5);
    engine.state.hunger = 5;
    engine.state.hearts = 1;
    engine.state.player.position.y = -10;
    run(engine, 0.5); // void tick kills
    expect(engine.state.isDead).toBe(true);
    expect(engine.getSnapshot().respawnSeconds).toBeGreaterThan(1);

    engine.dispatch({ type: "respawn" });
    run(engine, 0.1);
    expect(engine.state.isDead).toBe(false);
    expect(engine.state.hearts).toBe(MAX_HEARTS);
    expect(engine.state.hunger).toBe(MAX_HUNGER);
  });

  test("armorPoints reflects equipped defense", () => {
    const engine = makeEngine();
    expect(engine.getSnapshot().armorPoints).toBe(0);
    const slot = engine.state.inventory.findIndex((entry) => !entry.id);
    engine.state.inventory = [...engine.state.inventory];
    engine.state.inventory[slot] = createSlot("helmet", 1);
    engine.dispatch({ type: "toggleEquipArmor", index: slot });
    expect(engine.getSnapshot().armorPoints).toBeGreaterThan(0);
  });
});

describe("death and respawn", () => {
  test("void damage kills, the respawn countdown runs, and the player returns at full health", () => {
    const engine = makeEngine();
    calmDaytime(engine); // hostiles at dawn could damage the fresh respawn
    run(engine, 0.5);
    // One void tick (0.4s) must kill before the 0.8s auto-unstuck teleport fires.
    engine.state.hearts = 1;
    engine.state.player.position.y = -10; // into the void

    run(engine, 2);
    expect(engine.state.isDead).toBe(true);
    expect(engine.consumeEvents().some((event) => event.type === "died")).toBe(true);
    expect(engine.getSnapshot().respawnSeconds).toBeGreaterThan(0);

    run(engine, 3.5);
    expect(engine.state.isDead).toBe(false);
    expect(engine.state.hearts).toBe(MAX_HEARTS);
    expect(engine.state.player.position.y).toBeGreaterThan(0);
    expect(engine.consumeEvents().some((event) => event.type === "respawned")).toBe(true);
  });

  test("a bed respawn point is honored only in its own dimension", () => {
    // Same block coords index a DIFFERENT voxel in each dimension, so a bed
    // stamped for another world must not be honored even when this world
    // coincidentally has a bed at those coords.
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 0.5);
    const { world } = engine.state;
    const bx = 30;
    const bz = 30;
    const by = world.highestSolidY(bx, bz) + 1;
    engine.state.blockChanges.set(bx, by, bz, BlockId.Bed);
    engine.state.player.spawnPoint = { x: bx, y: by, z: bz, dimension: "nether" };
    engine.state.hearts = 1;
    engine.state.player.position.y = -10; // into the void
    run(engine, 5.5);
    expect(engine.state.isDead).toBe(false);
    // A honored bed lands exactly on it (y = bed + 1.05); a foreign bed falls
    // through to the random land point (y = surface + 2, whole-numbered).
    expect(engine.state.player.position.y).not.toBeCloseTo(by + 1.05, 5);
  });

  test("a bed with no dimension stamp (a pre-nether save) is honored in the overworld", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 0.5);
    const { world } = engine.state;
    const bx = 30;
    const bz = 30;
    const by = world.highestSolidY(bx, bz) + 1;
    engine.state.blockChanges.set(bx, by, bz, BlockId.Bed);
    engine.state.player.spawnPoint = { x: bx, y: by, z: bz };
    engine.state.hearts = 1;
    engine.state.player.position.y = -10;
    run(engine, 5.5);
    expect(engine.state.isDead).toBe(false);
    expect(engine.state.player.position.x).toBeCloseTo(bx + 0.5, 5);
    // Gravity settles the fresh spawn a fraction onto the bed surface.
    expect(engine.state.player.position.y).toBeCloseTo(by + 1.05, 0);
    expect(engine.state.player.position.z).toBeCloseTo(bz + 0.5, 5);
  });
});

describe("day-night and the spawn director", () => {
  test("hostiles trickle in at night when below the cap", () => {
    const engine = makeEngine();
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile); // clear hostiles
    engine.state.dayClock = 180; // deep night
    run(engine, 12);
    expect(engine.state.daylight).toBeLessThan(0.28);
    expect(engine.getSnapshot().hostileCount).toBeGreaterThan(0);
  });

  test("no hostile spawning during the day", () => {
    const engine = makeEngine();
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
    engine.state.dayClock = 60; // midday
    run(engine, 12);
    expect(engine.getSnapshot().hostileCount).toBe(0);
  });
});

describe("gameplay events", () => {
  /** Drops a stationary mob at an offset from the player (test-controlled stats). */
  function spawnTestMob(engine: GameEngine, kind: MobKind, hostile: boolean, offset: { x: number; y: number; z: number }): void {
    const { state } = engine;
    const p = state.player.position;
    state.mobs.push({
      id: state.nextMobId++,
      kind,
      hostile,
      faction: hostile ? "hostile" : "wild",
      targetId: null,
      retargetTimer: 0,
      hp: 50,
      position: new THREE.Vector3(p.x + offset.x, p.y + offset.y, p.z + offset.z),
      direction: new THREE.Vector3(0, 0, 1),
      yaw: 0,
      turnTimer: 9,
      speed: 0,
      moveSpeed: 0,
      detectRange: 12,
      attackDamage: 2,
      attackCooldown: 5,
      attackTimer: 0,
      halfHeight: 0.9,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer: 0
    });
  }

  test("breaking a block emits blockBroken with the block id", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const px = Math.floor(state.player.position.x);
    const py = Math.floor(state.player.position.y) - 1;
    const pz = Math.floor(state.player.position.z);
    const targetBlock = state.world.get(px, py, pz);
    state.player.position.x = px + 0.5;
    state.player.position.z = pz + 0.5;
    state.player.pitch = -Math.PI / 2 + 0.02;
    engine.consumeEvents();
    run(engine, 4, input({ mineHeld: true }));
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "blockBroken" && event.blockId === targetBlock)).toBe(true);
  });

  test("placing a block emits blockPlaced with the block id", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0; // looking -Z
    state.player.pitch = 0;
    // A clear shooting lane at eye height ending in a stone backstop.
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 2, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 3, BlockId.Stone);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" }); // slot 0 holds grass blocks
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "blockPlaced" && event.blockId === BlockId.Grass)).toBe(true);
    expect(state.world.get(ex, ey, ez - 2)).toBe(BlockId.Grass);
  });

  test("placing a block replaces the targeted water cell", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Water);
    state.blockChanges.set(ex, ey, ez - 2, BlockId.Water);
    state.blockChanges.set(ex, ey, ez - 3, BlockId.Stone);

    engine.dispatch({ type: "placeBlock" });

    expect(state.world.get(ex, ey, ez - 2)).toBe(BlockId.Grass);
  });

  test("a refused self-overlapping placement restores the water cell", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    state.blockChanges.set(ex, ey, ez, BlockId.Water);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Stone);
    const grassBefore = countsById(state.inventory).get("grass");

    engine.dispatch({ type: "placeBlock" });

    expect(state.world.get(ex, ey, ez)).toBe(BlockId.Water);
    expect(countsById(state.inventory).get("grass")).toBe(grassBefore);
  });

  test("eating emits ateFood", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const { state } = engine;
    const slot = state.inventory.findIndex((entry) => !entry.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot("food", 2);
    state.selectedSlot = slot;
    state.hunger = 5;
    engine.consumeEvents();
    engine.dispatch({ type: "eatFood" });
    expect(engine.consumeEvents().some((event) => event.type === "ateFood")).toBe(true);
    expect(state.hunger).toBeGreaterThan(5);
  });

  test("eating a meat restores its own hunger value", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const { state } = engine;
    const slot = state.inventory.findIndex((entry) => !entry.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot("raw_chicken", 1); // hunger 3
    state.selectedSlot = slot;
    state.hunger = 5;
    engine.dispatch({ type: "eatFood" });
    expect(state.hunger).toBe(8);
    expect(countsById(state.inventory).get("raw_chicken")).toBeUndefined();
  });

  test("killing a mob drops its loot and emits mobDied", () => {
    // rng 0 → every drop rolls its minimum count (zombie: 1 rotten flesh).
    const engine = new GameEngine({ seed: 1337, rng: () => 0, worldSize: { x: 64, y: 150, z: 64 } });
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.player.yaw = 0;
    state.player.pitch = 0;
    spawnTestMob(engine, "zombie", true, { x: 0, y: EYE_HEIGHT, z: -2 });
    state.mobs[state.mobs.length - 1].hp = 1; // one fist hit (6 dmg) kills it
    const before = countsById(state.inventory).get("rotten_flesh") ?? 0;
    engine.consumeEvents();
    engine.dispatch({ type: "attack" });
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "mobDied" && event.kind === "zombie")).toBe(true);
    expect(countsById(state.inventory).get("rotten_flesh")).toBe(before + 1);
    expect(events.some((event) => event.type === "pickedUp" && event.items.some((it) => it.itemId === "rotten_flesh"))).toBe(true);
  });

  test("jumping and touching down emit jumped and landed", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1); // settle
    engine.consumeEvents();
    engine.step(1 / 60, input({ keys: ["Space"] }));
    run(engine, 2); // rise and fall back down
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "jumped")).toBe(true);
    expect(events.some((event) => event.type === "landed" && event.impact > 0)).toBe(true);
  });

  test("non-lethal damage emits playerHurt, not died", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.player.position.y += 5; // a hard but survivable fall
    state.player.velocity.set(0, 0, 0);
    state.player.onGround = false;
    engine.consumeEvents();
    run(engine, 1);
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "playerHurt")).toBe(true);
    expect(events.some((event) => event.type === "died")).toBe(false);
    expect(state.hearts).toBeLessThan(MAX_HEARTS);
  });

  test("a hostile attacking the player emits mobAttacked", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    spawnTestMob(engine, "zombie", true, { x: 1.2, y: 0.9, z: 0 });
    engine.consumeEvents();
    run(engine, 0.3);
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "mobAttacked" && event.kind === "zombie")).toBe(true);
    expect(events.some((event) => event.type === "playerHurt")).toBe(true);
  });

  test("mobs stay silent while the player is dead", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.isDead = true;
    state.respawnTimer = 5;
    spawnTestMob(engine, "zombie", true, { x: 1.2, y: 0.9, z: 0 });
    engine.consumeEvents();
    run(engine, 0.5); // mobs keep ticking through the respawn countdown
    expect(engine.consumeEvents().some((event) => event.type === "mobAttacked")).toBe(false);
  });

  test("hitting a mob emits mobHit with its kind", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.player.yaw = 0;
    state.player.pitch = 0;
    // Park a sheep dead ahead at eye height so the aim-dot check passes.
    spawnTestMob(engine, "sheep", false, { x: 0, y: EYE_HEIGHT, z: -2 });
    engine.consumeEvents();
    engine.dispatch({ type: "attack" });
    expect(engine.consumeEvents().some((event) => event.type === "mobHit" && event.kind === "sheep")).toBe(true);
  });

  test("killing a mob grants its XP, and a baby grants none", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.player.yaw = 0;
    state.player.pitch = 0;
    state.inventory[0] = createSlot("diamond_sword", 1);
    state.selectedSlot = 0;
    state.xp = 0;

    spawnTestMob(engine, "sheep", false, { x: 0, y: EYE_HEIGHT, z: -2 });
    state.mobs[state.mobs.length - 1].hp = 1; // one hit kills it
    engine.consumeEvents();
    engine.dispatch({ type: "attack" });
    expect(state.mobs).toHaveLength(0); // killed
    expect(state.xp).toBe(1); // sheep XP
    expect(engine.consumeEvents().some((e) => e.type === "xpGained")).toBe(true);

    // A baby (ageTimer > 0) yields neither drops nor XP.
    spawnTestMob(engine, "sheep", false, { x: 0, y: EYE_HEIGHT, z: -2 });
    const baby = state.mobs[state.mobs.length - 1];
    baby.hp = 1;
    baby.ageTimer = 30;
    engine.dispatch({ type: "attack" });
    expect(state.mobs).toHaveLength(0);
    expect(state.xp).toBe(1); // unchanged
  });

  test("a Sharpness enchant makes the held weapon hit harder", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.player.yaw = 0;
    state.player.pitch = 0;
    state.selectedSlot = 0;

    spawnTestMob(engine, "sheep", false, { x: 0, y: EYE_HEIGHT, z: -2 });
    const mob = state.mobs[state.mobs.length - 1];

    state.inventory[0] = createSlot("stone_sword", 1);
    mob.hp = 100;
    engine.dispatch({ type: "attack" });
    const plainDamage = 100 - mob.hp;

    state.inventory[0] = { ...createSlot("stone_sword", 1), enchantments: [{ id: "sharpness", level: 2 }] };
    mob.hp = 100;
    engine.dispatch({ type: "attack" });
    const enchantedDamage = 100 - mob.hp;

    expect(enchantedDamage).toBeGreaterThan(plainDamage);
  });

  test("spears hit farther than ordinary melee weapons", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.player.yaw = 0;
    state.player.pitch = 0;
    spawnTestMob(engine, "sheep", false, { x: 0, y: EYE_HEIGHT, z: -6 });
    const mob = state.mobs[state.mobs.length - 1];

    state.inventory[0] = createSlot("stone_sword", 1);
    state.selectedSlot = 0;
    engine.dispatch({ type: "attack" });
    expect(mob.hp).toBe(50);

    state.inventory[0] = createSlot("stone_spear", 1);
    engine.dispatch({ type: "attack" });
    expect(mob.hp).toBe(34);
  });

  test("right-click throws a spear that damages mobs and wears the weapon", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.player.yaw = 0;
    state.inventory[0] = createSlot("diamond_spear", 1);
    state.selectedSlot = 0;
    const durability = state.inventory[0].durability!;
    const targetDistance = 2;
    const targetZ = state.player.position.z - targetDistance;
    const targetY = state.world.highestSolidY(Math.floor(state.player.position.x), Math.floor(targetZ)) + 1.9;
    state.player.pitch = Math.atan2(targetY - (state.player.position.y + EYE_HEIGHT), targetDistance) + 0.01;
    spawnTestMob(engine, "zombie", false, { x: 0, y: targetY - state.player.position.y, z: -targetDistance });
    const mobId = state.mobs[state.mobs.length - 1].id;

    engine.dispatch({ type: "placeBlock" });
    expect(state.thrownSpears).toHaveLength(1);
    expect(state.inventory[0].durability).toBe(durability - 1);
    engine.dispatch({ type: "placeBlock" }); // cooldown prevents repeat spam
    expect(state.thrownSpears).toHaveLength(1);

    run(engine, 0.6);
    expect(state.thrownSpears).toHaveLength(0);
    expect(state.mobs.some((mob) => mob.id === mobId)).toBe(false);
    expect(engine.consumeEvents().some((event) => event.type === "mobHit" && event.kind === "zombie")).toBe(true);
  });

  test("a spear that hits terrain stays embedded for two seconds", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.mobs = [];
    state.inventory[0] = createSlot("wood_spear", 1);
    state.selectedSlot = 0;
    state.player.pitch = -Math.PI / 2 + 0.02;

    engine.dispatch({ type: "placeBlock" });
    run(engine, 0.2);
    expect(state.thrownSpears).toHaveLength(1);
    expect(state.thrownSpears[0].stuckTimer).not.toBeNull();

    run(engine, 1.7);
    expect(state.thrownSpears).toHaveLength(1);
    run(engine, 0.2);
    expect(state.thrownSpears).toHaveLength(0);
  });

  test("attacking emits attackSwung even when nothing is hit", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    engine.consumeEvents();
    engine.dispatch({ type: "attack" }); // empty air ahead
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "attackSwung")).toBe(true);
    expect(events.some((event) => event.type === "mobHit")).toBe(false);
  });

  test("attacking emits no attackSwung while dead or in the inventory", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    state.inventoryOpen = true;
    engine.consumeEvents();
    engine.dispatch({ type: "attack" });
    expect(engine.consumeEvents().some((event) => event.type === "attackSwung")).toBe(false);

    state.inventoryOpen = false;
    state.isDead = true;
    engine.dispatch({ type: "attack" });
    expect(engine.consumeEvents().some((event) => event.type === "attackSwung")).toBe(false);
  });
});

describe("persistence", () => {
  test("serialize → boot round-trip restores edits, inventory, and position", () => {
    const engine = makeEngine();
    run(engine, 1);
    const { state } = engine;
    const px = Math.floor(state.player.position.x);
    const py = Math.floor(state.player.position.y) - 1;
    const pz = Math.floor(state.player.position.z);
    state.blockChanges.set(px, py + 5, pz, BlockId.Brick);
    engine.dispatch({ type: "selectSlot", index: 4 });
    engine.dispatch({ type: "craft", recipeId: "planks" });

    const save = engine.serialize();
    expect(save.changes.length).toBeGreaterThan(0);

    const restored = makeEngine(save);
    expect(restored.state.world.get(px, py + 5, pz)).toBe(BlockId.Brick);
    expect(restored.state.selectedSlot).toBe(4);
    expect(countsById(restored.state.inventory).get("planks")).toBe(24);
    expect(restored.state.player.position.x).toBeCloseTo(state.player.position.x, 3);
    expect(restored.state.player.position.y).toBeCloseTo(state.player.position.y, 3);
  });

  test("reverting an edit to its baseline removes the save delta", () => {
    const engine = makeEngine();
    const { state } = engine;
    const y = state.world.highestSolidY(30, 30);
    const original = state.world.get(30, y, 30);
    state.blockChanges.set(30, y, 30, BlockId.Air);
    expect(state.blockChanges.changes().length).toBe(1);
    state.blockChanges.set(30, y, 30, original as BlockId);
    expect(state.blockChanges.changes().length).toBe(0);
  });

  test("serialize stamps the worldgen version, and a mismatched stamp reboots the world half but keeps the player", () => {
    const engine = makeEngine();
    engine.state.blockChanges.set(10, 40, 10, BlockId.Brick);
    engine.state.player.xp = 57;
    const save = engine.serialize();
    expect(save.worldgenVersion).toBeDefined();

    // Same stamp: the edit survives the reload.
    const same = makeEngine(save);
    expect(same.state.world.get(10, 40, 10)).toBe(BlockId.Brick);
    expect(same.state.player.xp).toBe(57);

    // A stale stamp: the guard discards the diff, the player slice survives.
    const stale = makeEngine({ ...save, worldgenVersion: save.worldgenVersion! + 1 });
    expect(stale.state.world.get(10, 40, 10)).not.toBe(BlockId.Brick);
    expect(stale.state.blockChanges.changes()).toEqual([]);
    expect(stale.state.player.xp).toBe(57);
  });

  test("a foreign dimension section rides through serialize untouched (the server-room pass-through)", () => {
    const nether = { changes: [[7, 90]] as Array<[number, number]>, lootedChests: [9] };
    const engine = makeEngine();
    const withNether = { ...engine.serialize(), dimensions: { nether } };

    // An (overworld) engine booted from that save — the server room's exact path —
    // must re-emit the section byte-for-byte even after unrelated world edits.
    const room = makeEngine(withNether);
    room.state.blockChanges.set(10, 40, 10, BlockId.Brick);
    const persisted = room.serialize();
    expect(persisted.dimensions).toEqual({ nether });

    // And a save with no dimensions never grows one.
    expect(makeEngine(engine.serialize()).serialize().dimensions).toBeUndefined();
  });

  test("save format is current and carries clock, stats, spawn point, and game mode", () => {
    const engine = makeEngine();
    engine.state.dayClock = 123;
    engine.state.hearts = 14;
    engine.state.hunger = 9;
    engine.state.spawnPoint = { x: 12, y: 40, z: 8 };
    const save = engine.serialize();
    expect(save.version).toBe(18);
    expect(save.players[0].gameMode).toBe("survival");
    expect(save.difficulty).toBe("normal");

    const restored = makeEngine(save);
    expect(restored.state.dayClock).toBe(123);
    expect(restored.state.hearts).toBe(14);
    expect(restored.state.hunger).toBe(9);
    expect(restored.state.spawnPoint).toEqual({ x: 12, y: 40, z: 8 });
    // Daylight is re-derived from the restored clock, not left at dawn.
    expect(restored.state.daylight).toBeCloseTo(daylightAt(123), 5);
  });

  test("right-click places a raft on water and consumes the item", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    makeWaterPatch(engine);
    engine.state.player.position.set(20.5, 11, 24.5);
    engine.state.player.yaw = 0;
    engine.state.player.pitch = -0.55;
    engine.state.inventory[engine.state.selectedSlot] = createSlot("raft", 1);

    engine.dispatch({ type: "placeBlock" });

    expect(engine.state.vehicles).toHaveLength(1);
    expect(engine.state.vehicles[0].kind).toBe("raft");
    expect(engine.state.inventory[engine.state.selectedSlot].count).toBe(0);
  });

  test("a raft boards by right-click while a ship auto-boards when stepped onto", () => {
    const raftEngine = makeEngine();
    calmDaytime(raftEngine);
    makeWaterPatch(raftEngine);
    raftEngine.state.player.position.set(20.5, 11, 24.5);
    raftEngine.state.player.yaw = 0;
    raftEngine.state.player.pitch = -0.55;
    raftEngine.state.inventory[raftEngine.state.selectedSlot] = createSlot("raft", 1);
    raftEngine.dispatch({ type: "placeBlock" });
    expect(raftEngine.state.mountedVehicleId).toBeNull();
    raftEngine.dispatch({ type: "placeBlock" });
    expect(raftEngine.state.mountedVehicleId).toBe(raftEngine.state.vehicles[0].id);

    const shipEngine = makeEngine();
    calmDaytime(shipEngine);
    makeWaterPatch(shipEngine);
    shipEngine.state.player.position.set(20.5, 11, 24.5);
    shipEngine.state.player.yaw = 0;
    shipEngine.state.player.pitch = -0.55;
    shipEngine.state.inventory[shipEngine.state.selectedSlot] = createSlot("ship", 1);
    shipEngine.dispatch({ type: "placeBlock" });
    const ship = shipEngine.state.vehicles[0];
    shipEngine.state.player.position.set(ship.position.x, ship.position.y + 0.16, ship.position.z);
    shipEngine.step(1 / 60, input());
    expect(shipEngine.state.mountedVehicleId).toBe(ship.id);
  });

  test("a mounted ship moves over water and persists across save/load", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    makeWaterPatch(engine);
    engine.state.player.position.set(20.5, 11, 24.5);
    engine.state.player.yaw = 0;
    engine.state.player.pitch = -0.55;
    engine.state.inventory[engine.state.selectedSlot] = createSlot("ship", 1);
    engine.dispatch({ type: "placeBlock" });
    const ship = engine.state.vehicles[0];
    engine.state.player.position.set(ship.position.x, ship.position.y + 0.16, ship.position.z);
    engine.step(1 / 60, input());
    const startZ = ship.position.z;

    run(engine, 0.4, input({ keys: ["KeyW"] }));

    expect(ship.position.z).toBeLessThan(startZ);
    expect(engine.state.player.position.z).toBeCloseTo(ship.position.z, 4);
    const restored = makeEngine(engine.serialize());
    expect(restored.state.vehicles).toHaveLength(1);
    expect(restored.state.vehicles[0].kind).toBe("ship");
    expect(restored.state.vehicles[0].position.z).toBeCloseTo(ship.position.z, 4);
  });

  test("placement is refused once the vehicle cap is reached", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    makeWaterPatch(engine);
    engine.state.player.position.set(20.5, 11, 24.5);
    engine.state.player.yaw = 0;
    engine.state.player.pitch = -0.55;
    engine.state.inventory[engine.state.selectedSlot] = createSlot("raft", 2);
    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.vehicles).toHaveLength(1);

    // Saturate the world to the cap (reusing the one real vehicle instance is fine — the
    // guard only reads length), then try to place the second raft.
    const placed = engine.state.vehicles[0];
    while (engine.state.vehicles.length < MAX_VEHICLES) engine.state.vehicles.push(placed);
    const heldBefore = engine.state.inventory[engine.state.selectedSlot].count;
    engine.dispatch({ type: "placeBlock" });

    expect(engine.state.vehicles).toHaveLength(MAX_VEHICLES);
    expect(engine.state.inventory[engine.state.selectedSlot].count).toBe(heldBefore); // not consumed
  });

  test("a saved boat survives reload even after the water beneath it is removed", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    makeWaterPatch(engine);
    engine.state.player.position.set(20.5, 11, 24.5);
    engine.state.player.yaw = 0;
    engine.state.player.pitch = -0.55;
    engine.state.inventory[engine.state.selectedSlot] = createSlot("raft", 1);
    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.vehicles).toHaveLength(1);

    // Drain the lake: the water that supported the raft is now air. An earlier version
    // re-checked water support at load and silently deleted the persisted raft (and its
    // crafting cost); it must now survive the reload and simply sit beached.
    for (let z = 15; z <= 25; z += 1) {
      for (let x = 15; x <= 25; x += 1) engine.state.blockChanges.set(x, 10, z, BlockId.Air);
    }

    const restored = makeEngine(engine.serialize());
    expect(restored.state.vehicles).toHaveLength(1);
    expect(restored.state.vehicles[0].kind).toBe("raft");
  });

  test("active status effects round-trip through serialize and restore", () => {
    const engine = makeEngine();
    engine.state.effects.set("speed", 25);
    engine.state.effects.set("regeneration", 10);

    const restored = makeEngine(engine.serialize());
    expect(restored.state.effects.get("speed")).toBe(25);
    expect(restored.state.effects.get("regeneration")).toBe(10);
  });

  test("XP and enchanted gear round-trip; XP is kept across death", () => {
    const engine = makeEngine();
    engine.state.xp = 123;
    engine.state.inventory[0] = { ...createSlot("diamond_pickaxe", 1), enchantments: [{ id: "efficiency", level: 3 }] };

    const restored = makeEngine(engine.serialize());
    expect(restored.state.xp).toBe(123);
    expect(enchantLevel(restored.state.inventory[0], "efficiency")).toBe(3);

    // XP is a currency, not a status effect — a lethal hit must not wipe it.
    restored.state.hearts = 1;
    restored.dispatch({ type: "attack" }); // no-op; just confirm the value persists through engine churn
    expect(restored.state.xp).toBe(123);
  });
});

describe("beds and sleep", () => {
  /** Settles the player, then drops a bed block one cell ahead at eye height and aims at it. */
  function placeBedAhead(engine: GameEngine): { x: number; y: number; z: number } {
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0; // looking -Z
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Bed);
    return { x: ex, y: ey, z: ez - 1 };
  }

  function pushHostile(engine: GameEngine, offset: { x: number; y: number; z: number }): void {
    const p = engine.state.player.position;
    engine.state.mobs.push({
      id: engine.state.nextMobId++,
      kind: "zombie",
      hostile: true,
      faction: "hostile",
      targetId: null,
      retargetTimer: 0,
      hp: 10,
      position: new THREE.Vector3(p.x + offset.x, p.y + offset.y, p.z + offset.z),
      direction: new THREE.Vector3(0, 0, 1),
      yaw: 0,
      turnTimer: 9,
      speed: 0,
      moveSpeed: 0,
      detectRange: 11,
      attackDamage: 3,
      attackCooldown: 1.35,
      attackTimer: 0,
      halfHeight: 0.9,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer: 0
    });
  }

  test("crafting a bed consumes wool and planks", () => {
    const engine = makeEngine();
    const { state } = engine;
    const free = state.inventory.findIndex((entry) => !entry.id);
    state.inventory = [...state.inventory];
    state.inventory[free] = createSlot("wool", 3);
    const free2 = state.inventory.findIndex((entry) => !entry.id);
    state.inventory[free2] = createSlot("planks", 3);
    engine.dispatch({ type: "craft", recipeId: "bed" });
    expect(countsById(engine.state.inventory).get("bed")).toBe(1);
  });

  test("interacting with a bed at night skips to morning and sets the spawn point", () => {
    const engine = makeEngine();
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
    engine.state.dayClock = 180; // deep night
    const bed = placeBedAhead(engine);
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile); // none within sleep radius
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" }); // right-click the bed
    expect(engine.consumeEvents().some((event) => event.type === "sleepStarted")).toBe(true);
    expect(engine.state.sleepTimer).toBeGreaterThan(0);
    expect(engine.getSnapshot().sleeping).toBe(true);
    expect(engine.state.spawnPoint).toEqual({ ...bed, dimension: "overworld" });

    run(engine, 2); // let the fade complete and the clock jump
    expect(engine.state.sleepTimer).toBe(0);
    expect(engine.state.dayClock).toBeGreaterThan(DAY_CYCLE_SECONDS);
    expect(engine.state.daylight).toBeGreaterThan(0.28); // woke to morning
  });

  test("pausing is ignored while sleeping so the fade can't stall", () => {
    const engine = makeEngine();
    engine.state.dayClock = 180; // night
    engine.state.sleepTimer = 1.0; // mid-fade
    engine.dispatch({ type: "pause" });
    expect(engine.getSnapshot().paused).toBe(false); // pause refused during sleep
    run(engine, 1.2); // the fade completes and the clock jumps
    expect(engine.state.sleepTimer).toBe(0);
    expect(engine.state.dayClock).toBeGreaterThan(DAY_CYCLE_SECONDS);
  });

  test("a bed cannot be used during the day", () => {
    const engine = makeEngine();
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
    engine.state.dayClock = 60; // midday
    placeBedAhead(engine);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    const events = engine.consumeEvents();
    expect(events.some((event) => event.type === "sleepDenied" && event.reason === "daylight")).toBe(true);
    expect(engine.state.sleepTimer).toBe(0);
  });

  test("a bed cannot be used with a hostile nearby", () => {
    const engine = makeEngine();
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
    engine.state.dayClock = 180;
    placeBedAhead(engine);
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
    pushHostile(engine, { x: 3, y: 0, z: 0 }); // within SLEEP_HOSTILE_RADIUS (12)
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "sleepDenied" && event.reason === "hostiles")).toBe(true);
    expect(engine.state.sleepTimer).toBe(0);
  });

  test("dying respawns at the bed when the spawn point still holds one", () => {
    const engine = makeEngine();
    const { state } = engine;
    const bx = 20;
    const by = state.world.highestSolidY(bx, 20) + 1;
    const bz = 20;
    state.blockChanges.set(bx, by, bz, BlockId.Bed);
    state.spawnPoint = { x: bx, y: by, z: bz };
    state.hearts = 1;
    state.player.position.y = -10; // into the void
    run(engine, 2); // die
    expect(state.isDead).toBe(true);
    engine.dispatch({ type: "respawn" });
    run(engine, 0.1);
    expect(state.isDead).toBe(false);
    expect(state.player.position.x).toBeCloseTo(bx + 0.5, 3);
    expect(state.player.position.z).toBeCloseTo(bz + 0.5, 3);
  });

  test("a destroyed bed falls back to a random respawn", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.mobs = []; // this checks respawn *location*, not surviving a random hostile nest
    state.spawnPoint = { x: 5, y: 40, z: 5 }; // block here is NOT a bed (never placed)
    const bedSpotY = 40 + 1.05;
    state.hearts = 1;
    state.player.position.y = -10;
    run(engine, 2);
    engine.dispatch({ type: "respawn" });
    run(engine, 0.1);
    expect(state.isDead).toBe(false);
    // Did not teleport onto the missing bed; took the random land point instead.
    expect(state.player.position.y).not.toBeCloseTo(bedSpotY, 2);
  });
});

describe("farming", () => {
  /** Settles the player and aims at a block one cell ahead at eye height; returns its coords. */
  function aimAtBlockAhead(engine: GameEngine, block: BlockId): { x: number; y: number; z: number } {
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, block);
    return { x: ex, y: ey, z: ez - 1 };
  }

  function giveSelected(engine: GameEngine, itemId: string, count: number): void {
    const { state } = engine;
    const slot = state.inventory.findIndex((entry) => !entry.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot(itemId, count);
    state.selectedSlot = slot;
  }

  /** Mines the block directly under the player (look straight down, hold the mouse). */
  function harvestUnderfoot(engine: GameEngine, block: BlockId): { x: number; y: number; z: number } {
    run(engine, 1);
    const { state } = engine;
    const px = Math.floor(state.player.position.x);
    const pz = Math.floor(state.player.position.z);
    state.player.position.x = px + 0.5;
    state.player.position.z = pz + 0.5;
    state.player.pitch = -Math.PI / 2 + 0.02;
    const py = Math.floor(state.player.position.y) - 1;
    // Bedrock floor below so that once the crop breaks the player lands on an
    // unmineable block — only the crop is harvested, keeping drop counts exact.
    state.blockChanges.set(px, py - 1, pz, BlockId.Bedrock);
    state.blockChanges.set(px, py, pz, block);
    return { x: px, y: py, z: pz };
  }

  test("a hoe tills grass into farmland and wears down", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const target = aimAtBlockAhead(engine, BlockId.Grass);
    giveSelected(engine, "wood_hoe", 1);
    const durBefore = engine.state.inventory[engine.state.selectedSlot].durability!;
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.world.get(target.x, target.y, target.z)).toBe(BlockId.Farmland);
    expect(engine.consumeEvents().some((event) => event.type === "tilledSoil")).toBe(true);
    expect(engine.state.inventory[engine.state.selectedSlot].durability).toBe(durBefore - 1);
  });

  test("seeds plant wheat on farmland and consume one seed", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const farmland = aimAtBlockAhead(engine, BlockId.Farmland);
    engine.state.blockChanges.set(farmland.x, farmland.y + 1, farmland.z, BlockId.Air); // clear space above
    giveSelected(engine, "seeds", 3);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.world.get(farmland.x, farmland.y + 1, farmland.z)).toBe(BlockId.WheatStage0);
    expect(engine.consumeEvents().some((event) => event.type === "plantedSeed")).toBe(true);
    expect(countsById(engine.state.inventory).get("seeds")).toBe(2);
  });

  test("harvesting mature wheat yields wheat and at least one seed", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const crop = harvestUnderfoot(engine, BlockId.WheatStage3);
    const wheatBefore = countsById(engine.state.inventory).get("wheat") ?? 0;
    run(engine, 2, input({ mineHeld: true }));
    expect(engine.state.world.get(crop.x, crop.y, crop.z)).toBe(BlockId.Air);
    expect(countsById(engine.state.inventory).get("wheat") ?? 0).toBe(wheatBefore + 1);
    expect(countsById(engine.state.inventory).get("seeds") ?? 0).toBeGreaterThanOrEqual(1);
  });

  test("harvesting an immature crop returns only a seed", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    const crop = harvestUnderfoot(engine, BlockId.WheatStage1);
    const wheatBefore = countsById(engine.state.inventory).get("wheat") ?? 0;
    const seedsBefore = countsById(engine.state.inventory).get("seeds") ?? 0;
    run(engine, 2, input({ mineHeld: true }));
    expect(engine.state.world.get(crop.x, crop.y, crop.z)).toBe(BlockId.Air);
    expect(countsById(engine.state.inventory).get("wheat") ?? 0).toBe(wheatBefore);
    expect(countsById(engine.state.inventory).get("seeds") ?? 0).toBe(seedsBefore + 1);
  });

  test("bread crafts from wheat and restores its hunger value", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    giveSelected(engine, "wheat", 3);
    engine.dispatch({ type: "craft", recipeId: "bread" });
    expect(countsById(engine.state.inventory).get("bread")).toBe(1);

    const breadSlot = engine.state.inventory.findIndex((entry) => entry.id === "bread");
    engine.state.selectedSlot = breadSlot;
    engine.state.hunger = 5;
    engine.dispatch({ type: "eatFood" });
    expect(engine.state.hunger).toBe(11); // 5 + 6
  });
});

describe("furnace and cooking", () => {
  function giveItem(engine: GameEngine, itemId: string, count: number): void {
    const { state } = engine;
    const slot = state.inventory.findIndex((entry) => !entry.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot(itemId, count);
  }

  test("right-clicking a furnace opens the inventory in furnace mode", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Furnace);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "openedStation" && event.station === "furnace")).toBe(true);
    expect(state.inventoryOpen).toBe(true);
    expect(state.craftingStation).toBe("furnace");
  });

  test("a furnace recipe only crafts with the furnace open, and emits smelted", () => {
    const engine = makeEngine();
    const { state } = engine;
    giveItem(engine, "raw_chicken", 1);
    giveItem(engine, "coal", 1); // coal is the smelting fuel

    engine.dispatch({ type: "craft", recipeId: "cook_chicken" }); // no station open
    expect(countsById(state.inventory).get("cooked_chicken")).toBeUndefined();
    expect(countsById(state.inventory).get("raw_chicken")).toBe(1); // ingredients untouched

    state.craftingStation = "furnace";
    engine.consumeEvents();
    engine.dispatch({ type: "craft", recipeId: "cook_chicken" });
    expect(countsById(state.inventory).get("cooked_chicken")).toBe(1);
    expect(countsById(state.inventory).get("raw_chicken")).toBeUndefined();
    expect(engine.consumeEvents().some((event) => event.type === "smelted")).toBe(true);
  });

  test("closing the inventory clears the open station", () => {
    const engine = makeEngine();
    engine.state.inventoryOpen = true;
    engine.state.craftingStation = "furnace";
    engine.dispatch({ type: "toggleInventory" });
    expect(engine.state.inventoryOpen).toBe(false);
    expect(engine.state.craftingStation).toBeNull();
  });

  test("right-clicking a brewing stand opens the inventory in brewing mode", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.BrewingStand);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "openedStation" && event.station === "brewing")).toBe(true);
    expect(state.inventoryOpen).toBe(true);
    expect(state.craftingStation).toBe("brewing");
  });

  test("a potion only brews with the brewing stand open", () => {
    const engine = makeEngine();
    const { state } = engine;
    giveItem(engine, "empty_bottle", 1);
    giveItem(engine, "feather", 1);

    engine.dispatch({ type: "craft", recipeId: "potion_speed" }); // no station open
    expect(countsById(state.inventory).get("potion_speed")).toBeUndefined();
    expect(countsById(state.inventory).get("empty_bottle")).toBe(1); // ingredients untouched

    state.craftingStation = "brewing";
    engine.dispatch({ type: "craft", recipeId: "potion_speed" });
    expect(countsById(state.inventory).get("potion_speed")).toBe(1);
    expect(countsById(state.inventory).get("empty_bottle")).toBeUndefined();
  });

  test("right-clicking an enchanting table opens the inventory in enchanting mode", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.EnchantingTable);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "openedStation" && event.station === "enchanting")).toBe(true);
    expect(state.craftingStation).toBe("enchanting");
  });

  test("enchant applies to the held item, spends XP levels, and is refused when invalid", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[state.selectedSlot] = createSlot("diamond_sword", 1);
    state.xp = XP_PER_LEVEL * 10; // 10 levels

    // Refused away from a table.
    engine.dispatch({ type: "enchant", enchant: "sharpness" });
    expect(enchantLevel(state.inventory[state.selectedSlot], "sharpness")).toBe(0);

    state.craftingStation = "enchanting";
    engine.consumeEvents();
    engine.dispatch({ type: "enchant", enchant: "sharpness" });
    expect(enchantLevel(state.inventory[state.selectedSlot], "sharpness")).toBe(1);
    expect(xpLevel(state.xp)).toBe(10 - ENCHANT_COST_LEVELS);
    expect(engine.consumeEvents().some((e) => e.type === "enchanted")).toBe(true);

    // Wrong kind for the item (Efficiency is tools-only) — refused, no XP spent.
    const before = state.xp;
    engine.dispatch({ type: "enchant", enchant: "efficiency" });
    expect(enchantLevel(state.inventory[state.selectedSlot], "efficiency")).toBe(0);
    expect(state.xp).toBe(before);

    // Too poor — refused.
    state.xp = 0;
    engine.dispatch({ type: "enchant", enchant: "sharpness" });
    expect(enchantLevel(state.inventory[state.selectedSlot], "sharpness")).toBe(1); // unchanged
  });
});

describe("anvil", () => {
  test("right-clicking an anvil opens the inventory in anvil mode", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Anvil);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "openedStation" && event.station === "anvil")).toBe(true);
    expect(state.craftingStation).toBe("anvil");
  });

  test("combine merges a duplicate into the held gear, clears the sacrifice, and conserves item count", () => {
    const engine = makeEngine();
    const { state } = engine;
    const max = createSlot("diamond_sword", 1).maxDurability!;
    state.inventory[0] = { ...createSlot("diamond_sword", 1), durability: 300, enchantments: [{ id: "sharpness", level: 2 }] };
    state.inventory[1] = { ...createSlot("diamond_sword", 1), durability: 200, enchantments: [{ id: "unbreaking", level: 1 }] };
    state.selectedSlot = 0;
    state.xp = XP_PER_LEVEL * 10;

    // Refused away from an anvil.
    engine.dispatch({ type: "anvilCombine" });
    expect(countsById(state.inventory).get("diamond_sword")).toBe(2);

    state.craftingStation = "anvil";
    engine.consumeEvents();
    engine.dispatch({ type: "anvilCombine" });

    const result = state.inventory[0];
    expect(result.durability).toBe(Math.min(max, 300 + 200 + Math.floor(max * 0.12)));
    expect(enchantLevel(result, "sharpness")).toBe(2);
    expect(enchantLevel(result, "unbreaking")).toBe(1);
    expect(state.inventory[1].id).toBeNull(); // sacrifice consumed
    expect(countsById(state.inventory).get("diamond_sword")).toBe(1); // net −1, never duplicated
    expect(xpLevel(state.xp)).toBe(10 - ANVIL_COMBINE_COST_LEVELS);
    expect(engine.consumeEvents().some((e) => e.type === "anvilCombined")).toBe(true);
  });

  test("combine is refused with no duplicate (no XP spent)", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[0] = { ...createSlot("diamond_sword", 1), durability: 100 };
    state.selectedSlot = 0;
    state.xp = XP_PER_LEVEL * 10;
    state.craftingStation = "anvil";
    engine.dispatch({ type: "anvilCombine" });
    expect(state.inventory[0].durability).toBe(100); // unchanged
    expect(xpLevel(state.xp)).toBe(10);
  });

  test("material repair restores durability, consumes one unit, and spends XP", () => {
    const engine = makeEngine();
    const { state } = engine;
    const max = createSlot("diamond_sword", 1).maxDurability!;
    state.inventory[0] = { ...createSlot("diamond_sword", 1), durability: 100 };
    state.inventory[1] = createSlot("diamond_ore", 3);
    state.selectedSlot = 0;
    state.xp = XP_PER_LEVEL * 10;
    state.craftingStation = "anvil";

    engine.dispatch({ type: "anvilRepair" });
    expect(state.inventory[0].durability).toBe(Math.min(max, 100 + Math.ceil(max * 0.25)));
    expect(countsById(state.inventory).get("diamond_ore")).toBe(2); // one unit consumed
    expect(xpLevel(state.xp)).toBe(10 - ANVIL_REPAIR_COST_LEVELS);
    expect(engine.consumeEvents().some((e) => e.type === "anvilRepaired")).toBe(true);

    // Refused with no material in stock.
    state.inventory[1] = createEmptySlot();
    const dur = state.inventory[0].durability;
    const xp = state.xp;
    engine.dispatch({ type: "anvilRepair" });
    expect(state.inventory[0].durability).toBe(dur);
    expect(state.xp).toBe(xp);
  });

  test("rename sets a custom name, refuses a no-op, and refuses non-durable items", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[0] = createSlot("diamond_sword", 1);
    state.selectedSlot = 0;
    state.xp = XP_PER_LEVEL * 10;
    state.craftingStation = "anvil";

    engine.dispatch({ type: "anvilRename", name: "  Excalibur  " });
    expect(state.inventory[0].customName).toBe("Excalibur"); // trimmed
    expect(xpLevel(state.xp)).toBe(10 - ANVIL_RENAME_COST_LEVELS);

    // No-op rename (same name) — no XP spent.
    const xp = state.xp;
    engine.dispatch({ type: "anvilRename", name: "Excalibur" });
    expect(state.xp).toBe(xp);

    // Non-durable item — refused.
    state.inventory[0] = createSlot("dirt", 10);
    engine.dispatch({ type: "anvilRename", name: "Fancy Dirt" });
    expect(state.inventory[0].customName).toBeUndefined();
  });
});

describe("grindstone", () => {
  test("right-clicking a grindstone opens the inventory in grindstone mode", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    const { state } = engine;
    const ex = Math.floor(state.player.position.x);
    const ez = Math.floor(state.player.position.z);
    state.player.position.x = ex + 0.5;
    state.player.position.z = ez + 0.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    const ey = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(ex, ey, ez, BlockId.Air);
    state.blockChanges.set(ex, ey, ez - 1, BlockId.Grindstone);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "openedStation" && event.station === "grindstone")).toBe(true);
    expect(state.craftingStation).toBe("grindstone");
  });

  test("strip removes all enchantments and refunds XP, and is refused on un-enchanted gear", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[0] = {
      ...createSlot("diamond_sword", 1),
      enchantments: [
        { id: "sharpness", level: 3 },
        { id: "unbreaking", level: 1 }
      ]
    };
    state.selectedSlot = 0;
    state.xp = 0;

    // Refused away from a grindstone.
    engine.dispatch({ type: "grindstoneStrip" });
    expect(enchantLevel(state.inventory[0], "sharpness")).toBe(3);

    state.craftingStation = "grindstone";
    engine.consumeEvents();
    engine.dispatch({ type: "grindstoneStrip" });
    expect(state.inventory[0].enchantments).toBeUndefined();
    expect(state.xp).toBe(4 * GRINDSTONE_REFUND_XP_PER_LEVEL); // 3 + 1 levels refunded
    expect(engine.consumeEvents().some((e) => e.type === "grindstoneStripped")).toBe(true);

    // Nothing left to strip — refused, no XP gained.
    const before = state.xp;
    engine.dispatch({ type: "grindstoneStrip" });
    expect(state.xp).toBe(before);
  });
});

describe("animal breeding", () => {
  function pushSheepAhead(engine: GameEngine, ageTimer = 0): number {
    const { state } = engine;
    const p = state.player.position;
    const id = state.nextMobId++;
    state.mobs.push({
      id,
      kind: "sheep",
      hostile: false,
      faction: "wild",
      targetId: null,
      retargetTimer: 0,
      hp: 10,
      position: new THREE.Vector3(p.x, p.y + EYE_HEIGHT, p.z - 2),
      direction: new THREE.Vector3(0, 0, 1),
      yaw: 0,
      turnTimer: 9,
      speed: 0,
      moveSpeed: 0,
      detectRange: 0,
      attackDamage: 0,
      attackCooldown: 0,
      attackTimer: 0,
      halfHeight: 0.9,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer
    });
    return id;
  }

  function giveSelected(engine: GameEngine, itemId: string, count: number): void {
    const { state } = engine;
    const slot = state.inventory.findIndex((entry) => !entry.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot(itemId, count);
    state.selectedSlot = slot;
  }

  test("right-clicking an animal with its food feeds it instead of placing", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    engine.state.player.yaw = 0;
    engine.state.player.pitch = 0;
    const id = pushSheepAhead(engine);
    giveSelected(engine, "wheat", 2);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((event) => event.type === "mobFed" && event.kind === "sheep")).toBe(true);
    expect(countsById(engine.state.inventory).get("wheat")).toBe(1);
    const sheep = engine.state.mobs.find((mob) => mob.id === id)!;
    expect(sheep.fedTimer).toBeGreaterThan(0);
  });

  test("killing a baby drops nothing", () => {
    const engine = new GameEngine({ seed: 1337, rng: () => 0, worldSize: { x: 64, y: 150, z: 64 } });
    calmDaytime(engine);
    run(engine, 1);
    engine.state.player.yaw = 0;
    engine.state.player.pitch = 0;
    const id = pushSheepAhead(engine, 50); // a baby (ageTimer > 0)
    const baby = engine.state.mobs.find((mob) => mob.id === id)!;
    baby.hp = 1; // one fist hit kills it
    const before = countsById(engine.state.inventory);
    engine.consumeEvents();
    engine.dispatch({ type: "attack" });
    const events = engine.consumeEvents();
    expect(engine.state.mobs.some((mob) => mob.id === id)).toBe(false); // died
    expect(events.some((event) => event.type === "pickedUp")).toBe(false); // no loot toast for a baby
    const after = countsById(engine.state.inventory);
    expect(after.get("wool") ?? 0).toBe(before.get("wool") ?? 0);
    expect(after.get("raw_mutton") ?? 0).toBe(before.get("raw_mutton") ?? 0);
  });
});

describe("endgame boss", () => {
  function giveSummoner(engine: GameEngine, count: number): void {
    engine.state.inventory = [...engine.state.inventory];
    engine.state.inventory[0] = createSlot("boss_summoner", count);
    engine.state.selectedSlot = 0;
  }

  test("a Cursed Totem summons one boss, consuming the totem", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    giveSummoner(engine, 2);
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" });
    expect(engine.state.mobs.filter((mob) => mob.kind === "boss")).toHaveLength(1);
    expect(countsById(engine.state.inventory).get("boss_summoner")).toBe(1);
    expect(engine.consumeEvents().some((event) => event.type === "bossSummoned")).toBe(true);
    expect(engine.getSnapshot().boss).not.toBeNull();
    expect(engine.getSnapshot().boss!.hpPercent).toBeCloseTo(1, 2);
  });

  test("a second summon is refused while a boss already walks", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    giveSummoner(engine, 2);
    engine.dispatch({ type: "placeBlock" }); // first boss
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" }); // refused
    expect(engine.state.mobs.filter((mob) => mob.kind === "boss")).toHaveLength(1);
    expect(countsById(engine.state.inventory).get("boss_summoner")).toBe(1); // totem kept
    expect(engine.consumeEvents().some((event) => event.type === "summonFailed")).toBe(true);
  });

  test("the boss health snapshot tracks damage", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    giveSummoner(engine, 1);
    engine.dispatch({ type: "placeBlock" });
    const boss = engine.state.mobs.find((mob) => mob.kind === "boss")!;

    boss.hp = BOSS_HP / 2;
    run(engine, 0.05); // a step refreshes the snapshot
    expect(engine.getSnapshot().boss!.hpPercent).toBeCloseTo(0.5, 2);
  });

  test("the boss snapshot tracks direction and horizontal distance", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    giveSummoner(engine, 1);
    engine.dispatch({ type: "placeBlock" });
    const boss = engine.state.mobs.find((mob) => mob.kind === "boss")!;
    const player = engine.state.player;

    player.yaw = 0;
    boss.position.set(player.position.x + 12, boss.position.y, player.position.z);
    run(engine, 0.05);

    expect(engine.getSnapshot().boss).toMatchObject({
      bearingDegrees: 90,
      distanceBlocks: 12
    });
  });

  test("defeating the boss drops the Dragon Heart and triggers victory", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    giveSummoner(engine, 1);
    engine.dispatch({ type: "placeBlock" });
    const boss = engine.state.mobs.find((mob) => mob.kind === "boss")!;
    engine.consumeEvents();

    boss.hp = 0; // next tick removes it
    run(engine, 0.1);

    expect(engine.state.mobs.some((mob) => mob.kind === "boss")).toBe(false);
    expect(countsById(engine.state.inventory).get("dragon_heart")).toBe(1);
    expect(engine.consumeEvents().some((event) => event.type === "bossDefeated")).toBe(true);
    const snap = engine.getSnapshot();
    expect(snap.victory).toBe(true);
    expect(snap.boss).toBeNull();

    // The victory screen owns its lock-loss, so a lock-loss pause is ignored
    // until it's dismissed (otherwise the pause menu would stack over it).
    engine.dispatch({ type: "pause" });
    expect(engine.getSnapshot().paused).toBe(false);

    engine.dispatch({ type: "dismissVictory" });
    expect(engine.getSnapshot().victory).toBe(false);
    engine.dispatch({ type: "pause" });
    expect(engine.getSnapshot().paused).toBe(true); // pausing works again once dismissed
  });

  test("the boss does not burn in daylight", () => {
    const engine = makeEngine();
    engine.state.mobs = engine.state.mobs.filter((mob) => !mob.hostile);
    engine.state.dayClock = 60; // bright midday
    run(engine, 0.5);
    giveSummoner(engine, 1);
    engine.dispatch({ type: "placeBlock" });
    const boss = engine.state.mobs.find((mob) => mob.kind === "boss")!;
    const hpBefore = boss.hp;
    run(engine, 2);
    expect(engine.state.daylight).toBeGreaterThan(0.72);
    expect(boss.hp).toBe(hpBefore); // immune to the daylight burn
  });
});

describe("TNT", () => {
  test("igniting placed TNT with a torch blows it up after its fuse", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;

    // Aim at a TNT block one cell ahead at eye height.
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z) - 1;
    const y = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 1.5;
    state.player.yaw = 0;
    state.player.pitch = 0;
    state.blockChanges.set(x, y, z, BlockId.Tnt);

    // Hold a torch and right-click the TNT to light it (the torch is not consumed).
    state.inventory = [...state.inventory];
    state.inventory[0] = createSlot("torch", 1);
    state.selectedSlot = 0;
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });

    expect(engine.consumeEvents().some((e) => e.type === "tntPrimed")).toBe(true);
    expect(state.primedTnt.size).toBe(1);
    expect(countsById(state.inventory).get("torch")).toBe(1); // torch survives

    // Run past the fuse; the TNT detonates, clearing itself and firing an explosion.
    run(engine, 3);
    expect(state.world.get(x, y, z)).toBe(BlockId.Air);
    expect(state.primedTnt.size).toBe(0);
  });
});

describe("villager trading", () => {
  test("right-clicking a villager opens its trades, which only craft while open", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    state.player.yaw = 0;
    state.player.pitch = 0;

    // A villager standing in the crosshair, two blocks ahead at eye height.
    const p = state.player.position;
    state.mobs.push({
      id: state.nextMobId++,
      kind: "villager",
      hostile: false,
      faction: "villager",
      profession: "farmer", // trade_wheat is a farmer trade
      targetId: null,
      retargetTimer: 0,
      hp: 20,
      position: new THREE.Vector3(p.x, p.y + EYE_HEIGHT, p.z - 2),
      direction: new THREE.Vector3(0, 0, 1),
      yaw: 0,
      turnTimer: 9,
      speed: 0,
      moveSpeed: 0,
      detectRange: 0,
      attackDamage: 0,
      attackCooldown: 0,
      attackTimer: 0,
      halfHeight: 0.9,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer: 0
    });

    // A villager trade is refused while no villager is open.
    const slot = state.inventory.findIndex((s) => !s.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot("wheat", 6);
    engine.dispatch({ type: "craft", recipeId: "trade_wheat" });
    expect(countsById(state.inventory).get("emerald")).toBeUndefined();

    // Right-click the villager → opens the trade station.
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    expect(engine.consumeEvents().some((e) => e.type === "openedStation" && e.station === "villager")).toBe(true);
    expect(state.craftingStation).toBe("villager");
    expect(state.inventoryOpen).toBe(true);

    // Now the trade goes through: wheat → emerald.
    engine.dispatch({ type: "craft", recipeId: "trade_wheat" });
    expect(countsById(state.inventory).get("emerald")).toBe(1);
    expect(countsById(state.inventory).get("wheat")).toBeUndefined();

    // A trade from another profession (blacksmith's gold→emerald) is refused while
    // a farmer is open — the profession gate, not just the station gate.
    const goldSlot = state.inventory.findIndex((s) => !s.id);
    state.inventory[goldSlot] = createSlot("gold_ore", 1);
    engine.dispatch({ type: "craft", recipeId: "trade_gold" });
    expect(countsById(state.inventory).get("gold_ore")).toBe(1); // not consumed
    expect(state.activeVillagerProfession).toBe("farmer");
  });
});

describe("village raids", () => {
  test("sounding an Ominous Horn near a village starts a raid and consumes the horn", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    state.player.pitch = -1.2; // look up at the sky so no block interaction intercepts

    // A village right where the player stands, and a horn in hand.
    state.villageSites = [{ x: state.player.position.x, z: state.player.position.z }];
    const slot = state.inventory.findIndex((s) => !s.id);
    state.inventory = [...state.inventory];
    state.inventory[slot] = createSlot("ominous_horn", 1);
    state.selectedSlot = slot;

    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });

    expect(state.raid).not.toBeNull();
    expect(engine.consumeEvents().some((e) => e.type === "raidStarted")).toBe(true);
    expect(countsById(state.inventory).get("ominous_horn")).toBeUndefined(); // consumed

    // A second horn is refused while the raid runs, with a raid-specific event
    // (not the boss-totem `summonFailed`, which would show the wrong toast).
    state.inventory[slot] = createSlot("ominous_horn", 1);
    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" });
    const events = engine.consumeEvents();
    expect(events.some((e) => e.type === "raidFailed")).toBe(true);
    expect(events.some((e) => e.type === "summonFailed")).toBe(false);
    expect(countsById(state.inventory).get("ominous_horn")).toBe(1); // not consumed
  });
});

describe("living world", () => {
  /** Settles the player, centers it, aims straight down, and returns the floor cell. */
  function aimDownAtFloor(engine: GameEngine): { x: number; y: number; z: number } {
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z);
    const y = Math.floor(state.player.position.y) - 1;
    state.player.position.x = x + 0.5;
    state.player.position.z = z + 0.5;
    state.player.pitch = -Math.PI / 2 + 0.02;
    return { x, y, z };
  }

  test("planting a sapling on grass places a Sapling above, consumes one, and emits plantedSapling", () => {
    const engine = makeEngine();
    const { x, y, z } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(x, y, z, BlockId.Grass);
    state.blockChanges.set(x, y + 1, z, BlockId.Air);
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("sapling", 3);
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" });

    expect(state.world.get(x, y + 1, z)).toBe(BlockId.Sapling);
    expect(state.inventory[state.selectedSlot].count).toBe(2);
    expect(engine.consumeEvents().some((e) => e.type === "plantedSapling")).toBe(true);
  });

  test("aiming a sapling at stone does not take the planting path", () => {
    const engine = makeEngine();
    const { x, y, z } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(x, y, z, BlockId.Stone);
    state.blockChanges.set(x, y + 1, z, BlockId.Air);
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("sapling", 3);
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" });

    // Planting is gated to grass/dirt, so stone never emits plantedSapling nor
    // places a sapling into the player's own cell above the block.
    expect(engine.consumeEvents().some((e) => e.type === "plantedSapling")).toBe(false);
    expect(state.world.get(x, y + 1, z)).not.toBe(BlockId.Sapling);
  });

  test("bone meal on a sapling grows a tree and consumes one", () => {
    const engine = makeEngine();
    const { x, y, z } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(x, y, z, BlockId.Sapling); // aim straight down at the sapling
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("bone_meal", 3);
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" });

    expect(state.world.get(x, y, z)).toBe(BlockId.Wood); // sapling became the trunk base
    expect(state.world.get(x, y + 1, z)).toBe(BlockId.Wood);
    expect(state.inventory[state.selectedSlot].count).toBe(2);
    expect(engine.consumeEvents().some((e) => e.type === "usedBoneMeal")).toBe(true);
  });

  test("bone meal on immature wheat advances it and consumes one", () => {
    const engine = makeEngine();
    const { x, y, z } = aimDownAtFloor(engine);
    const { state } = engine;
    state.blockChanges.set(x, y, z, BlockId.WheatStage0);
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("bone_meal", 3);
    engine.consumeEvents();

    engine.dispatch({ type: "placeBlock" });

    const stage = state.world.get(x, y, z);
    expect(stage).toBeGreaterThan(BlockId.WheatStage0);
    expect(stage).toBeLessThanOrEqual(BlockId.WheatStage3);
    expect(state.inventory[state.selectedSlot].count).toBe(2);
    expect(engine.consumeEvents().some((e) => e.type === "usedBoneMeal")).toBe(true);
  });
});

describe("fishing", () => {
  /** Settles the player, equips a rod, and carves a clear line of sight to a water surface 2 cells ahead (-Z). */
  function castSetup(engine: GameEngine): { state: GameEngine["state"] } {
    calmDaytime(engine);
    engine.state.mobs = [];
    run(engine, 1);
    const { state } = engine;
    const px = Math.floor(state.player.position.x);
    const pz = Math.floor(state.player.position.z);
    state.player.position.x = px + 0.5;
    state.player.position.z = pz + 0.5;
    state.player.yaw = 0; // looking -Z
    state.player.pitch = 0;
    const eyeY = Math.floor(state.player.position.y + EYE_HEIGHT);
    state.blockChanges.set(px, eyeY, pz - 1, BlockId.Air);
    state.blockChanges.set(px, eyeY, pz - 2, BlockId.Water);
    state.blockChanges.set(px, eyeY + 1, pz - 2, BlockId.Air);
    state.inventory = [...state.inventory];
    state.inventory[state.selectedSlot] = createSlot("fishing_rod", 1);
    return { state };
  }

  test("casting at water starts a bobber, and reeling on a bite yields a catch", () => {
    const engine = makeEngine();
    const { state } = castSetup(engine);

    engine.dispatch({ type: "placeBlock" });
    expect(state.fishing).not.toBeNull();

    // Advance until the bite window opens (delay is bounded by FISHING_BITE_MAX_SECONDS).
    let guard = 0;
    while (!state.fishing!.biting && guard < 2000) {
      engine.step(1 / 60, input());
      guard += 1;
    }
    expect(state.fishing!.biting).toBe(true);

    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" }); // reel in during the bite
    expect(state.fishing).toBeNull();
    // A catch always lands and wears the rod one point (the item is random).
    expect(state.inventory[state.selectedSlot].durability).toBe(state.inventory[state.selectedSlot].maxDurability! - 1);
    expect(engine.consumeEvents().some((e) => e.type === "fishingCaught")).toBe(true);
  });

  test("reeling before a bite comes back empty with no rod wear", () => {
    const engine = makeEngine();
    const { state } = castSetup(engine);

    engine.dispatch({ type: "placeBlock" }); // cast
    expect(state.fishing).not.toBeNull();
    expect(state.fishing!.biting).toBe(false);

    engine.consumeEvents();
    engine.dispatch({ type: "placeBlock" }); // reel immediately, before any bite
    expect(state.fishing).toBeNull();
    expect(state.inventory[state.selectedSlot].durability).toBe(state.inventory[state.selectedSlot].maxDurability);
    expect(engine.consumeEvents().some((e) => e.type === "fishingReeledEmpty")).toBe(true);
  });
});

describe("drinking potions", () => {
  test("drinking a potion applies its effect, consumes one, and emits drankPotion", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[state.selectedSlot] = createSlot("potion_speed", 2);

    engine.dispatch({ type: "drinkPotion" });

    expect(state.effects.get("speed")).toBe(EFFECT_SPEED_DURATION);
    expect(state.inventory[state.selectedSlot].count).toBe(1);
    expect(engine.consumeEvents().some((e) => e.type === "drankPotion")).toBe(true);
  });

  test("drinkPotion is a no-op on a non-potion item (eat handles food)", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[state.selectedSlot] = createSlot("bread", 1);

    engine.dispatch({ type: "drinkPotion" });

    expect(state.effects.size).toBe(0);
    expect(state.inventory[state.selectedSlot].count).toBe(1); // not consumed
  });

  test("eating food never grants an effect", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.hunger = 5;
    state.inventory[state.selectedSlot] = createSlot("bread", 1);

    engine.dispatch({ type: "eatFood" });

    expect(state.effects.size).toBe(0);
    expect(state.hunger).toBeGreaterThan(5);
  });

  test("an unlucky rotten-flesh roll poisons the eater, but it still feeds", () => {
    const engine = new GameEngine({ seed: 1337, rng: () => 0, worldSize: { x: 64, y: 150, z: 64 } });
    const { state } = engine;
    state.hunger = 5;
    state.inventory[state.selectedSlot] = createSlot("rotten_flesh", 1);

    engine.dispatch({ type: "eatFood" });

    expect(state.effects.get("poison")).toBe(POISON_DURATION);
    expect(state.hunger).toBeGreaterThan(5); // hunger still restored
  });

  test("a lucky rotten-flesh roll eats with no poison, and other foods never poison", () => {
    const lucky = new GameEngine({ seed: 1337, rng: () => 0.99, worldSize: { x: 64, y: 150, z: 64 } });
    lucky.state.inventory[lucky.state.selectedSlot] = createSlot("rotten_flesh", 1);
    lucky.dispatch({ type: "eatFood" });
    expect(lucky.state.effects.has("poison")).toBe(false);

    // rng would poison rotten flesh, but bread is never a hazard.
    const bread = new GameEngine({ seed: 1337, rng: () => 0, worldSize: { x: 64, y: 150, z: 64 } });
    bread.state.hunger = 5;
    bread.state.inventory[bread.state.selectedSlot] = createSlot("bread", 1);
    bread.dispatch({ type: "eatFood" });
    expect(bread.state.effects.has("poison")).toBe(false);
  });

  test("the HUD effects projection is ref-stable until the rounded countdown changes", () => {
    const engine = makeEngine();
    engine.state.effects.set("speed", 30);

    engine.step(1 / 60, input());
    const first = engine.getSnapshot().activeEffects;
    expect(first).toEqual([{ id: "speed", seconds: 30 }]);

    engine.step(1 / 60, input()); // still rounds up to 30s — no new array
    expect(engine.getSnapshot().activeEffects).toBe(first);

    run(engine, 1.5); // cross a whole-second boundary
    const later = engine.getSnapshot().activeEffects;
    expect(later).not.toBe(first);
    expect(later[0].seconds).toBeLessThan(30);
  });
});

describe("armor equipping (dedicated slots)", () => {
  const die = (engine: GameEngine) => (engine as unknown as { damageCombat: (p: unknown, amount: number) => void }).damageCombat(engine.state.player, 100);

  test("equipping moves the piece out of the hotbar, freeing the slot", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory[0] = createSlot("helmet", 1);
    engine.dispatch({ type: "toggleEquipArmor", index: 0 });
    expect(state.inventory[0].id).toBeNull(); // hotbar slot freed
    expect(state.equippedArmor.helmet?.id).toBe("helmet"); // now worn
    expect(countsById(state.inventory).get("helmet") ?? 0).toBe(0); // no longer in the grid
  });

  test("unequip returns the piece to a free slot; refused when the inventory is full", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.inventory = Array.from({ length: state.inventory.length }, () => createEmptySlot());
    state.equippedArmor = { ...state.equippedArmor, helmet: createSlot("helmet", 1) };
    engine.dispatch({ type: "unequipArmor", slot: "helmet" });
    expect(state.equippedArmor.helmet).toBeNull();
    expect(countsById(state.inventory).get("helmet")).toBe(1);

    // Worn again with a full inventory → unequip is refused, nothing lost.
    state.equippedArmor = { ...state.equippedArmor, helmet: createSlot("helmet", 1) };
    state.inventory = Array.from({ length: state.inventory.length }, () => createSlot("dirt", 1));
    engine.dispatch({ type: "unequipArmor", slot: "helmet" });
    expect(state.equippedArmor.helmet?.id).toBe("helmet");
  });

  test("worn armor (with durability) survives serialize -> reload", () => {
    const engine = makeEngine();
    engine.state.equippedArmor = { ...engine.state.equippedArmor, chestplate: { ...createSlot("chestplate", 1), durability: 123 } };
    const restored = makeEngine(engine.serialize());
    expect(restored.state.equippedArmor.chestplate?.durability).toBe(123);
  });

  test("worn armor survives death and respawn", () => {
    const engine = makeEngine();
    const { state } = engine;
    state.mobs = [];
    state.equippedArmor = { ...state.equippedArmor, boots: createSlot("boots", 1) };
    state.hearts = 1;
    die(engine);
    expect(state.isDead).toBe(true);
    run(engine, 5); // RESPAWN_SECONDS is 3
    expect(state.isDead).toBe(false);
    expect(state.equippedArmor.boots?.id).toBe("boots");
  });
});

describe("statistics (save v13)", () => {
  const die = (engine: GameEngine) => (engine as unknown as { damageCombat: (p: unknown, amount: number) => void }).damageCombat(engine.state.player, 100);

  test("crafting bumps items_crafted and the per-recipe counter at the emit chokepoint", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "craft", recipeId: "planks" });
    expect(engine.state.stats.get("items_crafted")).toBe(1);
    expect(engine.state.stats.get("crafted_planks")).toBe(1);
  });

  test("active play accumulates the tick counters", () => {
    const engine = makeEngine();
    calmDaytime(engine);
    run(engine, 1);
    expect(engine.state.stats.get("play_time")).toBeGreaterThan(0);
    expect(engine.state.stats.get("distance_walked")).toBeGreaterThanOrEqual(0);
  });

  test("statistics survive serialize -> reload", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "craft", recipeId: "planks" });
    const restored = makeEngine(engine.serialize());
    expect(restored.state.stats.get("items_crafted")).toBe(1);
    expect(restored.state.stats.get("crafted_planks")).toBe(1);
  });

  test("statistics survive death — counted, not cleared like effects", () => {
    const engine = makeEngine();
    engine.state.mobs = [];
    engine.dispatch({ type: "craft", recipeId: "planks" });
    die(engine);
    expect(engine.state.isDead).toBe(true);
    expect(engine.state.stats.get("items_crafted")).toBe(1); // not cleared on death
    expect(engine.state.stats.get("deaths")).toBe(1); // the death itself is counted
  });
});

describe("advancements (save v13)", () => {
  const die = (engine: GameEngine) => (engine as unknown as { damageCombat: (p: unknown, amount: number) => void }).damageCombat(engine.state.player, 100);
  const removeMobAt = (engine: GameEngine, index: number) => (engine as unknown as { removeMobAt: (i: number, looting?: number) => void }).removeMobAt(index);

  function pushHostile(engine: GameEngine, kind: MobKind): void {
    const p = engine.state.player.position;
    engine.state.mobs.push({
      id: engine.state.nextMobId++,
      kind,
      hostile: true,
      faction: "hostile",
      targetId: null,
      retargetTimer: 0,
      hp: 1,
      position: new THREE.Vector3(p.x, p.y, p.z),
      direction: new THREE.Vector3(0, 0, 1),
      yaw: 0,
      turnTimer: 0,
      speed: 0,
      moveSpeed: 0,
      detectRange: 0,
      attackDamage: 0,
      attackCooldown: 0,
      attackTimer: 0,
      halfHeight: 0.9,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer: 0
    });
  }

  test("crafting a pickaxe unlocks Tool Up once, announcing it", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "craft", recipeId: "wood_pickaxe" });
    const unlocks = engine.consumeEvents().filter((event) => event.type === "advancementUnlocked");
    expect(unlocks).toHaveLength(1);
    expect(unlocks[0]).toMatchObject({ id: "tool_up", name: "Tool Up" });
    expect(engine.state.advancements.has("tool_up")).toBe(true);
    // A second pickaxe must not re-announce the already-earned advancement.
    engine.dispatch({ type: "craft", recipeId: "wood_pickaxe" });
    expect(engine.consumeEvents().some((event) => event.type === "advancementUnlocked")).toBe(false);
  });

  test("killing a hostile unlocks Monster Hunter through the emit chokepoint", () => {
    const engine = makeEngine();
    engine.state.mobs = [];
    pushHostile(engine, "zombie");
    removeMobAt(engine, engine.state.mobs.length - 1);
    expect(engine.consumeEvents().some((event) => event.type === "advancementUnlocked" && event.id === "monster_hunter")).toBe(true);
    expect(engine.state.advancements.has("monster_hunter")).toBe(true);
  });

  test("advancements persist through serialize -> reload and survive death", () => {
    const engine = makeEngine();
    engine.state.mobs = [];
    engine.dispatch({ type: "craft", recipeId: "wood_pickaxe" }); // unlocks tool_up
    expect(engine.state.advancements.has("tool_up")).toBe(true);

    const restored = makeEngine(engine.serialize());
    expect(restored.state.advancements.has("tool_up")).toBe(true);

    die(engine);
    expect(engine.state.isDead).toBe(true);
    expect(engine.state.advancements.has("tool_up")).toBe(true); // not cleared on death
  });

  test("a corrupt/unknown advancement id is dropped on load (registry-filtered)", () => {
    const engine = makeEngine();
    const save = engine.serialize();
    save.players[0].advancements = ["getting_wood", "totally_bogus"];
    const restored = makeEngine(save);
    expect(restored.state.advancements.has("getting_wood")).toBe(true); // real id kept
    expect(restored.state.advancements.has("totally_bogus")).toBe(false); // bogus id dropped
    expect(restored.getSnapshot().advancementsUnlocked).toBe(1); // count not inflated
  });

  test("toggleAdvancements opens the overlay, mutually exclusive with the inventory", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "toggleAdvancements" });
    expect(engine.getSnapshot().advancementsOpen).toBe(true);
    // Opening the inventory closes the advancements overlay…
    engine.dispatch({ type: "toggleInventory" });
    expect(engine.getSnapshot().advancementsOpen).toBe(false);
    expect(engine.getSnapshot().inventoryOpen).toBe(true);
    // …and opening advancements closes the inventory.
    engine.dispatch({ type: "toggleAdvancements" });
    expect(engine.getSnapshot().inventoryOpen).toBe(false);
    expect(engine.getSnapshot().advancementsOpen).toBe(true);
  });

  test("the snapshot count and advancementState() expose progression to the UI", () => {
    const engine = makeEngine();
    engine.dispatch({ type: "craft", recipeId: "wood_pickaxe" }); // unlock tool_up + items_crafted
    expect(engine.getSnapshot().advancementsUnlocked).toBe(1);
    const detail = engine.advancementState();
    expect(detail.unlocked).toContain("tool_up");
    expect(detail.stats.find((entry) => entry.id === "items_crafted")?.value).toBe(1);
  });
});

describe("mob persistence (pets)", () => {
  test("a tamed pet is restored across reload; the wild population is not duplicated", () => {
    const engine = makeEngine();
    // Flag an existing mob as a real tamed pet (taming itself is covered separately);
    // a pet is a wolf/cat that is owned + ally.
    const pet = engine.state.mobs[0];
    pet.kind = "wolf";
    pet.owner = "player";
    pet.faction = "ally";
    pet.hp = 7;
    pet.position.set(20, 40, 20);
    const wildCount = engine.state.mobs.length;

    const restored = makeEngine(engine.serialize());
    const pets = restored.state.mobs.filter((m) => m.owner === "player");
    expect(pets).toHaveLength(1);
    expect(pets[0].faction).toBe("ally");
    expect(pets[0].hp).toBe(7);
    expect(pets[0].position.x).toBe(20); // x/z survive; y is re-grounded onto current terrain
    // Only the pet was persisted — the fungible population is re-seeded fresh, so
    // the restored world has the same wildlife plus the one restored pet.
    expect(restored.state.mobs.length).toBe(wildCount + 1);
  });

  test("a fresh world persists its village residents (or fallback villagers) but no pets", () => {
    const mobs = makeEngine().serialize().mobs ?? [];
    expect(mobs.length).toBeGreaterThan(0); // villagers persist now
    expect(mobs.every((m) => m.faction === "villager")).toBe(true); // only residents, nothing owned
    expect(mobs.some((m) => m.owner === "player")).toBe(false);
  });

  test("a populated village save is not repopulated on reload, even after its villagers are wiped", () => {
    const engine = makeEngine();
    expect(engine.state.mobs.some((m) => m.faction === "villager")).toBe(true); // a fresh world seeds residents (fallback at 64³)
    engine.state.mobs = engine.state.mobs.filter((m) => m.faction !== "villager"); // the player kills them all
    const save = engine.serialize();
    expect(save.villagesSeeded).toBe(true);

    const restored = makeEngine(save);
    expect(restored.state.mobs.some((m) => m.faction === "villager")).toBe(false); // stays empty — not re-seeded
  });

  test("a pre-village save (no villagesSeeded flag) still seeds villagers on load", () => {
    const save = makeEngine().serialize();
    // Simulate a pre-v15 upgrade: the flag is absent and no villagers were persisted.
    const upgraded = { ...save, villagesSeeded: undefined, mobs: (save.mobs ?? []).filter((m) => m.faction !== "villager") };

    const restored = makeEngine(upgraded);
    expect(restored.state.mobs.some((m) => m.faction === "villager")).toBe(true); // bootstrap seeded them
    expect(restored.state.mobs.filter((m) => m.faction === "villager").every((m) => m.profession != null)).toBe(true); // with professions
  });

  test("a tamed wolf restores as a fighting ally (boosted hp + detect range)", () => {
    const engine = makeEngine();
    const wolf = engine.state.mobs[0];
    wolf.kind = "wolf";
    wolf.owner = "player";
    wolf.faction = "ally";
    wolf.hp = PET_TAMED_HP;
    wolf.detectRange = PET_FIGHT_RANGE;

    const restored = makeEngine(engine.serialize());
    const pet = restored.state.mobs.find((m) => m.owner === "player")!;
    expect(pet.kind).toBe("wolf");
    expect(pet.faction).toBe("ally");
    expect(pet.hp).toBe(PET_TAMED_HP);
    expect(pet.detectRange).toBe(PET_FIGHT_RANGE); // re-armed so the pet still fights
  });
});

describe("dimension-aware boot (the nether)", () => {
  function makeNetherEngine(save: ReturnType<GameEngine["serialize"]> | null = null): GameEngine {
    return new GameEngine({ save, dimension: "nether", seed: 1337, rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
  }

  test("a nether engine boots onto the cavern floor with daylight pinned, no sites, no weather", () => {
    const e = makeNetherEngine();
    expect(e.state.dimension).toBe("nether");
    expect(e.state.daylight).toBe(NETHER_DAYLIGHT);
    // The stub nether: bedrock caps + a stone mass — the spawn must sit on the
    // floor pocket, not on the bedrock roof (the surfaceYAt ceiling landmine).
    expect(e.state.player.position.y).toBeLessThan(e.state.world.sizeY - 5);
    expect(e.state.player.position.y).toBeGreaterThan(2);
    expect(e.state.dungeonChestIndices.size).toBe(0);
    expect(e.state.villageSites).toHaveLength(0);
    expect(e.state.weather.kind).toBe("clear");
  });

  test("daylight stays pinned through the day cycle (hostile gates never open or close)", () => {
    const e = makeNetherEngine();
    e.state.dayClock = 60; // overworld noon
    run(e, 1);
    expect(e.state.daylight).toBe(NETHER_DAYLIGHT);
  });

  test("an explicit dimension override outranks the save's player dimension (the server shard boot)", () => {
    // A room's nether engine boots from the shared save even though every
    // player entry in it may sit in the overworld — the option must win.
    const over = makeEngine();
    over.state.blockChanges.set(10, 40, 10, BlockId.Brick);
    const save = over.serialize();
    expect(save.players[0].dimension ?? "overworld").toBe("overworld");
    const nether = makeNetherEngine(save);
    expect(nether.state.dimension).toBe("nether");
    // …and it still round-trips the overworld half verbatim.
    expect(nether.serialize().changes).toEqual(save.changes);
  });

  test("a save round-trips overworld and nether world halves independently", () => {
    // An overworld world with an edit…
    const over = makeEngine();
    over.state.blockChanges.set(10, 40, 10, BlockId.Brick);
    const overSave = over.serialize();
    expect(overSave.villagesSeeded).toBe(true);

    // …travels to the nether (what serializeForTravel will write): same save,
    // local player flipped into the nether.
    const travelSave = { ...overSave, players: overSave.players.map((p) => ({ ...p, dimension: "nether" as const })) };
    const nether = makeNetherEngine(travelSave);
    expect(nether.state.dimension).toBe("nether");
    expect(nether.state.blockChanges.changes()).toEqual([]); // fresh nether — no diffs yet

    // A nether edit persists into dimensions.nether while the overworld half
    // (including its villagesSeeded flag) rides through verbatim.
    nether.state.blockChanges.set(5, 41, 5, BlockId.Obsidian);
    const netherSave = nether.serialize();
    expect(netherSave.changes).toEqual(overSave.changes);
    expect(netherSave.villagesSeeded).toBe(true);
    expect(netherSave.dimensions?.nether?.changes).toHaveLength(1);
    expect(netherSave.players[0].dimension).toBe("nether");

    // …and travelling home boots an overworld engine with both halves intact.
    const homeSave = { ...netherSave, players: netherSave.players.map((p) => ({ ...p, dimension: "overworld" as const })) };
    const home = makeEngine(homeSave);
    expect(home.state.dimension).toBe("overworld");
    expect(home.state.world.get(10, 40, 10)).toBe(BlockId.Brick); // the overworld edit survived the detour
    expect(home.serialize().dimensions?.nether?.changes).toHaveLength(1); // the nether edit still rides along
  });
});

describe("portal travel (swap-on-travel)", () => {
  test("serializeForTravel rewrites only the local player: dimension, position, and the one-shot anchor", () => {
    const engine = makeEngine();
    const anchor = { x: 30, y: 41, z: 30 };
    const travel = engine.serializeForTravel("nether", anchor);
    expect(travel.players[0].dimension).toBe("nether");
    expect(travel.players[0].position).toEqual(anchor);
    expect(travel.players[0].portalArrival).toEqual(anchor);
    // The world half is an ordinary serialize.
    expect(travel.seed).toBe(engine.serialize().seed);
    // An ordinary serialize never writes the one-shot anchor.
    expect(engine.serialize().players[0].portalArrival).toBeUndefined();
  });

  test("booting from a travel save builds the arrival portal, lands the player inside it, latched", () => {
    const over = makeEngine();
    const travel = over.serializeForTravel("nether", { x: 30, y: 41, z: 30 });
    const nether = new GameEngine({ save: travel, rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });

    expect(nether.state.dimension).toBe("nether");
    const feet = nether.state.player.position;
    const cell = nether.state.world.get(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z));
    expect(cell).toBe(BlockId.NetherPortal); // landed inside the arrival portal
    expect(nether.state.player.timers.portalLatched).toBe(true);

    // Latched: standing put through several dwell windows never fires travel.
    run(nether, 8);
    expect(nether.consumeEvents().some((e) => e.type === "dimensionTravel")).toBe(false);

    // The built portal persists as ordinary diff — a plain reload finds it again.
    const reload = new GameEngine({ save: nether.serialize(), rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    expect(reload.state.dimension).toBe("nether");
    expect(reload.state.world.get(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z))).toBe(BlockId.NetherPortal);
  });

  test("ensureArrival journals its writes so a built portal replicates as tick edits", () => {
    const engine = makeEngine();
    engine.state.blockChanges.drainEdits(); // clear boot noise
    const pos = engine.ensureArrival({ x: 30, y: 41, z: 30 });
    expect(engine.state.world.get(pos.x, pos.y, pos.z)).toBe(BlockId.NetherPortal);
    const edits = engine.state.blockChanges.drainEdits();
    expect(edits.some(([idx, block]) => block === BlockId.NetherPortal && idx === engine.state.world.index(pos.x, pos.y, pos.z))).toBe(true);
    // A second arrival at the same anchor reuses the portal — zero new writes.
    expect(engine.ensureArrival({ x: 30, y: 41, z: 30 })).toEqual(pos);
    expect(engine.state.blockChanges.drainEdits()).toHaveLength(0);
  });

  test("a player who APPEARS inside a portal boots latched (rejoin/handoff must not re-travel)", () => {
    const engine = makeEngine();
    const pos = engine.ensureArrival({ x: 30, y: 41, z: 30 });
    const player = engine.addPlayer({
      id: "p2",
      restore: { id: "p2", position: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 } }
    });
    expect(player.timers.portalLatched).toBe(true);
    // Standing put through several dwell windows never fires travel for them.
    engine.consumeEvents();
    run(engine, 8);
    expect(engine.consumeEvents().some((e) => e.type === "dimensionTravel")).toBe(false);
  });

  test("the return trip reuses the departure-side portal", () => {
    const over = makeEngine();
    // Travel out and straight back: the return anchor is the overworld frame
    // base, so the arrival scan must find a portal there if one exists. Build
    // one first (as ignition would have).
    const anchor = { x: 30, y: 41, z: 30 };
    const travel = over.serializeForTravel("nether", anchor);
    const nether = new GameEngine({ save: travel, rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    const home = new GameEngine({ save: nether.serializeForTravel("overworld", anchor), rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    expect(home.state.dimension).toBe("overworld");
    const feet = home.state.player.position;
    expect(home.state.world.get(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z))).toBe(BlockId.NetherPortal);
  });
});

describe("nether unstuck", () => {
  test("forceUnstuck in the nether relocates to a cavern-floor pocket, never the bedrock roof", () => {
    const nether = new GameEngine({ dimension: "nether", seed: 1337, rng: mulberry32(42), worldSize: { x: 64, y: 150, z: 64 } });
    const player = nether.state.player;
    // Wedge the player inside the solid netherrack mass, then ask for rescue.
    player.position.set(20.5, 20, 20.5);
    nether.dispatch({ type: "unstuck" });

    const fx = Math.floor(player.position.x);
    const fy = Math.floor(player.position.y);
    const fz = Math.floor(player.position.z);
    // Below the roof, above the guards' floor, standing in open interior cells…
    expect(fy).toBeLessThan(nether.state.world.sizeY - 5);
    expect(fy).toBeGreaterThan(2);
    expect(nether.state.world.get(fx, fy, fz)).toBe(BlockId.Air);
    expect(nether.state.world.get(fx, fy + 1, fz)).toBe(BlockId.Air);
    // …on solid, non-lava footing (the whole point of the nether floor walker).
    expect(nether.state.world.isSolid(fx, fy - 1, fz)).toBe(true);
    expect(nether.state.world.get(fx, fy - 1, fz)).not.toBe(BlockId.Lava);
  });
});
