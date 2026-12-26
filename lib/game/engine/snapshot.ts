import { BOSS_HP } from "@/lib/game/config";
import { bossTracking, trackTarget, type BossTracking } from "@/lib/game/bossTracking";
import { equippedDefense } from "@/lib/game/inventory";
import type { DebugInfo, GameApi, GameSnapshot, GameState } from "./state";
import { EFFECT_ORDER } from "./systems/statusEffects";
import { xpLevel, xpProgress } from "./systems/xp";

/**
 * Projects the game state onto what the HUD shows. The engine swaps the snapshot
 * only when a field changes by reference, so anything built here rather than
 * read off the state (the boss bar, the compass, the effect timers) must keep
 * its identity while its visible value does; otherwise React re-renders every
 * frame. That memory is why this is an object, one per engine, and not a
 * function.
 */
export class HudProjector {
  private lastBoss: GameSnapshot["boss"] = null;
  private lastTreasure: BossTracking | null = null;
  private lastEffectsKey = "";
  private lastEffects: GameSnapshot["activeEffects"] = [];

  project(state: GameState, api: GameApi): GameSnapshot {
    return {
      api,
      inventory: state.inventory,
      equippedArmor: state.equippedArmor,
      selectedSlot: state.selectedSlot,
      gameMode: state.gameMode,
      difficulty: state.difficulty,
      hardcore: state.hardcore,
      gameOver: state.gameOver,
      isFlying: state.isFlying,
      hearts: state.hearts,
      hunger: state.hunger,
      oxygen: state.oxygen,
      daylightPercent: state.daylightPercent,
      passiveCount: state.mobs.reduce((acc, mob) => acc + (mob.hostile ? 0 : 1), 0),
      hostileCount: state.mobs.reduce((acc, mob) => acc + (mob.hostile ? 1 : 0), 0),
      respawnSeconds: state.isDead ? Math.max(0, Math.ceil(state.respawnTimer)) : 0,
      inventoryOpen: state.inventoryOpen,
      advancementsOpen: state.advancementsOpen,
      advancementsUnlocked: state.advancements.size,
      paused: state.paused,
      debugOpen: state.debugOpen,
      debug: state.debugInfo,
      cameraMode: state.cameraMode,
      armorPoints: equippedDefense(state.equippedArmor),
      capsActive: state.capsActive,
      sleeping: state.sleepTimer > 0,
      craftingStation: state.craftingStation,
      activeVillagerProfession: state.activeVillagerProfession,
      container: state.openContainerIndex !== null ? (state.containers.get(state.openContainerIndex) ?? null) : null,
      boss: this.boss(state),
      treasure: this.treasure(state),
      victory: state.victory,
      activeEffects: this.effects(state),
      xpLevel: xpLevel(state.xp),
      xpProgress: xpProgress(state.xp)
    };
  }

  /** Boss HUD data as a ref-stable object, rebuilt only when a visible rounded value moves. */
  private boss(state: GameState): ({ hpPercent: number } & BossTracking) | null {
    const bossMob = state.mobs.find((mob) => mob.kind === "boss");
    if (!bossMob) {
      if (this.lastBoss !== null) this.lastBoss = null;
      return null;
    }
    const percent = Math.max(0, Math.min(1, Math.round((bossMob.hp / BOSS_HP) * 100) / 100));
    const tracking = bossTracking(state.player, bossMob);
    if (
      !this.lastBoss ||
      percent !== this.lastBoss.hpPercent ||
      tracking.bearingDegrees !== this.lastBoss.bearingDegrees ||
      tracking.distanceBlocks !== this.lastBoss.distanceBlocks
    ) {
      this.lastBoss = { hpPercent: percent, ...tracking };
    }
    return this.lastBoss;
  }

  /**
   * Treasure-compass HUD data as a ref-stable object, rebuilt only when a
   * rounded value moves. Non-null only while the selected hotbar item is a
   * treasure map and an unlooted buried chest remains; the target is always the
   * nearest unlooted site, so digging one up retargets the compass for free.
   */
  private treasure(state: GameState): BossTracking | null {
    if (state.inventory[state.selectedSlot]?.id !== "treasure_map") {
      if (this.lastTreasure !== null) this.lastTreasure = null;
      return null;
    }
    let best: { x: number; z: number } | null = null;
    let bestSq = Infinity;
    for (const site of state.treasureSites) {
      if (state.lootedWorldgenChests.has(site.index)) continue;
      const dx = site.x - state.player.position.x;
      const dz = site.z - state.player.position.z;
      const d = dx * dx + dz * dz;
      if (d < bestSq) {
        bestSq = d;
        best = site;
      }
    }
    if (!best) {
      if (this.lastTreasure !== null) this.lastTreasure = null;
      return null;
    }
    const tracking = trackTarget(state.player, best.x + 0.5, best.z + 0.5);
    if (!this.lastTreasure || tracking.bearingDegrees !== this.lastTreasure.bearingDegrees || tracking.distanceBlocks !== this.lastTreasure.distanceBlocks) {
      this.lastTreasure = tracking;
    }
    return this.lastTreasure;
  }

  /**
   * Active effects as a ref-stable array, rebuilt only when the visible content
   * (ids or rounded seconds) changes — `Math.ceil(remaining)` only moves on
   * integer-second boundaries, so the HUD countdown re-renders ~1 Hz, not 60 Hz.
   */
  private effects(state: GameState): GameSnapshot["activeEffects"] {
    const next: GameSnapshot["activeEffects"] = [];
    for (const id of EFFECT_ORDER) {
      const remaining = state.effects.get(id);
      if (remaining && remaining > 0) next.push({ id, seconds: Math.ceil(remaining) });
    }
    const key = next.map((entry) => `${entry.id}:${entry.seconds}`).join(",");
    if (key !== this.lastEffectsKey) {
      this.lastEffectsKey = key;
      this.lastEffects = next;
    }
    return this.lastEffects;
  }
}

/** Refreshes the F3 readout at ~4 Hz so React is not re-rendered every frame. */
export function tickDebugInfo(state: GameState, dt: number): void {
  if (!state.debugOpen) return;
  state.timers.debugHudTimer += dt;
  if (state.timers.debugHudTimer < 0.25) return;
  state.timers.debugHudTimer = 0;
  state.debugInfo = readDebugInfo(state);
}

export function readDebugInfo(state: GameState): DebugInfo {
  const { player, daylight } = state;
  return {
    x: Math.round(player.position.x * 10) / 10,
    y: Math.round(player.position.y * 10) / 10,
    z: Math.round(player.position.z * 10) / 10,
    daylight: Math.round(daylight * 100) / 100
  };
}
