import type { GameEngine } from "@/lib/game/engine/GameEngine";
import type { MobState, VehicleState } from "@/lib/game/engine/state";
import { serializeContainers, serializeLootedChests, serializeMobs } from "@/lib/game/save";
import type { DimensionId } from "@/lib/game/types";
import { qAng, qPos } from "@/lib/net/codec";
import type { MobPose, PlayerPose, ProjectilePose, RosterEntry, VehiclePose, WorldSync } from "@/lib/net/protocol";
import { createMobPoseHistory } from "./mobHistory";

const MOB_DEADBAND_SQ = 0.05 * 0.05;

/** What one tick changed in a dimension, for everyone in it. */
export type ShardChanges = {
  blocks: Array<[number, number]>;
  mobPoses: MobPose[];
  vehiclePoses: VehiclePose[];
  projectilePoses: ProjectilePose[];
  includeProjectiles: boolean;
};

function mobPoseOf(mob: MobState): MobPose {
  return {
    id: mob.id,
    kind: mob.kind,
    hostile: mob.hostile,
    x: qPos(mob.position.x),
    y: qPos(mob.position.y),
    z: qPos(mob.position.z),
    yaw: qAng(mob.yaw),
    hp: mob.hp,
    moveSpeed: mob.moveSpeed
  };
}

function vehiclePoseOf(vehicle: VehicleState): VehiclePose {
  return {
    id: vehicle.id,
    kind: vehicle.kind,
    x: qPos(vehicle.position.x),
    y: qPos(vehicle.position.y),
    z: qPos(vehicle.position.z),
    yaw: qAng(vehicle.yaw),
    riderId: vehicle.rider
  };
}

/**
 * One dimension's simulation + its per-dimension replication state. Every
 * voxel-indexed or entity-keyed structure lives here because ids and
 * coordinates only mean anything inside one engine's space — sharing a mob
 * shadow or lag-comp history across dimensions would resolve hits against
 * the wrong world.
 */
export class DimensionShard {
  /** Per-tick mob positions for melee lag compensation (see Room.handleMessage "cmd"). */
  readonly mobHistory = createMobPoseHistory();
  // What everyone here was last told. Only a broadcast to all of them may write these.
  private readonly mobShadow = new Map<number, { x: number; y: number; z: number; hp: number }>();
  private readonly vehicleShadow = new Map<number, { x: number; y: number; z: number; yaw: number; riderId: string | null }>();
  /** Count of live arrows broadcast last tick — drives one trailing empty `prj` frame so the client prunes the last one. */
  private lastProjectileCount = 0;

  constructor(
    readonly dimension: DimensionId,
    readonly engine: GameEngine
  ) {}

  step(dt: number, tick: number): void {
    this.engine.step(dt);
    // Post-step positions: exactly what this tick's mp/keyframe broadcasts,
    // i.e. the timeline the client's interpolation buffers (and view stamps)
    // live on.
    this.mobHistory.record(tick, this.engine.state.mobs);
  }

  /** What changed since this was last called: the caller must send it to everyone here. */
  takeChanges(tick: number): ShardChanges {
    const blocks = this.engine.state.blockChanges.drainEdits();
    const projectilePoses = this.arrows();
    // Send a trailing empty `prj` the tick the last arrow clears so clients prune it.
    const includeProjectiles = projectilePoses.length > 0 || this.lastProjectileCount > 0;
    this.lastProjectileCount = projectilePoses.length;
    return { blocks, mobPoses: this.mobPoses(tick, false), vehiclePoses: this.movedVehicles(), projectilePoses, includeProjectiles };
  }

  /** Every mob, for everyone here: whichever a client has that isn't in it is gone. */
  mobsKeyframe(tick: number): MobPose[] {
    return this.mobPoses(tick, true);
  }

  /** Every vehicle, for a client that missed some of their moves. */
  allVehicles(): VehiclePose[] {
    return this.engine.state.vehicles.map(vehiclePoseOf);
  }

  playerPoses(except: string): PlayerPose[] {
    const out: PlayerPose[] = [];
    for (const player of this.engine.state.players.values()) {
      if (player.id === except) continue;
      out.push({
        id: player.id,
        x: qPos(player.position.x),
        y: qPos(player.position.y),
        z: qPos(player.position.z),
        yaw: qAng(player.yaw),
        pitch: qAng(player.pitch)
      });
    }
    return out;
  }

  /** The whole dimension as it is now, for one client: a joiner, a traveler, or one that may have drifted. */
  worldSync(tick: number, players: RosterEntry[]): WorldSync {
    const state = this.engine.state;
    return {
      t: "worldSync",
      tick,
      dimension: this.dimension,
      dayClock: state.dayClock,
      changes: state.blockChanges.changes(),
      blockEntities: serializeContainers(state.containers),
      lootedChests: serializeLootedChests(state.lootedWorldgenChests),
      mobs: serializeMobs(state.mobs),
      // Everything as it is now, for one client: it must not count as told to the
      // others, who still need whatever changed since the last tick.
      liveMobs: state.mobs.map(mobPoseOf),
      vehicles: state.vehicles.map(vehiclePoseOf),
      projectiles: this.arrows(),
      players
    };
  }

  private mobPoses(tick: number, keyframe: boolean): MobPose[] {
    const out: MobPose[] = [];
    for (const mob of this.engine.state.mobs) {
      const shadow = this.mobShadow.get(mob.id);
      const moved =
        !shadow ||
        (mob.position.x - shadow.x) ** 2 + (mob.position.y - shadow.y) ** 2 + (mob.position.z - shadow.z) ** 2 > MOB_DEADBAND_SQ ||
        mob.hp !== shadow.hp;
      // Delta frames go at half rate (10 Hz) — keyframes always carry everything.
      if (!keyframe && (!moved || tick % 2 !== 0)) continue;
      this.mobShadow.set(mob.id, { x: mob.position.x, y: mob.position.y, z: mob.position.z, hp: mob.hp });
      out.push(mobPoseOf(mob));
    }
    if (keyframe) {
      const alive = new Set(this.engine.state.mobs.map((m) => m.id));
      for (const id of this.mobShadow.keys()) if (!alive.has(id)) this.mobShadow.delete(id);
    }
    return out;
  }

  /**
   * The vehicles whose position/yaw/rider changed since the last broadcast
   * (deadband — a parked raft costs nothing). They never despawn, so no
   * absence-pruning; and no keyframe repeats them, so a change missed here stays
   * missed until the next one.
   */
  private movedVehicles(): VehiclePose[] {
    const out: VehiclePose[] = [];
    for (const vehicle of this.engine.state.vehicles) {
      const riderId = vehicle.rider;
      const shadow = this.vehicleShadow.get(vehicle.id);
      const moved =
        !shadow ||
        (vehicle.position.x - shadow.x) ** 2 + (vehicle.position.y - shadow.y) ** 2 + (vehicle.position.z - shadow.z) ** 2 > MOB_DEADBAND_SQ ||
        vehicle.yaw !== shadow.yaw ||
        riderId !== shadow.riderId;
      if (!moved) continue;
      this.vehicleShadow.set(vehicle.id, { x: vehicle.position.x, y: vehicle.position.y, z: vehicle.position.z, yaw: vehicle.yaw, riderId });
      out.push(vehiclePoseOf(vehicle));
    }
    return out;
  }

  /** Every live arrow, full state each tick (they're few and fast — no deadband; the client snaps and prunes by absence). */
  private arrows(): ProjectilePose[] {
    return this.engine.state.projectiles.map((p) => ({
      id: p.id,
      x: qPos(p.position.x),
      y: qPos(p.position.y),
      z: qPos(p.position.z),
      // Velocity only orients the client's arrow mesh — position-grade
      // precision (2 dp) is ample even for a slow arrow at arc's end.
      vx: qPos(p.velocity.x),
      vy: qPos(p.velocity.y),
      vz: qPos(p.velocity.z)
    }));
  }
}
