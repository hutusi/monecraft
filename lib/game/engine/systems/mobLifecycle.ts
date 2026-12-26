import { BABY_SCALE, PET_FIGHT_RANGE, PET_TAMED_HP } from "@/lib/game/config";
import { adjustSlotCount } from "@/lib/game/inventory";
import { rollMobDrops } from "@/lib/game/mobLoot";
import { MOB_TEMPLATES, mobHalfHeight } from "@/lib/game/mobs";
import { xpForMob } from "@/lib/game/mobXp";
import type { SurfaceYAtFn } from "@/lib/game/spawn";
import type { SavedMob } from "@/lib/game/types";
import type { EmitGameEvent, GameState, PlayerState } from "../state";
import { pushMob } from "./spawnDirector";
import { awardXp } from "./xp";

// How mobs come back from a save and how they leave the world. When new ones
// appear is spawnDirector's business.

/**
 * Rebuilds the live MobState for each validated SavedMob: re-grounds onto the
 * current surface (the world may have changed since the save), assigns a fresh
 * id via pushMob, then restores the persisted hp/faction/owner/sit/baby state.
 * hp is clamped to the kind's template max — owned pets get a generous ceiling,
 * since a tamed pet's hp can exceed the wild template (refined when companions land).
 */
export function restorePersistedMobs(state: GameState, saved: SavedMob[], rng: () => number, surfaceYAt: SurfaceYAtFn): void {
  for (const m of saved) {
    const ground = surfaceYAt(m.x, m.z);
    const hostile = m.faction === "hostile" || m.faction === "raider";
    pushMob(state, m.kind, hostile, m.x, ground, m.z, rng);
    const mob = state.mobs[state.mobs.length - 1];
    mob.faction = m.faction;
    // A tamed pet's hp/detectRange exceed its wild template — restore the pet
    // ceiling and fight range so it stays a healthy, fighting ally.
    if (m.owner != null) {
      mob.owner = m.owner;
      mob.hp = Math.min(m.hp, PET_TAMED_HP);
      mob.detectRange = PET_FIGHT_RANGE;
    } else {
      mob.hp = Math.min(m.hp, MOB_TEMPLATES[m.kind].hp);
    }
    if (m.sitting) mob.sitting = true;
    if (m.profession) mob.profession = m.profession;
    if (m.ageTimer && m.ageTimer > 0) {
      mob.ageTimer = m.ageTimer;
      mob.halfHeight = mobHalfHeight(m.kind) * BABY_SCALE;
      mob.position.y = ground + mob.halfHeight; // re-center on the shrunk height so a baby doesn't float
    }
  }
}

export type MobKill = {
  /** Looting on the melee weapon that landed the kill; indirect kills (arrows, spears, explosions) pass 0. */
  lootingLevel?: number;
  /** Whether loot and XP go to a player. A pet's kill feeds its owner; a slain villager or pet yields nothing. */
  credit?: boolean;
  /** The killer, when the caller knows it. */
  creditTo?: PlayerState;
};

/** Takes a mob out of the world and settles what its death is worth, and to whom. */
export function defeatMob(state: GameState, index: number, kill: MobKill, rng: () => number, emit: EmitGameEvent): void {
  const { lootingLevel = 0, credit = true, creditTo } = kill;
  const mob = state.mobs[index];
  state.mobs.splice(index, 1);
  // The killer: an explicit creditTo, else the player who last damaged this mob
  // (melee/arrow/spear/pet-bite, tracked on the mob so even a sweep death — burn,
  // explosion — credits them), else the primary. Loot, XP, and the kill's
  // progression all follow them. A playerless room with no killer credits nobody.
  const killer = creditTo ?? (mob.lastHitByPlayer !== undefined ? state.players.get(mob.lastHitByPlayer) : undefined);
  const receiver = killer ?? state.players.get(state.primaryPlayerId) ?? null;
  // Babies drop nothing: only grown animals yield loot.
  const drops = credit && receiver && mob.ageTimer <= 0 ? rollMobDrops(mob.kind, rng, lootingLevel) : [];
  if (receiver) {
    for (const drop of drops) {
      receiver.inventory = adjustSlotCount(receiver.inventory, drop.itemId, drop.count) ?? receiver.inventory;
    }
    // XP on kill, baby-gated like drops; the boss pays a jackpot.
    if (credit && mob.ageTimer <= 0) awardXp(receiver, xpForMob(mob.kind), emit);
  }
  // Attribute the death (and its "Monster Hunter"/"Dragon Slayer" progression)
  // to the killer so each co-op player earns their own kills.
  emit({ type: "mobDied", kind: mob.kind, x: mob.position.x, y: mob.position.y, z: mob.position.z }, receiver?.id);
  // Drops land straight in inventory (no ground item), so announce them.
  if (drops.length > 0) emit({ type: "pickedUp", items: drops }, receiver?.id);
  // Defeating the boss is the win condition — fire the one-shot victory.
  if (mob.kind === "boss") {
    state.victory = true;
    emit({ type: "bossDefeated", x: mob.position.x, y: mob.position.y, z: mob.position.z }, receiver?.id);
  }
}

/**
 * Silently removes every hostile mob (the Peaceful switch). A plain splice — not
 * defeatMob — so there is no loot, no XP, and no false boss victory; the
 * renderer drops the orphaned models when it reconciles state.mobs by id.
 * Descends so the splices don't shift the indices still to be visited.
 */
export function despawnHostiles(state: GameState): void {
  const mobs = state.mobs;
  for (let i = mobs.length - 1; i >= 0; i -= 1) {
    if (mobs[i].hostile) mobs.splice(i, 1);
  }
}
