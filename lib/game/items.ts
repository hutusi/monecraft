import { BlockId } from "@/lib/world/blocks";
import { DOOR_BLOCK_IDS, isDoorBlock } from "@/lib/world/doors";
import {
  EFFECT_FIRE_RESIST_DURATION,
  EFFECT_HASTE_DURATION,
  EFFECT_JUMP_BOOST_DURATION,
  EFFECT_REGEN_DURATION,
  EFFECT_RESISTANCE_DURATION,
  EFFECT_SPEED_DURATION,
  EFFECT_STRENGTH_DURATION,
  EFFECT_WATER_BREATHING_DURATION,
  FISHING_ROD_DURABILITY,
  FORTUNE_BONUS_PER_LEVEL,
  GRASS_SEED_DROP_CHANCE,
  INVENTORY_SLOTS,
  LEAVES_SAPLING_DROP_CHANCE,
  MAX_STACK_SIZE,
  SPEAR_MELEE_REACH
} from "@/lib/game/config";
import type { ArmorSlot, EquippedArmor, InventorySlot, ItemDef } from "@/lib/game/types";

export const ARMOR_SLOTS: ArmorSlot[] = ["helmet", "face_mask", "neck_protection", "chestplate", "leggings", "boots"];
export const ARMOR_SLOT_LABELS: Record<ArmorSlot, string> = {
  helmet: "Helmet",
  face_mask: "Face Mask",
  neck_protection: "Neck Protection",
  chestplate: "Chestplate",
  leggings: "Leggings",
  boots: "Boots"
};

export function createEmptyArmorEquipment(): EquippedArmor {
  return {
    helmet: null,
    face_mask: null,
    neck_protection: null,
    chestplate: null,
    leggings: null,
    boots: null
  };
}

export const BREAK_HARDNESS: Partial<Record<BlockId, number>> = {
  ...Object.fromEntries(DOOR_BLOCK_IDS.map((block) => [block, 3])),
  [BlockId.Grass]: 2,
  [BlockId.Dirt]: 2,
  [BlockId.Sand]: 2,
  [BlockId.Leaves]: 2,
  [BlockId.Wood]: 3,
  [BlockId.Planks]: 3,
  [BlockId.Stone]: 5,
  [BlockId.Cobblestone]: 5,
  [BlockId.Brick]: 5,
  [BlockId.Glass]: 2,
  [BlockId.CoalOre]: 6,
  [BlockId.SliverOre]: 7,
  [BlockId.RubyOre]: 9,
  [BlockId.GoldOre]: 11,
  [BlockId.SapphireOre]: 12,
  [BlockId.DiamondOre]: 14,
  [BlockId.Snow]: 2,
  [BlockId.Cactus]: 2,
  [BlockId.Bed]: 2,
  [BlockId.Farmland]: 1,
  [BlockId.WheatStage0]: 1,
  [BlockId.WheatStage1]: 1,
  [BlockId.WheatStage2]: 1,
  [BlockId.WheatStage3]: 1,
  [BlockId.Furnace]: 5,
  [BlockId.Chest]: 3,
  [BlockId.BrewingStand]: 4,
  [BlockId.EnchantingTable]: 6,
  [BlockId.Anvil]: 6,
  [BlockId.Grindstone]: 5,
  [BlockId.MossyCobblestone]: 5,
  // A spawner is hard to break and drops nothing (no BLOCK_TO_SLOT entry).
  [BlockId.Spawner]: 30,
  [BlockId.Torch]: 1,
  [BlockId.Tnt]: 1,
  [BlockId.Sapling]: 1,
  [BlockId.Kelp]: 1,
  [BlockId.CoralPink]: 2,
  [BlockId.CoralBlue]: 2,
  // Redstone components snap off instantly; the lamp breaks like glass-ish gear.
  [BlockId.RedstoneWire]: 1,
  [BlockId.RedstoneWireOn]: 1,
  [BlockId.Lever]: 1,
  [BlockId.LeverOn]: 1,
  [BlockId.RedstoneButton]: 1,
  [BlockId.RedstoneButtonOn]: 1,
  [BlockId.PressurePlate]: 1,
  [BlockId.PressurePlateOn]: 1,
  [BlockId.RedstoneTorchOff]: 1,
  [BlockId.RedstoneTorch]: 1,
  [BlockId.RedstoneLamp]: 3,
  [BlockId.RedstoneLampOn]: 3,
  // Rails snap off like the other floor overlays.
  [BlockId.Rail]: 1,
  [BlockId.PoweredRail]: 1,
  [BlockId.PoweredRailOn]: 1,
  [BlockId.DetectorRail]: 1,
  [BlockId.DetectorRailOn]: 1,
  // Half-blocks break a touch faster than their full material.
  [BlockId.PlankSlab]: 2,
  [BlockId.StoneSlab]: 4,
  [BlockId.CobbleSlab]: 4,
  [BlockId.PlankStairsNorth]: 2,
  [BlockId.PlankStairsEast]: 2,
  [BlockId.PlankStairsSouth]: 2,
  [BlockId.PlankStairsWest]: 2,
  [BlockId.StoneStairsNorth]: 4,
  [BlockId.StoneStairsEast]: 4,
  [BlockId.StoneStairsSouth]: 4,
  [BlockId.StoneStairsWest]: 4,
  [BlockId.CobbleStairsNorth]: 4,
  [BlockId.CobbleStairsEast]: 4,
  [BlockId.CobbleStairsSouth]: 4,
  [BlockId.CobbleStairsWest]: 4,
  // The hardest mineable block — a long grind even for the diamond pickaxe
  // that its tier gate requires (see canMineBlock in mining.ts).
  [BlockId.Obsidian]: 40,
  // Soft nether rock — faster than stone even though a pickaxe is required.
  [BlockId.Netherrack]: 4,
  [BlockId.Glowstone]: 2,
  // Deeper than diamond in spirit: slower than diamond ore, far from obsidian.
  [BlockId.BlaziteOre]: 16,
  // Fired brick breaks like the enchanting table — sturdier than raw netherrack.
  [BlockId.NetherBrick]: 6,
  // Between ruby (9) and sliver (7): a mid-tier ore worth a dedicated dig.
  [BlockId.RedstoneOre]: 8,
  // Half-blocks break a touch faster than their full material (the 75-89 rule).
  [BlockId.NetherBrickSlab]: 4,
  [BlockId.NetherBrickStairsNorth]: 4,
  [BlockId.NetherBrickStairsEast]: 4,
  [BlockId.NetherBrickStairsSouth]: 4,
  [BlockId.NetherBrickStairsWest]: 4
};

export const ITEM_DEFS: ItemDef[] = [
  { id: "grass", label: "Grass", kind: "block", blockId: BlockId.Grass },
  { id: "dirt", label: "Dirt", kind: "block", blockId: BlockId.Dirt },
  { id: "stone", label: "Stone", kind: "block", blockId: BlockId.Stone },
  { id: "wood", label: "Wood", kind: "block", blockId: BlockId.Wood },
  { id: "planks", label: "Planks", kind: "block", blockId: BlockId.Planks },
  { id: "cobble", label: "Cobble", kind: "block", blockId: BlockId.Cobblestone },
  { id: "sand", label: "Sand", kind: "block", blockId: BlockId.Sand },
  { id: "brick", label: "Brick", kind: "block", blockId: BlockId.Brick },
  { id: "glass", label: "Glass", kind: "block", blockId: BlockId.Glass },
  { id: "sliver_ore", label: "Sliver Ore", kind: "block", blockId: BlockId.SliverOre },
  { id: "ruby_ore", label: "Ruby Ore", kind: "block", blockId: BlockId.RubyOre },
  { id: "gold_ore", label: "Gold Ore", kind: "block", blockId: BlockId.GoldOre },
  { id: "sapphire_ore", label: "Sapphire Ore", kind: "block", blockId: BlockId.SapphireOre },
  { id: "diamond_ore", label: "Diamond Ore", kind: "block", blockId: BlockId.DiamondOre },
  { id: "snow", label: "Snow", kind: "block", blockId: BlockId.Snow },
  { id: "cactus", label: "Cactus", kind: "block", blockId: BlockId.Cactus },
  { id: "bed", label: "Bed", kind: "block", blockId: BlockId.Bed },
  { id: "furnace", label: "Furnace", kind: "block", blockId: BlockId.Furnace },
  { id: "chest", label: "Chest", kind: "block", blockId: BlockId.Chest },
  { id: "brewing_stand", label: "Brewing Stand", kind: "block", blockId: BlockId.BrewingStand },
  { id: "enchanting_table", label: "Enchanting Table", kind: "block", blockId: BlockId.EnchantingTable },
  { id: "anvil", label: "Anvil", kind: "block", blockId: BlockId.Anvil },
  { id: "grindstone", label: "Grindstone", kind: "block", blockId: BlockId.Grindstone },
  { id: "mossy_cobble", label: "Mossy Cobble", kind: "block", blockId: BlockId.MossyCobblestone },
  { id: "torch", label: "Torch", kind: "block", blockId: BlockId.Torch },
  { id: "door", label: "Wood Door", kind: "block", blockId: BlockId.DoorNorthLower },
  // Redstone-lite components. The dust item places wire; the torch item places
  // the LIT variant (the power pass turns it off on a powered support).
  { id: "redstone", label: "Redstone Dust", kind: "block", blockId: BlockId.RedstoneWire },
  { id: "lever", label: "Lever", kind: "block", blockId: BlockId.Lever },
  { id: "stone_button", label: "Stone Button", kind: "block", blockId: BlockId.RedstoneButton },
  { id: "pressure_plate", label: "Pressure Plate", kind: "block", blockId: BlockId.PressurePlate },
  { id: "redstone_torch", label: "Redstone Torch", kind: "block", blockId: BlockId.RedstoneTorch },
  { id: "redstone_lamp", label: "Redstone Lamp", kind: "block", blockId: BlockId.RedstoneLamp },
  // Rails place only on solid ground (see mining.ts); minecarts ride them.
  { id: "rail", label: "Rail", kind: "block", blockId: BlockId.Rail },
  { id: "powered_rail", label: "Powered Rail", kind: "block", blockId: BlockId.PoweredRail },
  { id: "detector_rail", label: "Detector Rail", kind: "block", blockId: BlockId.DetectorRail },
  // Half-blocks. A stair item carries its north id; placement re-orients it by
  // player yaw (orientStair in mining.ts, the door-facing pattern).
  { id: "plank_slab", label: "Plank Slab", kind: "block", blockId: BlockId.PlankSlab },
  { id: "stone_slab", label: "Stone Slab", kind: "block", blockId: BlockId.StoneSlab },
  { id: "cobble_slab", label: "Cobble Slab", kind: "block", blockId: BlockId.CobbleSlab },
  { id: "plank_stairs", label: "Plank Stairs", kind: "block", blockId: BlockId.PlankStairsNorth },
  { id: "stone_stairs", label: "Stone Stairs", kind: "block", blockId: BlockId.StoneStairsNorth },
  { id: "cobble_stairs", label: "Cobble Stairs", kind: "block", blockId: BlockId.CobbleStairsNorth },
  // Created by quenching lava with a water bucket; the portal-frame material.
  { id: "obsidian", label: "Obsidian", kind: "block", blockId: BlockId.Obsidian },
  // Nether blocks: the landmass rock and the glowing ceiling crystal (placing
  // glowstone back down makes it a portable light source).
  { id: "netherrack", label: "Netherrack", kind: "block", blockId: BlockId.Netherrack },
  { id: "glowstone", label: "Glowstone", kind: "block", blockId: BlockId.Glowstone },
  // The fortress material — smelt netherrack in a furnace to make more.
  { id: "nether_brick", label: "Nether Brick", kind: "block", blockId: BlockId.NetherBrick },
  { id: "nether_brick_slab", label: "Nether Brick Slab", kind: "block", blockId: BlockId.NetherBrickSlab },
  { id: "nether_brick_stairs", label: "Nether Brick Stairs", kind: "block", blockId: BlockId.NetherBrickStairsNorth },
  { id: "wood_pickaxe", label: "Wood Pickaxe", kind: "tool", minePower: 1.05, mineTier: 1, maxDurability: 70 },
  { id: "stone_pickaxe", label: "Stone Pickaxe", kind: "tool", minePower: 1.55, mineTier: 2, maxDurability: 140 },
  { id: "sliver_pickaxe", label: "Sliver Pickaxe", kind: "tool", minePower: 2.2, mineTier: 3, maxDurability: 240 },
  { id: "ruby_pickaxe", label: "Ruby Pickaxe", kind: "tool", minePower: 2.8, mineTier: 4, maxDurability: 340 },
  { id: "sapphire_pickaxe", label: "Sapphire Pickaxe", kind: "tool", minePower: 3.3, mineTier: 5, maxDurability: 430 },
  { id: "gold_pickaxe", label: "Gold Pickaxe", kind: "tool", minePower: 3.8, mineTier: 6, maxDurability: 520 },
  { id: "diamond_pickaxe", label: "Diamond Pickaxe", kind: "tool", minePower: 4.4, mineTier: 7, maxDurability: 700 },
  // The post-diamond tier, forged from smelted nether blazite (tier 8 — above
  // every gate in the game, so it also chews obsidian and blazite ore).
  { id: "blazite_pickaxe", label: "Blazite Pickaxe", kind: "tool", minePower: 5.0, mineTier: 8, maxDurability: 900 },
  // A durable tool used (via the right-click held-item path) to fish, not to mine —
  // minePower 0 means it breaks no blocks; it renders from a custom sprite grid.
  { id: "fishing_rod", label: "Fishing Rod", kind: "tool", minePower: 0, mineTier: 0, maxDurability: FISHING_ROD_DURABILITY },
  // Strikes sparks — used (via the right-click held-item path) to light a
  // nether portal's obsidian frame; each ignition wears it by one.
  { id: "flint_and_steel", label: "Flint & Steel", kind: "tool", minePower: 0, mineTier: 0, maxDurability: 64 },
  // Buckets carry one fluid block (right-click use — see interact.ts). Empties
  // stack in bundles; a filled bucket is a single sloshing payload.
  { id: "bucket", label: "Bucket", kind: "material", stackSize: 16 },
  { id: "water_bucket", label: "Water Bucket", kind: "material", stackSize: 1 },
  { id: "lava_bucket", label: "Lava Bucket", kind: "material", stackSize: 1 },
  // Nether materials: glowstone dust recombines into the block (4 → 1); raw
  // blazite ore smelts into ingots for the post-diamond gear tier.
  { id: "glowstone_dust", label: "Glowstone Dust", kind: "material" },
  { id: "blazite_ore", label: "Blazite Ore", kind: "material" },
  { id: "blazite_ingot", label: "Blazite Ingot", kind: "material" },
  { id: "food", label: "Food", kind: "food", hunger: 7 },
  // Mob materials — craft ingredients with no direct use on their own yet.
  { id: "wool", label: "Wool", kind: "material" },
  { id: "feather", label: "Feather", kind: "material" },
  { id: "bone", label: "Bone", kind: "material" },
  // Ground bone: a fertilizer that instantly grows saplings and advances crops.
  { id: "bone_meal", label: "Bone Meal", kind: "material" },
  { id: "leather", label: "Leather", kind: "material" },
  { id: "string", label: "String", kind: "material" },
  // Furnace fuels: coal is mined from coal ore, charcoal is smelted from wood.
  // Both are interchangeable as the smelting/torch "fuel" ingredient.
  { id: "coal", label: "Coal", kind: "material" },
  { id: "charcoal", label: "Charcoal", kind: "material" },
  // Creeper drop; crafts TNT. TNT places like a block and ignites with a torch.
  { id: "gunpowder", label: "Gunpowder", kind: "material" },
  { id: "tnt", label: "TNT", kind: "block", blockId: BlockId.Tnt },
  // Trade currency: earn emeralds by selling materials to a villager, spend them on goods.
  { id: "emerald", label: "Emerald", kind: "material" },
  // Brewing — a glass bottle is the base for every potion; each potion drinks
  // (via the eat key) to grant its timed status effect. Potions are `material`
  // so they carry no hunger; drinking consumes the whole item (no bottle back).
  { id: "empty_bottle", label: "Glass Bottle", kind: "material" },
  { id: "potion_speed", label: "Potion of Swiftness", kind: "material", effect: { id: "speed", durationSeconds: EFFECT_SPEED_DURATION } },
  { id: "potion_strength", label: "Potion of Strength", kind: "material", effect: { id: "strength", durationSeconds: EFFECT_STRENGTH_DURATION } },
  { id: "potion_regeneration", label: "Potion of Regeneration", kind: "material", effect: { id: "regeneration", durationSeconds: EFFECT_REGEN_DURATION } },
  {
    id: "potion_fire_resistance",
    label: "Potion of Fire Resistance",
    kind: "material",
    effect: { id: "fire_resistance", durationSeconds: EFFECT_FIRE_RESIST_DURATION }
  },
  {
    id: "potion_water_breathing",
    label: "Potion of Water Breathing",
    kind: "material",
    effect: { id: "water_breathing", durationSeconds: EFFECT_WATER_BREATHING_DURATION }
  },
  { id: "potion_haste", label: "Potion of Haste", kind: "material", effect: { id: "haste", durationSeconds: EFFECT_HASTE_DURATION } },
  { id: "potion_resistance", label: "Potion of Resistance", kind: "material", effect: { id: "resistance", durationSeconds: EFFECT_RESISTANCE_DURATION } },
  { id: "potion_jump_boost", label: "Potion of Leaping", kind: "material", effect: { id: "jump_boost", durationSeconds: EFFECT_JUMP_BOOST_DURATION } },
  // Mob meats — edible raw; rotten flesh fills little, fresh meat more.
  { id: "rotten_flesh", label: "Rotten Flesh", kind: "food", hunger: 2 },
  { id: "raw_chicken", label: "Raw Chicken", kind: "food", hunger: 3 },
  { id: "raw_mutton", label: "Raw Mutton", kind: "food", hunger: 3 },
  { id: "raw_beef", label: "Raw Beef", kind: "food", hunger: 3 },
  { id: "raw_porkchop", label: "Raw Porkchop", kind: "food", hunger: 3 },
  // Fishing — reeled from water; cooks to a heartier meal at a furnace.
  { id: "raw_fish", label: "Raw Fish", kind: "food", hunger: 2 },
  // Farming
  { id: "wood_hoe", label: "Wood Hoe", kind: "tool", minePower: 1.0, mineTier: 0, maxDurability: 90 },
  { id: "sapling", label: "Sapling", kind: "block", blockId: BlockId.Sapling },
  // Ocean flora — kelp is harvested from ocean-floor stalks and dries into a
  // light snack at a furnace; corals are decorative reef blocks.
  { id: "kelp", label: "Kelp", kind: "block", blockId: BlockId.Kelp },
  { id: "coral_pink", label: "Pink Coral", kind: "block", blockId: BlockId.CoralPink },
  { id: "coral_blue", label: "Blue Coral", kind: "block", blockId: BlockId.CoralBlue },
  { id: "dried_kelp", label: "Dried Kelp", kind: "food", hunger: 2 },
  { id: "seeds", label: "Wheat Seeds", kind: "material" },
  { id: "wheat", label: "Wheat", kind: "material" },
  { id: "bread", label: "Bread", kind: "food", hunger: 6 },
  // Cooked meats — smelted in a furnace; restore more than their raw form.
  { id: "cooked_chicken", label: "Cooked Chicken", kind: "food", hunger: 8 },
  { id: "cooked_mutton", label: "Cooked Mutton", kind: "food", hunger: 8 },
  { id: "cooked_beef", label: "Cooked Beef", kind: "food", hunger: 8 },
  { id: "cooked_porkchop", label: "Cooked Porkchop", kind: "food", hunger: 8 },
  { id: "cooked_fish", label: "Cooked Fish", kind: "food", hunger: 6 },
  { id: "knife", label: "Knife", kind: "weapon", attack: 9, maxDurability: 50 },
  { id: "wood_sword", label: "Wood Sword", kind: "weapon", attack: 13, maxDurability: 80 },
  { id: "stone_sword", label: "Stone Sword", kind: "weapon", attack: 18, maxDurability: 160 },
  { id: "sliver_sword", label: "Sliver Sword", kind: "weapon", attack: 24, maxDurability: 260 },
  { id: "ruby_sword", label: "Ruby Sword", kind: "weapon", attack: 31, maxDurability: 360 },
  { id: "sapphire_sword", label: "Sapphire Sword", kind: "weapon", attack: 35, maxDurability: 450 },
  { id: "gold_sword", label: "Gold Sword", kind: "weapon", attack: 40, maxDurability: 540 },
  { id: "diamond_sword", label: "Diamond Sword", kind: "weapon", attack: 47, maxDurability: 720 },
  // Post-diamond, still under the boss-trophy Dragon Sword (60/1200).
  { id: "blazite_sword", label: "Blazite Sword", kind: "weapon", attack: 53, maxDurability: 950 },
  {
    id: "wood_spear",
    label: "Wood Spear",
    kind: "weapon",
    attack: 11,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 15,
    maxDurability: 70
  },
  {
    id: "stone_spear",
    label: "Stone Spear",
    kind: "weapon",
    attack: 16,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 21,
    maxDurability: 140
  },
  {
    id: "sliver_spear",
    label: "Sliver Spear",
    kind: "weapon",
    attack: 22,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 28,
    maxDurability: 230
  },
  {
    id: "ruby_spear",
    label: "Ruby Spear",
    kind: "weapon",
    attack: 29,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 36,
    maxDurability: 330
  },
  {
    id: "sapphire_spear",
    label: "Sapphire Spear",
    kind: "weapon",
    attack: 33,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 41,
    maxDurability: 420
  },
  {
    id: "gold_spear",
    label: "Gold Spear",
    kind: "weapon",
    attack: 38,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 47,
    maxDurability: 500
  },
  {
    id: "diamond_spear",
    label: "Diamond Spear",
    kind: "weapon",
    attack: 45,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 55,
    maxDurability: 680
  },
  {
    id: "blazite_spear",
    label: "Blazite Spear",
    kind: "weapon",
    attack: 50,
    meleeReach: SPEAR_MELEE_REACH,
    throwDamage: 62,
    maxDurability: 880
  },
  // Bow fires arrows; it never melees (attack 0), so the attack input branches
  // to firing when a bow is held. Arrows are the consumable ammo.
  { id: "bow", label: "Bow", kind: "weapon", attack: 0, maxDurability: 200 },
  { id: "arrow", label: "Arrow", kind: "material" },
  { id: "raft", label: "Raft", kind: "vehicle" },
  { id: "ship", label: "Ship", kind: "vehicle" },
  // Places onto a rail block and is ridden along the track (vehicles.ts).
  { id: "minecart", label: "Minecart", kind: "vehicle" },
  // Looted from shipwrecks (and rarely fished up): while held, a compass HUD
  // points to the nearest unearthed buried-treasure chest (see bossTracking.ts).
  { id: "treasure_map", label: "Treasure Map", kind: "material" },
  // Endgame: a diamond-gated totem summons the boss; its Dragon Heart drop
  // crafts the best-in-game Dragon Sword.
  { id: "boss_summoner", label: "Cursed Totem", kind: "material" },
  // Sounded at a village to call down a raid (systems/raid.ts).
  { id: "ominous_horn", label: "Ominous Horn", kind: "material" },
  { id: "dragon_heart", label: "Dragon Heart", kind: "material" },
  { id: "dragon_sword", label: "Dragon Sword", kind: "weapon", attack: 60, maxDurability: 1200 },
  { id: "helmet", label: "Helmet", kind: "armor", armorSlot: "helmet", defense: 2, maxDurability: 260 },
  { id: "face_mask", label: "Face Mask", kind: "armor", armorSlot: "face_mask", defense: 2, maxDurability: 220 },
  { id: "neck_protection", label: "Neck Protection", kind: "armor", armorSlot: "neck_protection", defense: 2, maxDurability: 230 },
  { id: "chestplate", label: "Chestplate", kind: "armor", armorSlot: "chestplate", defense: 4, maxDurability: 420 },
  { id: "leggings", label: "Leggings", kind: "armor", armorSlot: "leggings", defense: 3, maxDurability: 340 },
  { id: "boots", label: "Boots", kind: "armor", armorSlot: "boots", defense: 2, maxDurability: 250 }
];

export const ITEM_DEF_BY_ID: Record<string, ItemDef> = Object.fromEntries(ITEM_DEFS.map((item) => [item.id, item]));

export function maxStackSizeForItem(itemId: string): number {
  const def = ITEM_DEF_BY_ID[itemId];
  if (def?.maxDurability) return 1;
  return def?.stackSize ?? MAX_STACK_SIZE;
}

export function createEmptySlot(): InventorySlot {
  return { id: null, label: "Empty", kind: null, count: 0 };
}

export function createSlot(itemId: string, count: number): InventorySlot {
  const def = ITEM_DEF_BY_ID[itemId];
  if (!def) return createEmptySlot();
  const slot: InventorySlot = { ...def, count: Math.min(maxStackSizeForItem(itemId), Math.max(0, Math.floor(count))) };
  if ((def.kind === "tool" || def.kind === "weapon" || def.kind === "armor") && def.maxDurability) {
    slot.maxDurability = def.maxDurability;
    slot.durability = def.maxDurability;
  }
  return slot;
}

/** The name to show for a slot — its player-set anvil name if any, else the item label. */
export function displayName(slot: InventorySlot): string {
  return slot.customName ?? slot.label;
}

/**
 * The material a piece of durable gear is repaired with at the anvil — its
 * dominant crafting-tier ingredient. Gear absent from this map (none today) can
 * still be combined with a duplicate; it just has no material-repair option.
 */
export const REPAIR_MATERIAL_BY_ITEM: Record<string, string> = {
  wood_pickaxe: "planks",
  wood_sword: "planks",
  wood_spear: "planks",
  wood_hoe: "planks",
  stone_pickaxe: "cobble",
  stone_sword: "cobble",
  stone_spear: "cobble",
  knife: "stone",
  sliver_pickaxe: "sliver_ore",
  sliver_sword: "sliver_ore",
  sliver_spear: "sliver_ore",
  ruby_pickaxe: "ruby_ore",
  ruby_sword: "ruby_ore",
  ruby_spear: "ruby_ore",
  gold_pickaxe: "gold_ore",
  gold_sword: "gold_ore",
  gold_spear: "gold_ore",
  sapphire_pickaxe: "sapphire_ore",
  sapphire_sword: "sapphire_ore",
  sapphire_spear: "sapphire_ore",
  diamond_pickaxe: "diamond_ore",
  diamond_sword: "diamond_ore",
  diamond_spear: "diamond_ore",
  blazite_pickaxe: "blazite_ingot",
  blazite_sword: "blazite_ingot",
  blazite_spear: "blazite_ingot",
  dragon_sword: "diamond_ore",
  bow: "string",
  fishing_rod: "string",
  // Armor is repaired with its dominant ore.
  helmet: "sapphire_ore",
  face_mask: "sapphire_ore",
  neck_protection: "gold_ore",
  chestplate: "gold_ore",
  leggings: "gold_ore",
  boots: "gold_ore"
};

export function createInitialInventory(): InventorySlot[] {
  const slots: InventorySlot[] = Array.from({ length: INVENTORY_SLOTS }, () => createEmptySlot());
  const starter: Array<{ id: string; count: number }> = [
    { id: "grass", count: 64 },
    { id: "dirt", count: 64 },
    { id: "stone", count: 64 },
    { id: "wood", count: 64 },
    { id: "planks", count: 20 },
    { id: "cobble", count: 20 },
    { id: "sand", count: 20 },
    { id: "wood_pickaxe", count: 1 },
    { id: "knife", count: 1 }
  ];
  for (let i = 0; i < starter.length && i < slots.length; i += 1) slots[i] = createSlot(starter[i].id, starter[i].count);
  return slots;
}

export const BLOCK_TO_SLOT: Partial<Record<BlockId, string>> = {
  [BlockId.Grass]: "grass",
  [BlockId.Dirt]: "dirt",
  [BlockId.Stone]: "stone",
  [BlockId.Wood]: "wood",
  // Leaves drop only a sapling (by chance) — handled in rollBlockDrops, not here.
  [BlockId.Planks]: "planks",
  [BlockId.Cobblestone]: "cobble",
  [BlockId.Sand]: "sand",
  [BlockId.Brick]: "brick",
  [BlockId.Glass]: "glass",
  // Coal ore drops the usable coal item directly (not a placeable ore block).
  [BlockId.CoalOre]: "coal",
  [BlockId.SliverOre]: "sliver_ore",
  [BlockId.RubyOre]: "ruby_ore",
  [BlockId.GoldOre]: "gold_ore",
  [BlockId.SapphireOre]: "sapphire_ore",
  [BlockId.DiamondOre]: "diamond_ore",
  [BlockId.Snow]: "snow",
  [BlockId.Cactus]: "cactus",
  [BlockId.Bed]: "bed",
  [BlockId.Furnace]: "furnace",
  [BlockId.Chest]: "chest",
  [BlockId.BrewingStand]: "brewing_stand",
  [BlockId.EnchantingTable]: "enchanting_table",
  [BlockId.Anvil]: "anvil",
  [BlockId.Grindstone]: "grindstone",
  [BlockId.MossyCobblestone]: "mossy_cobble",
  [BlockId.Torch]: "torch",
  [BlockId.Tnt]: "tnt",
  [BlockId.Sapling]: "sapling",
  [BlockId.Kelp]: "kelp",
  [BlockId.CoralPink]: "coral_pink",
  [BlockId.CoralBlue]: "coral_blue",
  [BlockId.DoorNorthLower]: "door",
  // Redstone components: on and off variants both drop the one item.
  [BlockId.RedstoneWire]: "redstone",
  [BlockId.RedstoneWireOn]: "redstone",
  [BlockId.Lever]: "lever",
  [BlockId.LeverOn]: "lever",
  [BlockId.RedstoneButton]: "stone_button",
  [BlockId.RedstoneButtonOn]: "stone_button",
  [BlockId.PressurePlate]: "pressure_plate",
  [BlockId.PressurePlateOn]: "pressure_plate",
  [BlockId.RedstoneTorchOff]: "redstone_torch",
  [BlockId.RedstoneTorch]: "redstone_torch",
  [BlockId.RedstoneLamp]: "redstone_lamp",
  [BlockId.RedstoneLampOn]: "redstone_lamp",
  [BlockId.Rail]: "rail",
  [BlockId.PoweredRail]: "powered_rail",
  [BlockId.PoweredRailOn]: "powered_rail",
  [BlockId.DetectorRail]: "detector_rail",
  [BlockId.DetectorRailOn]: "detector_rail",
  // Every stair facing drops the one item (the doors precedent).
  [BlockId.PlankSlab]: "plank_slab",
  [BlockId.StoneSlab]: "stone_slab",
  [BlockId.CobbleSlab]: "cobble_slab",
  [BlockId.PlankStairsNorth]: "plank_stairs",
  [BlockId.PlankStairsEast]: "plank_stairs",
  [BlockId.PlankStairsSouth]: "plank_stairs",
  [BlockId.PlankStairsWest]: "plank_stairs",
  [BlockId.StoneStairsNorth]: "stone_stairs",
  [BlockId.StoneStairsEast]: "stone_stairs",
  [BlockId.StoneStairsSouth]: "stone_stairs",
  [BlockId.StoneStairsWest]: "stone_stairs",
  [BlockId.CobbleStairsNorth]: "cobble_stairs",
  [BlockId.CobbleStairsEast]: "cobble_stairs",
  [BlockId.CobbleStairsSouth]: "cobble_stairs",
  [BlockId.CobbleStairsWest]: "cobble_stairs",
  [BlockId.Obsidian]: "obsidian",
  [BlockId.Netherrack]: "netherrack",
  [BlockId.NetherBrick]: "nether_brick",
  [BlockId.NetherBrickSlab]: "nether_brick_slab",
  [BlockId.NetherBrickStairsNorth]: "nether_brick_stairs",
  [BlockId.NetherBrickStairsEast]: "nether_brick_stairs",
  [BlockId.NetherBrickStairsSouth]: "nether_brick_stairs",
  [BlockId.NetherBrickStairsWest]: "nether_brick_stairs",
  // Glowstone drops 2-4 dust — handled in rollBlockDrops, not here.
  // Redstone ore shatters into 4-5 dust — also handled in rollBlockDrops.
  // Blazite ore drops the smeltable material item (the coal-ore pattern).
  [BlockId.BlaziteOre]: "blazite_ore",
  // Tilled soil reverts to dirt; immature wheat returns its seed.
  [BlockId.Farmland]: "dirt",
  [BlockId.WheatStage0]: "seeds",
  [BlockId.WheatStage1]: "seeds",
  [BlockId.WheatStage2]: "seeds"
};

/** Ores whose mined yield the Fortune enchantment multiplies (their `BLOCK_TO_SLOT` item is the drop). */
const FORTUNE_ORE_BLOCKS = new Set<BlockId>([
  BlockId.CoalOre,
  BlockId.SliverOre,
  BlockId.RubyOre,
  BlockId.GoldOre,
  BlockId.SapphireOre,
  BlockId.DiamondOre,
  BlockId.BlaziteOre
]);

/**
 * Items a broken block yields. The default is its single `BLOCK_TO_SLOT` entry;
 * grass occasionally also drops a seed (the natural seed source), mature wheat
 * drops wheat plus 1–2 seeds, and leaves occasionally drop a sapling (their only
 * yield — the renewable tree source). `fortuneLevel` (from the Fortune tool used)
 * rolls a bonus on **ore** drops only. `rng` is injectable for deterministic tests.
 */
export function rollBlockDrops(block: BlockId, rng: () => number, fortuneLevel = 0): Array<{ itemId: string; count: number }> {
  if (isDoorBlock(block)) return [{ itemId: "door", count: 1 }];
  const drops: Array<{ itemId: string; count: number }> = [];
  const base = BLOCK_TO_SLOT[block];
  if (base) {
    let count = 1;
    if (fortuneLevel > 0 && FORTUNE_ORE_BLOCKS.has(block)) {
      count += Math.floor(rng() * (fortuneLevel * FORTUNE_BONUS_PER_LEVEL + 1));
    }
    drops.push({ itemId: base, count });
  }

  if (block === BlockId.Leaves && rng() < LEAVES_SAPLING_DROP_CHANCE) {
    drops.push({ itemId: "sapling", count: 1 });
  }
  // Glowstone shatters into 2-4 dust (its only yield — 4 dust recombine into
  // the block); Fortune adds its level, capped at a full block's worth.
  if (block === BlockId.Glowstone) {
    drops.push({ itemId: "glowstone_dust", count: Math.min(4, 2 + Math.floor(rng() * 3) + fortuneLevel) });
  }
  // Redstone ore shatters into 4-5 dust plus Fortune's level — a multi-drop
  // like glowstone, not a 1-per-block ore, because one vein has to be able to
  // fund a real circuit now that the ore is the dust's only source.
  if (block === BlockId.RedstoneOre) {
    drops.push({ itemId: "redstone", count: 4 + Math.floor(rng() * 2) + fortuneLevel });
  }
  if (block === BlockId.Grass && rng() < GRASS_SEED_DROP_CHANCE) {
    drops.push({ itemId: "seeds", count: 1 });
  }
  if (block === BlockId.WheatStage3) {
    drops.push({ itemId: "wheat", count: 1 });
    drops.push({ itemId: "seeds", count: 1 + Math.floor(rng() * 2) });
  }
  return drops;
}
