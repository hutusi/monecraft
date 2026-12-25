import * as THREE from "three";
import { collidesAt, hasSupportUnderPlayer } from "@/lib/world";
import { canFly, isNoclip } from "@/lib/game/gameModes";
import {
  EYE_HEIGHT,
  CROUCH_SPEED,
  FLY_SPEED,
  GRAVITY,
  JUMP_VELOCITY,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  SPRINT_MIN_HUNGER,
  SPRINT_SPEED,
  STEP_UP_HEIGHT,
  WALK_SPEED,
  WORLD_BORDER_PADDING
} from "@/lib/game/config";
import type { FrameInput, GameState, PlayerState } from "../state";
import { featherFallingReduction } from "@/lib/game/enchantments";
import { speedScaleFromHunger } from "./playerStats";
import { jumpBoostBonus, speedMultiplier } from "./statusEffects";

export type MoveTickResult = {
  didSprint: boolean;
  didWalk: boolean;
  didJump: boolean;
  /** Touched down this tick after being airborne. */
  didLand: boolean;
  /** Downward speed at touchdown (positive); 0 when didLand is false. */
  landImpact: number;
  horizontalDistance: number;
};

// Module-scope scratch vectors — the tick runs every frame and must not allocate.
const scratchForward = new THREE.Vector3();
const scratchRight = new THREE.Vector3();
const scratchMoveDir = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** Horizontal forward direction for a yaw angle (camera order YXZ, looking down -Z). */
export function forwardFromYaw(yaw: number, out: THREE.Vector3): THREE.Vector3 {
  return out.set(-Math.sin(yaw), 0, -Math.cos(yaw)).normalize();
}

/** The point a player sees and aims from. Pairs with lookDirection to make an aim ray. */
export function playerEye(player: PlayerState, out: THREE.Vector3): THREE.Vector3 {
  const { x, y, z } = player.position;
  return out.set(x, y + EYE_HEIGHT, z);
}

/** Full look direction for yaw+pitch — what the camera's getWorldDirection returns. */
export function lookDirection(yaw: number, pitch: number, out: THREE.Vector3): THREE.Vector3 {
  const cp = Math.cos(pitch);
  return out.set(-cp * Math.sin(yaw), Math.sin(pitch), -cp * Math.cos(yaw));
}

/**
 * Damage for touching down at `fallSpeed` (downward, so positive), before armor;
 * 0 for a landing soft enough to walk off. Any fall that hurts costs at least
 * half a heart; Feather Falling on worn boots softens it. Shared by the local
 * physics and the server, which reads the speed off a client's pose stream.
 */
export function landingDamage(player: PlayerState, fallSpeed: number): number {
  if (fallSpeed <= 14) return 0;
  const raw = Math.min(19, Math.floor((fallSpeed - 13) * 0.5));
  return Math.max(1, Math.round(raw * (1 - featherFallingReduction(player.equippedArmor.boots))));
}

export function tickPlayerMotion(state: GameState, player: PlayerState, input: FrameInput, dt: number, applyDamage: (amount: number) => void): MoveTickResult {
  const { world } = state;
  const { timers } = player;
  const move = input.move;
  // Spectator phases through terrain (noclip); Creative/Spectator fly with direct
  // vertical control instead of gravity.
  const noclip = isNoclip(player.gameMode);
  const flying = noclip || (player.isFlying && canFly(player.gameMode));
  // Captured before the axis steps clear it — the step-up gate below and the
  // landing checks at the bottom both need the pre-move grounded state.
  const wasGrounded = player.onGround;

  // Auto step-up: lift the (already horizontally advanced) body by up to
  // STEP_UP_HEIGHT and settle it back down onto the landing surface. Returns
  // false with the position untouched when even the lifted body collides —
  // the obstacle is taller than a step (a full block still needs the jump).
  const tryStepUp = (): boolean => {
    const baseY = player.position.y;
    player.position.y = baseY + STEP_UP_HEIGHT;
    if (collidesAt(world, player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)) {
      player.position.y = baseY;
      return false;
    }
    while (player.position.y - 0.05 > baseY) {
      player.position.y -= 0.05;
      if (collidesAt(world, player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)) {
        player.position.y += 0.05;
        break;
      }
    }
    return true;
  };

  const stepAxis = (axis: "x" | "y" | "z", amount: number) => {
    if (noclip) {
      player.position[axis] += amount; // pass straight through blocks
      return;
    }
    const stepSize = 0.05 * Math.sign(amount);
    let remaining = amount;
    while (Math.abs(remaining) > 1e-6) {
      const step = Math.abs(remaining) > Math.abs(stepSize) ? stepSize : remaining;
      player.position[axis] += step;
      if (collidesAt(world, player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)) {
        // Grounded horizontal motion climbs half-height rises (slabs, stairs)
        // without a jump; airborne and flying bodies never auto-step.
        if (axis !== "y" && !flying && wasGrounded && tryStepUp()) {
          remaining -= step;
          continue;
        }
        player.position[axis] -= step;
        if (axis === "y" && step < 0) player.onGround = true;
        if (axis === "y") player.velocity.y = 0;
        break;
      }
      remaining -= step;
    }
  };

  const forwardInput = (move.forward ? 1 : 0) - (move.back ? 1 : 0);
  const strafeInput = (move.right ? 1 : 0) - (move.left ? 1 : 0);
  const wantsJump = move.jump;
  const crouching = move.crouch;

  forwardFromYaw(player.yaw, scratchForward);
  scratchRight.crossVectors(scratchForward, UP).normalize();
  scratchMoveDir.set(0, 0, 0);
  scratchMoveDir.addScaledVector(scratchForward, forwardInput);
  scratchMoveDir.addScaledVector(scratchRight, strafeInput);
  if (scratchMoveDir.lengthSq() > 0) scratchMoveDir.normalize();

  const speedScale = speedScaleFromHunger(player.hunger);
  const canSprint = player.hunger > SPRINT_MIN_HUNGER;
  const sprinting = canSprint && forwardInput > 0 && move.sprint && !crouching;
  const baseSpeed = crouching ? CROUCH_SPEED : sprinting ? SPRINT_SPEED * speedScale : WALK_SPEED * speedScale;
  const speed = baseSpeed * speedMultiplier(player);

  player.velocity.x = scratchMoveDir.x * speed;
  player.velocity.z = scratchMoveDir.z * speed;

  let didJump = false;
  if (flying) {
    // Flight: direct vertical control, no gravity. Space ascends, crouch
    // descends, neither (or both) hovers. Collision still applies in Creative;
    // Spectator's noclip is handled in stepAxis.
    const ascend = (wantsJump ? 1 : 0) - (crouching ? 1 : 0);
    player.velocity.y = ascend * FLY_SPEED;
  } else {
    player.velocity.y -= GRAVITY * dt;
    if (wantsJump && player.onGround && !crouching) {
      player.velocity.y = JUMP_VELOCITY + jumpBoostBonus(player);
      player.onGround = false;
      didJump = true;
    }
  }

  const vyBeforeMove = player.velocity.y;
  const startX = player.position.x;
  const startZ = player.position.z;
  const prevX = player.position.x;
  const prevZ = player.position.z;

  player.onGround = false;
  stepAxis("x", player.velocity.x * dt);
  stepAxis("z", player.velocity.z * dt);
  stepAxis("y", player.velocity.y * dt);

  // Depenetration: if still colliding after movement, nudge up (skipped in noclip).
  if (!noclip && collidesAt(world, player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)) {
    for (let i = 0; i < 5; i += 1) {
      player.position.y += 0.2;
      if (!collidesAt(world, player.position, PLAYER_HALF_WIDTH, PLAYER_HEIGHT)) break;
    }
  }

  // While flying, crouch means "descend" — don't snap the player back from edges.
  if (!flying && crouching && (player.onGround || wasGrounded) && !hasSupportUnderPlayer(world, player.position, PLAYER_HALF_WIDTH + 0.12)) {
    player.position.x = prevX;
    player.position.z = prevZ;
    player.velocity.x = 0;
    player.velocity.z = 0;
  }

  player.position.x = Math.min(world.sizeX - WORLD_BORDER_PADDING, Math.max(WORLD_BORDER_PADDING, player.position.x));
  player.position.z = Math.min(world.sizeZ - WORLD_BORDER_PADDING, Math.max(WORLD_BORDER_PADDING, player.position.z));

  if (!wasGrounded && player.onGround) {
    const damage = landingDamage(player, -vyBeforeMove);
    if (damage > 0) applyDamage(damage);
  }

  const inVoid = player.position.y < -4;
  if (inVoid) {
    timers.voidTimer += dt;
    if (timers.voidTimer >= 0.4) {
      applyDamage(1);
      timers.voidTimer = 0;
    }
  } else {
    timers.voidTimer = 0;
  }

  const horizontalDistance = Math.hypot(player.position.x - startX, player.position.z - startZ);
  const moving = horizontalDistance > 1e-4;
  const didSprint = sprinting && moving;
  const didWalk = !didSprint && moving;
  const didLand = !wasGrounded && player.onGround && vyBeforeMove < 0;
  return { didSprint, didWalk, didJump, didLand, landImpact: didLand ? -vyBeforeMove : 0, horizontalDistance };
}
