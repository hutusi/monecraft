import { CHEST_SLOTS, CUSTOM_NAME_MAX_LEN, HOTBAR_SLOTS, INVENTORY_SLOTS, MAX_HEARTS, MAX_HUNGER, MAX_STACK_SIZE, WORLDGEN_VERSION } from "@/lib/game/config";
import { ENCHANTMENT_DEFS } from "@/lib/game/enchantments";
import { ARMOR_SLOTS, createEmptyArmorEquipment, createEmptySlot, createSlot, ITEM_DEF_BY_ID, maxStackSizeForItem } from "@/lib/game/items";
import type {
  DimensionId,
  DimensionSection,
  EffectId,
  Enchantment,
  EnchantmentId,
  EquippedArmor,
  SaveData,
  SaveDataV1,
  SaveDataV2,
  SaveDataV3,
  SaveDataV4,
  SaveDataV5,
  SaveDataV6,
  SaveDataV7,
  SaveDataV8,
  SaveDataV9,
  SaveDataV10,
  SaveDataV11,
  SaveDataV12,
  SaveDataV13,
  SaveDataV14,
  SaveDataV15,
  SaveDataV16,
  SaveDataV17,
  SaveOrigin,
  SavedPlayer,
  SavedContainer,
  SavedEffect,
  SavedEquippedArmor,
  SavedMob,
  SavedVehicle,
  SavedSlot,
  SavedStat,
  InventorySlot,
  MobFaction,
  VehicleKind
} from "@/lib/game/types";
import { isGameMode, type GameMode } from "@/lib/game/gameModes";
import { isDifficulty, type Difficulty } from "@/lib/game/difficulties";
import { MOB_TEMPLATES } from "@/lib/game/mobs";
import { isProfession } from "@/lib/game/trades";
import type { MobState } from "@/lib/game/engine/state";

/**
 * Migrates a v1 save (40 slots, 10-slot hotbar) to v2 (36 slots, 9-slot
 * hotbar): non-empty slots are packed in order, stackable items merge into
 * earlier stacks, and anything that still overflows 36 slots is dropped.
 */
/** Coerces a persisted hotbar index to a finite integer within 0..HOTBAR_SLOTS-1. */
function normalizeSelectedSlot(value: number): number {
  const index = Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.max(0, Math.min(HOTBAR_SLOTS - 1, index));
}

export function migrateSaveV1toV2(save: SaveDataV1): SaveDataV2 {
  const migrated: SaveDataV2 = { ...save, version: 2, selectedSlot: normalizeSelectedSlot(save.selectedSlot) };

  if (Array.isArray(save.inventorySlots)) {
    const packed: Array<{ id: string | null; count: number; durability?: number }> = [];
    for (const saved of save.inventorySlots) {
      if (!saved?.id || saved.count <= 0) continue;
      // Items without durability stack; merge them into an earlier stack first.
      const stackable = ITEM_DEF_BY_ID[saved.id] ? !ITEM_DEF_BY_ID[saved.id].maxDurability : false;
      let remaining = saved.count;
      if (stackable) {
        for (const slot of packed) {
          if (slot.id !== saved.id || slot.count >= MAX_STACK_SIZE) continue;
          const moved = Math.min(MAX_STACK_SIZE - slot.count, remaining);
          slot.count += moved;
          remaining -= moved;
          if (remaining === 0) break;
        }
      }
      while (remaining > 0 && packed.length < INVENTORY_SLOTS) {
        const moved = Math.min(maxStackSizeForItem(saved.id), remaining);
        packed.push({ id: saved.id, count: moved, durability: saved.durability });
        remaining -= moved;
      }
    }
    migrated.inventorySlots = packed;
  }

  return migrated;
}

/**
 * Migrates a v2 save to v3 — a pure version bump. The new persisted fields
 * (dayClock, hearts, hunger, spawnPoint) are optional, so an older save simply
 * loads with the engine's defaults for them.
 */
export function migrateSaveV2toV3(save: SaveDataV2): SaveDataV3 {
  return { ...save, version: 3 };
}

/**
 * Migrates a v3 save to v4 — a pure version bump. `blockEntities` (chest
 * contents) is optional, so a pre-chest save simply loads with no containers.
 */
export function migrateSaveV3toV4(save: SaveDataV3): SaveDataV4 {
  return { ...save, version: 4 };
}

/**
 * Migrates a v4 save to v5 — a pure version bump. `lootedChests` is optional,
 * so a pre-dungeon save simply loads with no dungeon chests yet looted. (In
 * practice the SAVE_KEY bump to v6 discards pre-dungeon saves, but the
 * migration keeps the version chain complete and the readers total.)
 */
export function migrateSaveV4toV5(save: SaveDataV4): SaveDataV5 {
  return { ...save, version: 5 };
}

/**
 * Migrates a v5 save to v6 — a pure version bump. `effects` (active status
 * effects) is optional, so a pre-effect save simply loads with none active.
 */
export function migrateSaveV5toV6(save: SaveDataV5): SaveDataV6 {
  return { ...save, version: 6 };
}

/**
 * Migrates a v6 save to v7 — a pure version bump. `xp` (and per-slot
 * `enchantments`) are optional, so a pre-XP save simply loads with `xp` 0 and no
 * enchantments.
 */
export function migrateSaveV6toV7(save: SaveDataV6): SaveDataV7 {
  return { ...save, version: 7 };
}

/**
 * Migrates a v7 save to v8 — a pure version bump. `gameMode` is optional, so a
 * pre-mode save simply loads as "survival" (see restoreGameMode).
 */
export function migrateSaveV7toV8(save: SaveDataV7): SaveDataV8 {
  return { ...save, version: 8 };
}

/**
 * Migrates a v8 save to v9 — a pure version bump. `difficulty` is optional, so a
 * pre-difficulty save simply loads as "normal" (see restoreDifficulty).
 */
export function migrateSaveV8toV9(save: SaveDataV8): SaveDataV9 {
  return { ...save, version: 9 };
}

/**
 * Migrates a v9 save to v10 — a pure version bump. `hardcore`/`gameOver` are
 * optional, so a pre-Hardcore save simply loads as a normal, non-hardcore world
 * (see restoreHardcore/restoreGameOver).
 */
export function migrateSaveV9toV10(save: SaveDataV9): SaveDataV10 {
  return { ...save, version: 10 };
}

/**
 * Migrates a v10 save to v11. v11 adds an optional per-item `customName` (the
 * anvil rename) inside each `SavedSlot`; the Mending enchantment rides the
 * existing per-slot `enchantments`. Both are additive, so this is a pure version
 * bump and pre-v11 saves load with no custom names.
 */
export function migrateSaveV10toV11(save: SaveDataV10): SaveDataV11 {
  return { ...save, version: 11 };
}

/**
 * Migrates a v11 save to v12 — armor moves to dedicated storage. The legacy
 * `equippedArmor` was a by-id reference into `inventorySlots` (the worn item also
 * lived in the inventory). For each valid equip, move the matching inventory item
 * out into the armor record (preserving durability/enchantments/customName); drop
 * equips whose item isn't found or isn't valid armor for the slot. Pre-`inventorySlots`
 * (legacy counts-only) saves simply drop the equip map and keep items in inventory.
 */
export function migrateSaveV11toV12(save: SaveDataV11): SaveDataV12 {
  const legacy = save.equippedArmor;
  if (!legacy || !Array.isArray(save.inventorySlots)) {
    return { ...save, version: 12, equippedArmor: undefined };
  }
  const slots = save.inventorySlots.slice();
  const equipped: SavedEquippedArmor = {};
  for (const armorSlot of ARMOR_SLOTS) {
    const id = legacy[armorSlot];
    if (!id) continue;
    const def = ITEM_DEF_BY_ID[id];
    if (def?.kind !== "armor" || def.armorSlot !== armorSlot) continue; // drop invalid equips
    const idx = slots.findIndex((s) => s?.id === id && s.count > 0);
    if (idx < 0) continue; // item not in inventory → drop the equip
    equipped[armorSlot] = slots[idx]; // preserves durability/enchantments/customName
    slots[idx] = { id: null, count: 0 };
  }
  return { ...save, version: 12, inventorySlots: slots, equippedArmor: equipped };
}

/**
 * Migrates a v12 save to v13 — a pure version bump. `stats` (gameplay counters)
 * and `advancements` (unlocked ids) are optional, so a pre-progression save
 * simply loads with no stats and no advancements yet earned.
 */
export function migrateSaveV12toV13(save: SaveDataV12): SaveDataV13 {
  return { ...save, version: 13 };
}

/**
 * Migrates a v13 save to v14 — a pure version bump. `mobs` (persisted pets) is
 * optional, so a pre-v14 save simply loads with none and the world re-seeds its
 * wildlife at boot as before.
 */
export function migrateSaveV13toV14(save: SaveDataV13): SaveDataV14 {
  return { ...save, version: 14 };
}

/**
 * Migrates a v14 save to v15 — a pure version bump. A villager resident's
 * `profession` is an additive optional field on its `SavedMob`, so a pre-v15 save
 * simply loads its villagers professionless and the engine assigns one.
 */
export function migrateSaveV14toV15(save: SaveDataV14): SaveDataV15 {
  return { ...save, version: 15 };
}

/**
 * Migrates a v15 save to v16 — a pure version bump. `vehicles` is optional, so
 * older saves load with no placed rafts/ships.
 */
export function migrateSaveV15toV16(save: SaveDataV15): SaveDataV16 {
  return { ...save, version: 16 };
}

/**
 * Migrates a v16 save to v17: the flat single-player fields wrap into
 * `players: [{ id: "local", … }]` (a pure field move — the same values under
 * the same names, with `player` renamed to `position`), and legacy pet owners
 * (the literal "player") rewrite to the local player's id.
 */
export function migrateSaveV16toV17(save: SaveDataV16): SaveDataV17 {
  const {
    gameMode,
    gameOver,
    inventorySlots,
    equippedArmor,
    selectedSlot,
    player,
    hearts,
    hunger,
    spawnPoint,
    effects,
    xp,
    stats,
    advancements,
    mobs,
    ...world
  } = save;
  return {
    ...world,
    version: 17,
    mobs: mobs?.map((mob) => (mob.owner === "player" ? { ...mob, owner: "local" } : mob)),
    players: [
      {
        id: "local",
        position: player,
        inventorySlots,
        equippedArmor,
        selectedSlot,
        gameMode,
        gameOver,
        hearts,
        hunger,
        effects,
        xp,
        stats,
        advancements,
        spawnPoint
      }
    ]
  };
}

/**
 * Migrates a v17 save to v18 — a pure version bump. The new fields are all
 * additive: `dimensions` absent means the world has never had a nether visit,
 * `SavedPlayer.dimension` absent means overworld, and `worldgenVersion` absent
 * marks a pre-v18 save the worldgen guard must GRANDFATHER (see
 * applyWorldgenGuard — discarding those diffs blind would wipe every migrated
 * world's builds).
 */
export function migrateSaveV17toV18(save: SaveDataV17): SaveData {
  return { ...save, version: 18 };
}

/**
 * The documented worldgen staleness rule, enforced: a save stamped by a
 * DIFFERENT worldgen version has every dimension's world half discarded —
 * block diffs, chest contents, looted-chest memory, persistent mobs, vehicles,
 * and the villages-seeded flag (so villages repopulate) — and the world reboots
 * from its seed. Players are kept: the boot unstuck check and the bed-block
 * respawn re-check already absorb stale positions/spawn points. A save with NO
 * stamp (anything migrated from ≤v17) is grandfathered untouched — the guard
 * only ever acts on a stamp `serialize()` itself wrote.
 */
export function applyWorldgenGuard(save: SaveData): SaveData {
  if (typeof save.worldgenVersion !== "number" || !Number.isFinite(save.worldgenVersion)) return save;
  if (save.worldgenVersion === WORLDGEN_VERSION) return save;
  return {
    ...save,
    changes: [],
    blockEntities: undefined,
    lootedChests: undefined,
    mobs: undefined,
    vehicles: undefined,
    dimensions: undefined,
    villagesSeeded: undefined
  };
}

/**
 * One dimension's world half of a save, dimension-agnostically: the overworld
 * IS the top level (compatibility — no data moved at v18), other dimensions
 * live under `dimensions`. A never-visited dimension reads as an empty section.
 */
export function dimensionSectionOf(save: SaveData, dimension: DimensionId): DimensionSection {
  if (dimension === "overworld") {
    return { changes: save.changes, blockEntities: save.blockEntities, lootedChests: save.lootedChests, mobs: save.mobs, vehicles: save.vehicles };
  }
  return save.dimensions?.[dimension] ?? { changes: [] };
}

// Every known dimension, keyed so a new DimensionId is a compile error here.
const VALID_DIMENSIONS: Record<DimensionId, true> = { overworld: true, nether: true };

/** Restores which dimension a player is in; "overworld" when absent or unknown. */
export function restorePlayerDimension(saved: SavedPlayer): DimensionId {
  return typeof saved.dimension === "string" && Object.hasOwn(VALID_DIMENSIONS, saved.dimension) ? saved.dimension : "overworld";
}

/** Restores the one-shot portal-arrival anchor; null when absent or non-finite. */
export function restorePortalArrival(saved: SavedPlayer): { x: number; y: number; z: number } | null {
  const a = saved.portalArrival;
  if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) return null;
  return { x: Math.floor(a.x), y: Math.floor(a.y), z: Math.floor(a.z) };
}

/**
 * The voxel array is a Uint8Array, so a block id outside 0–255 would not fail
 * loudly — it would wrap (`300 & 255` = 44) and silently become a DIFFERENT
 * real block. Ids are deliberately NOT allow-listed against `BlockId`: it is a
 * `const enum` (erased at runtime, so there is nothing to enumerate), and a
 * hand-maintained ceiling would silently discard legitimate blocks the day
 * someone appends an id and forgets to raise it — trading a cosmetic failure
 * (an unknown id already renders magenta, `BLOCK_COLORS[block] ?? [1, 0, 1]`)
 * for real data loss. 0–255 is the storage width, not a list to keep in sync.
 */
const MAX_STORABLE_BLOCK_ID = 255;

/**
 * `changes` entries reach `applySavedChanges`, which DESTRUCTURES each one
 * (`const [idx, block] of changes`) — so a non-iterable entry throws there, not
 * here — and writes the result straight into the voxel array. Malformed entries
 * are dropped rather than failing the save: one bad pair must not cost a player
 * their world, and every sibling reader in this module (mobs, vehicles,
 * containers, effects, stats) already drops-not-throws.
 */
function sanitizeChanges(value: unknown): Array<[number, number]> {
  if (!Array.isArray(value)) return [];
  const out: Array<[number, number]> = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [index, block] = entry as [unknown, unknown];
    if (!Number.isInteger(index) || (index as number) < 0) continue;
    if (!Number.isInteger(block) || (block as number) < 0 || (block as number) > MAX_STORABLE_BLOCK_ID) continue;
    out.push([index as number, block as number]);
  }
  return out;
}

/**
 * Player entries only need to be objects carrying an id here: every field
 * INSIDE one is read through this module's per-field restorers
 * (restoreInventorySlots, restoreEffects, restoreMobs, …), which are already
 * total. Validating those fields again would duplicate them and give the save
 * format two places to disagree about what a player is. What no one checked is
 * the entry itself — `save.players.find((p) => p.id === …)` in the engine's
 * constructor throws outright on a null.
 */
function sanitizePlayers(value: unknown): SavedPlayer[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((p): p is SavedPlayer => !!p && typeof p === "object" && !Array.isArray(p) && typeof (p as SavedPlayer).id === "string");
}

/**
 * A dimension's world half. `dimensionSectionOf` hands whatever it finds
 * straight to `applySavedChanges`, so a section without a usable `changes`
 * array (`{ nether: {} }`, or a non-object) throws at the for-of. The rest of
 * the section is read by the total per-field readers, so it rides through.
 */
function sanitizeDimensions(value: unknown): SaveData["dimensions"] {
  if (!value || typeof value !== "object") return undefined;
  const nether = (value as { nether?: unknown }).nether;
  if (!nether || typeof nether !== "object") return undefined;
  return { nether: { ...(nether as DimensionSection), changes: sanitizeChanges((nether as DimensionSection).changes) } };
}

/** The save format this build writes and the newest it can read. */
const SAVE_VERSION = 18 satisfies SaveData["version"];

/**
 * Why a save that EXISTS could not be opened. `newer`: written by a later build
 * (a rollback, or a stale tab after a deploy) — intact, just not ours to read.
 * `corrupt`: not a save shape we recognize. `unavailable`: storage or the
 * network failed, so we don't know what's there.
 */
export type UnreadableReason = "newer" | "corrupt" | "unavailable";

/**
 * Thrown by the save readers instead of returning null. Null means exactly one
 * thing — "no save exists, start fresh" — because the caller's next move on null
 * is to boot a new world whose autosave overwrites whatever is stored. Folding
 * "couldn't read it" into null therefore destroyed the very save it failed to
 * read.
 */
export class UnreadableSaveError extends Error {
  readonly reason: UnreadableReason;
  constructor(reason: UnreadableReason, options?: ErrorOptions) {
    super(`save could not be read (${reason})`, options);
    this.name = "UnreadableSaveError";
    this.reason = reason;
  }
}

export type SaveReadResult = { ok: true; save: SaveData } | { ok: false; reason: "newer" | "corrupt" };

/**
 * parseSave with the failure's cause attached, for readers that must tell a
 * save from the future apart from damaged bytes.
 */
export function readSaveValue(value: unknown): SaveReadResult {
  const version = value && typeof value === "object" ? (value as { version?: unknown }).version : undefined;
  if (typeof version === "number" && version > SAVE_VERSION) return { ok: false, reason: "newer" };
  const save = parseSave(value);
  return save ? { ok: true, save } : { ok: false, reason: "corrupt" };
}

/**
 * Validates a decoded save of any historical version and migrates it to the
 * current SaveData. Total: unknown shapes, future versions, and migration
 * throws all yield null. Shared by the JSON string path (readSave) and
 * callers that hold the decoded object itself (the IndexedDB save store) and
 * the cloud download (lib/game/cloudSaves.ts). A reader that found stored bytes
 * must not treat that null as "no save" — go through readSaveValue.
 *
 * "Total" is load-bearing and was previously only aspirational: the top-level
 * arrays were type-checked but their ENTRIES were not, so a current-version
 * save like `{ version: 18, seed: 1, changes: [1], players: [null] }` passed
 * and then threw inside GameEngine. Structural sanitizing happens here, at the
 * one seam every reader shares; per-field validation stays in the restorers.
 */
export function parseSave(value: unknown): SaveData | null {
  try {
    const parsed = value as
      | SaveData
      | SaveDataV17
      | SaveDataV16
      | SaveDataV15
      | SaveDataV14
      | SaveDataV13
      | SaveDataV12
      | SaveDataV11
      | SaveDataV10
      | SaveDataV9
      | SaveDataV8
      | SaveDataV7
      | SaveDataV6
      | SaveDataV5
      | SaveDataV4
      | SaveDataV3
      | SaveDataV2
      | SaveDataV1;
    if (!parsed || !Number.isFinite(parsed.seed) || !Array.isArray(parsed.changes)) return null;
    let migrated:
      | SaveDataV2
      | SaveDataV3
      | SaveDataV4
      | SaveDataV5
      | SaveDataV6
      | SaveDataV7
      | SaveDataV8
      | SaveDataV9
      | SaveDataV10
      | SaveDataV11
      | SaveDataV12
      | SaveDataV13
      | SaveDataV14
      | SaveDataV15
      | SaveDataV16
      | SaveDataV17
      | SaveData = parsed.version === 1 ? migrateSaveV1toV2(parsed) : parsed;
    if (migrated.version === 2) migrated = migrateSaveV2toV3(migrated);
    if (migrated.version === 3) migrated = migrateSaveV3toV4(migrated);
    if (migrated.version === 4) migrated = migrateSaveV4toV5(migrated);
    if (migrated.version === 5) migrated = migrateSaveV5toV6(migrated);
    if (migrated.version === 6) migrated = migrateSaveV6toV7(migrated);
    if (migrated.version === 7) migrated = migrateSaveV7toV8(migrated);
    if (migrated.version === 8) migrated = migrateSaveV8toV9(migrated);
    if (migrated.version === 9) migrated = migrateSaveV9toV10(migrated);
    if (migrated.version === 10) migrated = migrateSaveV10toV11(migrated);
    if (migrated.version === 11) migrated = migrateSaveV11toV12(migrated);
    if (migrated.version === 12) migrated = migrateSaveV12toV13(migrated);
    if (migrated.version === 13) migrated = migrateSaveV13toV14(migrated);
    if (migrated.version === 14) migrated = migrateSaveV14toV15(migrated);
    if (migrated.version === 15) migrated = migrateSaveV15toV16(migrated);
    if (migrated.version === 16) migrated = migrateSaveV16toV17(migrated);
    if (migrated.version === 17) migrated = migrateSaveV17toV18(migrated);
    if (migrated.version !== SAVE_VERSION) return null;
    const players = sanitizePlayers(migrated.players);
    if (!players) return null;
    return {
      ...migrated,
      players,
      changes: sanitizeChanges(migrated.changes),
      dimensions: sanitizeDimensions(migrated.dimensions),
      origin: sanitizeOrigin(migrated.origin)
    };
  } catch {
    return null;
  }
}

/** All of it or nothing: half a stamp would order saves wrongly. */
function sanitizeOrigin(value: unknown): SaveOrigin | undefined {
  const origin = value as Partial<SaveOrigin> | null | undefined;
  if (typeof origin?.copy !== "string" || !Number.isSafeInteger(origin.branch) || !Number.isSafeInteger(origin.number)) return undefined;
  return { copy: origin.copy, branch: origin.branch!, number: origin.number! };
}

// Storage is injectable so save logic can be tested without a browser.
/** A stored save by key: null only when the key is absent. Unparseable JSON reads as corrupt. */
export function readStoredSave(saveKey: string, storage: Storage = localStorage): SaveReadResult | null {
  const raw = storage.getItem(saveKey);
  if (!raw) return null;
  try {
    return readSaveValue(JSON.parse(raw));
  } catch {
    return { ok: false, reason: "corrupt" };
  }
}

/** The lenient read: absent, unreadable, and blocked storage are all null. Only for callers that never write back over the key. */
export function readSave(saveKey: string, storage: Storage = localStorage): SaveData | null {
  try {
    const result = readStoredSave(saveKey, storage);
    return result?.ok ? result.save : null;
  } catch {
    return null;
  }
}

const VALID_VEHICLE_KINDS: Record<VehicleKind, true> = { raft: true, ship: true, minecart: true };

export function serializeVehicles(vehicles: Array<{ kind: VehicleKind; position: { x: number; y: number; z: number }; yaw: number }>): SavedVehicle[] {
  const out: SavedVehicle[] = [];
  for (const vehicle of vehicles) {
    out.push({ kind: vehicle.kind, x: vehicle.position.x, y: vehicle.position.y, z: vehicle.position.z, yaw: vehicle.yaw });
  }
  return out;
}

export function restoreVehicles(section: DimensionSection): SavedVehicle[] {
  if (!Array.isArray(section.vehicles)) return [];
  const out: SavedVehicle[] = [];
  for (const entry of section.vehicles) {
    if (!entry || typeof entry.kind !== "string" || !Object.hasOwn(VALID_VEHICLE_KINDS, entry.kind)) continue;
    if (!Number.isFinite(entry.x) || !Number.isFinite(entry.y) || !Number.isFinite(entry.z) || !Number.isFinite(entry.yaw)) continue;
    out.push({ kind: entry.kind, x: entry.x, y: entry.y, z: entry.z, yaw: entry.yaw });
  }
  return out;
}

export function writeSave(saveKey: string, data: SaveData, storage: Storage = localStorage): void {
  storage.setItem(saveKey, JSON.stringify(data));
}

export function inventorySlotsSnapshot(inventory: InventorySlot[]): SavedSlot[] {
  return inventory.map((slot) => ({
    id: slot.id,
    count: slot.count,
    durability: slot.durability,
    enchantments: slot.enchantments,
    customName: slot.customName
  }));
}

/** Snapshots the worn armor pieces for persistence (sparse — empty slots are omitted). */
export function serializeEquippedArmor(equipped: EquippedArmor): SavedEquippedArmor {
  const out: SavedEquippedArmor = {};
  for (const armorSlot of ARMOR_SLOTS) {
    const piece = equipped[armorSlot];
    if (!piece?.id || piece.count <= 0) continue;
    out[armorSlot] = { id: piece.id, count: piece.count, durability: piece.durability, enchantments: piece.enchantments, customName: piece.customName };
  }
  return out;
}

// Every known enchantment id, keyed so a new enchantment can't be forgotten here.
const VALID_ENCHANT_IDS: Record<EnchantmentId, true> = {
  sharpness: true,
  protection: true,
  efficiency: true,
  unbreaking: true,
  mending: true,
  power: true,
  punch: true,
  knockback: true,
  looting: true,
  fortune: true,
  feather_falling: true
};

/** Validates persisted enchantments: known ids and integer levels clamped to 1..(that enchant's max); undefined when none survive. */
function restoreEnchantments(saved: SavedSlot["enchantments"]): Enchantment[] | undefined {
  if (!Array.isArray(saved)) return undefined;
  const out: Enchantment[] = [];
  for (const entry of saved) {
    if (!entry || typeof entry.id !== "string" || !Object.hasOwn(VALID_ENCHANT_IDS, entry.id)) continue;
    if (!Number.isFinite(entry.level) || Math.floor(entry.level) < 1) continue;
    // Clamp to the enchantment's own cap so e.g. a tampered mending:3 loads as 1.
    out.push({ id: entry.id, level: Math.min(ENCHANTMENT_DEFS[entry.id].maxLevel, Math.floor(entry.level)) });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Rebuilds one slot from its saved snapshot: drops unknown ids, clamps the
 * count, and clamps/defaults durability for gear (a non-positive saved
 * durability means the piece broke and is dropped). Returns an empty slot for
 * anything invalid. Shared by inventory and container restore.
 */
function restoreSlot(saved: SavedSlot | undefined): InventorySlot {
  if (!saved?.id || saved.count <= 0 || !ITEM_DEF_BY_ID[saved.id]) return createEmptySlot();
  const slot = createSlot(saved.id, Math.min(maxStackSizeForItem(saved.id), Math.max(0, Math.floor(saved.count))));
  if ((slot.kind === "tool" || slot.kind === "weapon" || slot.kind === "armor") && slot.maxDurability) {
    if (typeof saved.durability === "number") {
      const loaded = Math.floor(saved.durability);
      if (loaded <= 0) return createEmptySlot();
      slot.durability = Math.max(1, Math.min(slot.maxDurability, loaded));
    } else {
      slot.durability = slot.maxDurability;
    }
    // Enchantments live only on durable gear; validated against the known set.
    const enchantments = restoreEnchantments(saved.enchantments);
    if (enchantments) slot.enchantments = enchantments;
    // A custom name (anvil rename) also lives only on durable gear; trim and cap it.
    if (typeof saved.customName === "string") {
      const name = saved.customName.trim().slice(0, CUSTOM_NAME_MAX_LEN);
      if (name) slot.customName = name;
    }
  }
  return slot;
}

/** Snapshots non-empty chest containers for persistence (empty chests carry no data). */
export function serializeContainers(containers: Map<number, InventorySlot[]>): SavedContainer[] {
  const out: SavedContainer[] = [];
  for (const [index, slots] of containers) {
    if (!slots.some((slot) => slot.id && slot.count > 0)) continue;
    out.push({ index, slots: inventorySlotsSnapshot(slots) });
  }
  return out;
}

/** Snapshots the set of opened/broken dungeon chest voxel indices for persistence. */
export function serializeLootedChests(looted: Set<number>): number[] {
  return [...looted];
}

/** Reads the opened/broken dungeon chest indices from a save's world half (finite numbers only). A full SaveData is a valid section (the overworld's half IS the top level). */
export function readLootedChests(section: DimensionSection): number[] {
  if (!Array.isArray(section.lootedChests)) return [];
  return section.lootedChests.filter((value) => Number.isFinite(value));
}

// Every known status-effect id, as a Record keyed by EffectId so adding an
// effect without listing it here is a compile error (keeps the reader total).
const VALID_EFFECT_IDS: Record<EffectId, true> = {
  speed: true,
  strength: true,
  regeneration: true,
  fire_resistance: true,
  water_breathing: true,
  haste: true,
  resistance: true,
  jump_boost: true,
  poison: true
};

/** Snapshots the active status effects (id + remaining seconds) for persistence. */
export function serializeEffects(effects: Map<EffectId, number>): SavedEffect[] {
  const out: SavedEffect[] = [];
  for (const [id, remaining] of effects) {
    if (remaining > 0) out.push({ id, remaining });
  }
  return out;
}

/** Reads active effects from a save, dropping unknown ids and non-positive/garbage durations. */
export function restoreEffects(save: SavedPlayer): SavedEffect[] {
  if (!Array.isArray(save.effects)) return [];
  const out: SavedEffect[] = [];
  for (const entry of save.effects) {
    if (!entry || typeof entry.id !== "string" || !Object.hasOwn(VALID_EFFECT_IDS, entry.id)) continue;
    if (!Number.isFinite(entry.remaining) || entry.remaining <= 0) continue;
    out.push({ id: entry.id, remaining: entry.remaining });
  }
  return out;
}

/**
 * Snapshots the gameplay statistics for persistence. Zero/absent counters carry
 * no data (an unset stat reads as 0 anyway), so only positive values are written.
 * Unlike effect ids, stat ids are an open set (per-recipe/per-block counters), so
 * there's no allow-list — only a finite, positive-value check.
 */
export function serializeStats(stats: Map<string, number>): SavedStat[] {
  const out: SavedStat[] = [];
  for (const [id, value] of stats) {
    if (Number.isFinite(value) && value > 0) out.push({ id, value });
  }
  return out;
}

/** Reads gameplay statistics from a save, dropping non-string ids and negative / garbage values. */
export function restoreStats(save: SavedPlayer): SavedStat[] {
  if (!Array.isArray(save.stats)) return [];
  const out: SavedStat[] = [];
  for (const entry of save.stats) {
    if (!entry || typeof entry.id !== "string") continue;
    if (!Number.isFinite(entry.value) || entry.value < 0) continue;
    out.push({ id: entry.id, value: entry.value });
  }
  return out;
}

/** Reads the unlocked advancement ids from a save (non-empty strings only, de-duplicated). */
export function restoreAdvancements(save: SavedPlayer): string[] {
  if (!Array.isArray(save.advancements)) return [];
  const seen = new Set<string>();
  for (const id of save.advancements) {
    if (typeof id === "string" && id) seen.add(id);
  }
  return [...seen];
}

// Every known faction, keyed so a new MobFaction is a compile error here.
const VALID_MOB_FACTIONS: Record<MobFaction, true> = { wild: true, hostile: true, ally: true, villager: true, raider: true };

/**
 * Whether a mob survives a save/reload: tamed pets (owner set) and village
 * residents (faction "villager"). The fungible wild/hostile population is
 * re-seeded each boot by spawnInitialMobs, so persisting it would just duplicate
 * it. Villagers no longer scatter loosely — they live in villages — so persisting
 * them is safe and keeps a settlement's population stable across reloads.
 */
export function isPersistentMob(mob: MobState): boolean {
  return mob.owner != null || mob.faction === "villager";
}

/** Snapshots the persistent mobs (tamed pets) for the save — body-center position + the state a template can't rebuild. */
export function serializeMobs(mobs: MobState[]): SavedMob[] {
  const out: SavedMob[] = [];
  for (const mob of mobs) {
    if (!isPersistentMob(mob)) continue;
    const saved: SavedMob = { kind: mob.kind, x: mob.position.x, y: mob.position.y, z: mob.position.z, hp: mob.hp, faction: mob.faction };
    if (mob.owner != null) saved.owner = mob.owner;
    if (mob.sitting) saved.sitting = true;
    if (mob.ageTimer > 0) saved.ageTimer = mob.ageTimer;
    if (mob.profession != null) saved.profession = mob.profession;
    out.push(saved);
  }
  return out;
}

/**
 * Reads persisted mobs from a save into validated SavedMob entries — dropping
 * unknown kinds, non-finite coords, non-positive/garbage hp, and unknown factions.
 * The engine rebuilds the live MobState from these (re-grounding y onto current
 * terrain, assigning fresh ids), so this stays pure data — no THREE / no rng.
 */
export function restoreMobs(section: DimensionSection): SavedMob[] {
  if (!Array.isArray(section.mobs)) return [];
  const out: SavedMob[] = [];
  for (const entry of section.mobs) {
    if (!entry || typeof entry.kind !== "string" || !MOB_TEMPLATES[entry.kind]) continue;
    if (!Number.isFinite(entry.x) || !Number.isFinite(entry.y) || !Number.isFinite(entry.z)) continue;
    if (!Number.isFinite(entry.hp) || entry.hp <= 0) continue;
    if (typeof entry.faction !== "string" || !Object.hasOwn(VALID_MOB_FACTIONS, entry.faction)) continue;
    // Only the two persistent shapes are accepted (mirrors isPersistentMob), so a
    // stale/edited save can't resurrect e.g. a "pet zombie": an owned ally pet, or
    // an owner-less villager resident. Anything else is dropped.
    const isPet = typeof entry.owner === "string" && entry.owner.length > 0 && entry.faction === "ally";
    const isResident = entry.owner == null && entry.faction === "villager";
    if (!isPet && !isResident) continue;
    const saved: SavedMob = { kind: entry.kind, x: entry.x, y: entry.y, z: entry.z, hp: entry.hp, faction: entry.faction };
    if (typeof entry.owner === "string" && entry.owner.length > 0) saved.owner = entry.owner;
    if (entry.sitting === true) saved.sitting = true;
    if (Number.isFinite(entry.ageTimer) && (entry.ageTimer ?? 0) > 0) saved.ageTimer = entry.ageTimer;
    if (isProfession(entry.profession)) saved.profession = entry.profession;
    out.push(saved);
  }
  return out;
}

/**
 * Reads chest containers from a save into validated, CHEST_SLOTS-length slot
 * arrays keyed by voxel index. Per-slot validation only — the engine still
 * confirms each index actually holds a Chest block before using it.
 */
export function readContainers(section: Pick<DimensionSection, "blockEntities">): Array<{ index: number; slots: InventorySlot[] }> {
  if (!Array.isArray(section.blockEntities)) return [];
  const out: Array<{ index: number; slots: InventorySlot[] }> = [];
  for (const entry of section.blockEntities) {
    if (!entry || !Number.isFinite(entry.index) || !Array.isArray(entry.slots)) continue;
    const slots = Array.from({ length: CHEST_SLOTS }, (_, i) => restoreSlot(entry.slots[i]));
    out.push({ index: entry.index, slots });
  }
  return out;
}

/**
 * Rebuilds inventory slots from a save, dropping unknown items, clamping
 * counts and durability, and skipping broken gear. Supports both the current
 * inventorySlots shape and the legacy inventoryCounts shape. Returns null when
 * the save carries no inventory.
 */
export function restoreInventorySlots(save: SavedPlayer & { inventoryCounts?: Record<string, number> }): InventorySlot[] | null {
  if (Array.isArray(save.inventorySlots)) {
    const slots = Array.from({ length: INVENTORY_SLOTS }, () => createEmptySlot());
    for (let i = 0; i < Math.min(INVENTORY_SLOTS, save.inventorySlots.length); i += 1) {
      slots[i] = restoreSlot(save.inventorySlots[i]);
    }
    return slots;
  }

  if (save.inventoryCounts) {
    const slots = Array.from({ length: INVENTORY_SLOTS }, () => createEmptySlot());
    let cursor = 0;
    for (const [id, raw] of Object.entries(save.inventoryCounts)) {
      if (!ITEM_DEF_BY_ID[id]) continue;
      let remaining = Math.max(0, Math.floor(raw));
      while (remaining > 0 && cursor < slots.length) {
        const add = Math.min(maxStackSizeForItem(id), remaining);
        slots[cursor] = createSlot(id, add);
        cursor += 1;
        remaining -= add;
      }
    }
    return slots;
  }

  return null;
}

/** Restores worn armor, rebuilding each piece through restoreSlot and dropping anything that isn't valid armor for its slot. */
export function restoreEquippedArmor(save: SavedPlayer): EquippedArmor | null {
  if (!save.equippedArmor) return null;
  const next = createEmptyArmorEquipment();
  for (const armorSlot of ARMOR_SLOTS) {
    const saved = save.equippedArmor[armorSlot];
    if (!saved) continue;
    const slot = restoreSlot(saved);
    if (slot.kind !== "armor" || slot.armorSlot !== armorSlot || slot.count <= 0) continue;
    next[armorSlot] = slot;
  }
  return next;
}

export function restoreSelectedSlot(save: SavedPlayer): number | null {
  if (typeof save.selectedSlot !== "number") return null;
  return normalizeSelectedSlot(save.selectedSlot);
}

/** Restores the day clock from a save (finite, non-negative); null if absent/invalid. */
export function restoreDayClock(save: SaveData): number | null {
  if (typeof save.dayClock !== "number" || !Number.isFinite(save.dayClock) || save.dayClock < 0) return null;
  return save.dayClock;
}

/** Restores hearts clamped to 1..MAX_HEARTS; null if absent/invalid. */
export function restoreHearts(save: SavedPlayer): number | null {
  if (typeof save.hearts !== "number" || !Number.isFinite(save.hearts)) return null;
  return Math.max(1, Math.min(MAX_HEARTS, Math.floor(save.hearts)));
}

/** Restores hunger clamped to 0..MAX_HUNGER; null if absent/invalid. */
export function restoreHungerLevel(save: SavedPlayer): number | null {
  if (typeof save.hunger !== "number" || !Number.isFinite(save.hunger)) return null;
  return Math.max(0, Math.min(MAX_HUNGER, Math.floor(save.hunger)));
}

/** Restores banked XP (finite, ≥ 0); 0 when absent or invalid. */
export function restoreXp(save: SavedPlayer): number {
  if (typeof save.xp !== "number" || !Number.isFinite(save.xp) || save.xp < 0) return 0;
  return Math.floor(save.xp);
}

/** Restores the saved game mode; "survival" when absent or invalid (pre-v8 saves). */
export function restoreGameMode(save: SavedPlayer): GameMode {
  return isGameMode(save.gameMode) ? save.gameMode : "survival";
}

/** Restores the saved difficulty; "normal" when absent or invalid (pre-v9 saves). */
export function restoreDifficulty(save: SaveData): Difficulty {
  return isDifficulty(save.difficulty) ? save.difficulty : "normal";
}

/** Restores the Hardcore flag; false when absent or non-boolean (pre-v10 saves). */
export function restoreHardcore(save: SaveData): boolean {
  return save.hardcore === true;
}

/** Restores the permadeath game-over flag — only ever true on a hardcore save, so a stray flag on a non-hardcore (corrupt) save can't lock it into spectator. */
export function restoreGameOver(save: Pick<SaveData, "hardcore">, saved: SavedPlayer): boolean {
  return save.hardcore === true && saved.gameOver === true;
}

/** Restores the bed respawn point; null if absent or explicitly cleared. A saved dimension rides along only when valid (absent = pre-nether save = overworld). */
export function restoreSpawnPoint(save: SavedPlayer): { x: number; y: number; z: number; dimension?: DimensionId } | null {
  const sp = save.spawnPoint;
  if (!sp || !Number.isFinite(sp.x) || !Number.isFinite(sp.y) || !Number.isFinite(sp.z)) return null;
  const dimension = sp.dimension === "nether" || sp.dimension === "overworld" ? sp.dimension : undefined;
  return { x: Math.floor(sp.x), y: Math.floor(sp.y), z: Math.floor(sp.z), ...(dimension ? { dimension } : {}) };
}

/**
 * Restores the player's position; null when absent or non-finite. A corrupt save
 * with NaN/Infinity coords would otherwise load a broken world — and slip past the
 * `position.y < 2` unstuck net, since any comparison with NaN is false. Coords stay
 * floats (the player isn't grid-aligned), unlike the floored spawn point.
 */
export function restorePlayerPosition(save: SavedPlayer): { x: number; y: number; z: number } | null {
  const p = save.position;
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
  return { x: p.x, y: p.y, z: p.z };
}
