import { BOSS_SUMMON_RADIUS } from "@/lib/game/config";
import { adjustSlotCount } from "@/lib/game/inventory";
import { randomLandPointNear, type SurfaceYAtFn } from "@/lib/game/spawn";
import type { EmitGameEvent, GameState, PlayerState } from "../state";
import { spawnBoss } from "./spawnDirector";

/**
 * Summons the boss from a held Cursed Totem at a seeded land point near the
 * player, consuming the totem. Refuses (keeping the totem) when a boss already
 * walks. Returns true when the click was consumed.
 */
export function trySummonBoss(state: GameState, player: PlayerState, emit: EmitGameEvent, rng: () => number, surfaceYAt: SurfaceYAtFn): boolean {
  const slot = player.inventory[player.selectedSlot];
  if (slot?.id !== "boss_summoner" || slot.count <= 0) return false;
  if (state.mobs.some((mob) => mob.kind === "boss")) {
    emit({ type: "summonFailed" });
    return true;
  }
  const point = randomLandPointNear(state.world, surfaceYAt, player.position.x, player.position.z, BOSS_SUMMON_RADIUS, rng);
  spawnBoss(state, point.x, point.y, point.z, rng);
  player.inventory = adjustSlotCount(player.inventory, "boss_summoner", -1, player.selectedSlot) ?? player.inventory;
  emit({ type: "bossSummoned", x: point.x, y: point.y, z: point.z });
  return true;
}
