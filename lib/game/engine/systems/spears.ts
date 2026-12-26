import * as THREE from "three";
import { voxelRaycast } from "@/lib/world";
import {
  SPEAR_HIT_RADIUS,
  SPEAR_STUCK_SECONDS,
  SPEAR_THROW_COOLDOWN_SECONDS,
  SPEAR_THROW_GRAVITY,
  SPEAR_THROW_LIFETIME_SECONDS,
  SPEAR_THROW_SPEED
} from "@/lib/game/config";
import { consumeToolDurability } from "@/lib/game/inventory";
import type { EmitGameEvent, GameState, PlayerState, ThrownSpearState } from "../state";
import { lookDirection, playerEye } from "./playerMotion";

const scratchDirection = new THREE.Vector3();
const scratchDisplacement = new THREE.Vector3();
const scratchClosest = new THREE.Vector3();
const scratchToMob = new THREE.Vector3();

export function tryThrowSelectedSpear(state: GameState, player: PlayerState, emit: EmitGameEvent, rng?: () => number): boolean {
  const slot = player.inventory[player.selectedSlot];
  if (!slot?.id?.endsWith("_spear") || slot.kind !== "weapon" || !slot.throwDamage) return false;
  if (player.timers.spearThrowCooldown > 0) return true;

  lookDirection(player.yaw, player.pitch, scratchDirection);
  const position = playerEye(player, new THREE.Vector3()).addScaledVector(scratchDirection, 0.55);
  state.thrownSpears.push({
    id: state.nextThrownSpearId,
    itemId: slot.id,
    position,
    velocity: scratchDirection.clone().multiplyScalar(SPEAR_THROW_SPEED),
    damage: slot.throwDamage,
    age: 0,
    owner: player.id, // kill credit follows the thrower
    stuckTimer: null
  });
  state.nextThrownSpearId += 1;
  player.timers.spearThrowCooldown = SPEAR_THROW_COOLDOWN_SECONDS;
  player.inventory = consumeToolDurability(player.inventory, player.selectedSlot, 1, rng) ?? player.inventory;
  emit({ type: "attackSwung" });
  return true;
}

function segmentHitFraction(spear: ThrownSpearState, displacement: THREE.Vector3, mobPosition: THREE.Vector3, radius: number): number | null {
  const lengthSq = displacement.lengthSq();
  if (lengthSq <= 0) return null;
  scratchToMob.copy(mobPosition).sub(spear.position);
  const fraction = Math.max(0, Math.min(1, scratchToMob.dot(displacement) / lengthSq));
  scratchClosest.copy(spear.position).addScaledVector(displacement, fraction);
  return scratchClosest.distanceToSquared(mobPosition) <= radius * radius ? fraction : null;
}

export function tickThrownSpears(state: GameState, dt: number, removeMobAt: (index: number) => void, emit: EmitGameEvent): void {
  if (state.thrownSpears.length === 0) return;

  const survivors: ThrownSpearState[] = [];
  for (const spear of state.thrownSpears) {
    if (spear.stuckTimer !== null) {
      spear.stuckTimer += dt;
      if (spear.stuckTimer < SPEAR_STUCK_SECONDS) survivors.push(spear);
      continue;
    }

    spear.age += dt;
    if (spear.age >= SPEAR_THROW_LIFETIME_SECONDS) continue;

    scratchDisplacement.copy(spear.velocity).multiplyScalar(dt);
    const distance = scratchDisplacement.length();
    const terrainHit = distance > 0 ? voxelRaycast(state.world, spear.position, scratchDisplacement, distance) : null;
    const terrainFraction = terrainHit && distance > 0 ? terrainHit.distance / distance : Number.POSITIVE_INFINITY;

    let hitIndex = -1;
    let hitFraction = terrainFraction;
    for (let i = 0; i < state.mobs.length; i += 1) {
      const mob = state.mobs[i];
      const fraction = segmentHitFraction(spear, scratchDisplacement, mob.position, SPEAR_HIT_RADIUS + mob.halfHeight * 0.35);
      if (fraction === null || fraction >= hitFraction) continue;
      hitFraction = fraction;
      hitIndex = i;
    }

    if (hitIndex >= 0) {
      const mob = state.mobs[hitIndex];
      const kind = mob.kind;
      mob.hp -= spear.damage;
      if (spear.owner !== undefined) mob.lastHitByPlayer = spear.owner; // kill credit

      scratchDirection.copy(spear.velocity).setY(0);
      if (scratchDirection.lengthSq() > 0.0001) {
        scratchDirection.normalize();
        mob.direction.copy(scratchDirection);
        mob.position.addScaledVector(scratchDirection, 0.9);
      }
      emit({ type: "mobHit", kind });
      if (mob.hp <= 0) removeMobAt(hitIndex);
      continue;
    }

    if (terrainHit) {
      spear.position.addScaledVector(scratchDisplacement, terrainFraction);
      spear.stuckTimer = 0;
      survivors.push(spear);
      continue;
    }
    spear.position.add(scratchDisplacement);
    spear.velocity.y -= SPEAR_THROW_GRAVITY * dt;
    survivors.push(spear);
  }
  state.thrownSpears = survivors;
}
