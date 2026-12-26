import { MAX_HEARTS, MAX_HUNGER, MAX_OXYGEN, PLAYER_HALF_WIDTH, PLAYER_HEIGHT } from "@/lib/game/config";
import { hostilesSpawn, isDifficulty, type Difficulty } from "@/lib/game/difficulties";
import { isGameMode, isNoclip, type GameMode } from "@/lib/game/gameModes";
import { findWorldSpawn, type SurfaceYAtFn } from "@/lib/game/spawn";
import { collidesAt } from "@/lib/world";
import { closePanels } from "../players";
import type { GameState, PlayerState } from "../state";
import { resetMining } from "./mining";
import { despawnHostiles } from "./mobLifecycle";

/**
 * Switches the live game mode (from the pause menu), resetting transient state
 * so nothing leaks across: queued hazard damage is cleared, the bars refill
 * (hidden anyway in no-damage modes), flight matches the mode (Spectator
 * always airborne), open panels close, and leaving noclip lifts the player out
 * of any wall they were sitting in.
 */
export function switchGameMode(state: GameState, player: PlayerState, next: GameMode, surfaceYAt: SurfaceYAtFn): void {
  if (state.hardcore) return; // locked to Survival (Spectator after game-over); the death transition sets the mode directly
  if (!isGameMode(next) || next === player.gameMode || player.isDead) return;
  player.gameMode = next;

  const t = player.timers;
  t.lavaBurnTimer = 0;
  t.lavaDamageTimer = 0;
  t.voidTimer = 0;
  t.waterExposureTimer = 0;
  t.waterDamageTimer = 0;
  t.drownTimer = 0;
  player.hearts = MAX_HEARTS;
  player.hunger = MAX_HUNGER;
  player.oxygen = MAX_OXYGEN;

  player.isFlying = next === "spectator";
  resetMining(player);
  closePanels(player);

  if (!isNoclip(next) && (collidesAt(state.world, player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT) || player.position.y < 2)) {
    relocateToSafety(state, player, surfaceYAt);
  }
}

/**
 * Switches the live difficulty (from the pause menu). The spawn directors and
 * mob AI read state.difficulty every tick, so raising/lowering just changes the
 * numbers they use next tick — the one thing needing action here is dropping to
 * Peaceful, which must clear the hostiles already on the field (the directors
 * only govern *new* spawns). Resetting the starvation accumulator stops a stale
 * timer from biting right after a Peaceful→Hard flip. Unlike switchGameMode this
 * has no respawn-coupled state to guard, so it is allowed even while dead — a
 * player should be able to flip to Peaceful to stop a hostile pile-on.
 */
export function switchDifficulty(state: GameState, next: Difficulty): void {
  if (state.hardcore) return; // locked to Hard for the world's life
  if (!isDifficulty(next) || next === state.difficulty) return;
  state.difficulty = next;
  for (const p of state.players.values()) p.timers.starvationTimer = 0;
  if (!hostilesSpawn(next)) despawnHostiles(state);
}

/** Puts a player on safe ground near where they are: the way out of a wall, the void, or a bad save. */
export function relocateToSafety(state: GameState, player: PlayerState, surfaceYAt: SurfaceYAtFn): void {
  const safe = findWorldSpawn(state.world, state.dimension, surfaceYAt, player.position.x, player.position.z);
  player.position.set(safe.x, safe.y, safe.z);
  player.velocity.set(0, 0, 0);
  player.onGround = false;
}
