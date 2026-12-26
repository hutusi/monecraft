import * as THREE from "three";
import { GameEngine } from "@/lib/game/engine/GameEngine";
import type { Command } from "@/lib/game/engine/commands";
import { createIdleInput, type AttributedGameEvent, type GameEvent, type GameState, type PlayerId, type PlayerState } from "@/lib/game/engine/state";
import { adjustSlotCount } from "@/lib/game/inventory";
import { FACTION_BY_KIND, MOB_TEMPLATES, mobHalfHeight } from "@/lib/game/mobs";
import { readContainers } from "@/lib/game/save";
import type { DimensionId, MobKind, VehicleKind } from "@/lib/game/types";
import { BlockId } from "@/lib/world";
import { createPoseBuffer, type PoseBuffer } from "./interpolation";
import { createPredictionLedger, type PredictionRefund } from "./prediction";
import type { ContainerMessage, MobPose, PlayerPose, ProjectilePose, RosterEntry, VehiclePose, WelcomeMessage, WorldSync } from "./protocol";

/** One player as the roster panel shows them (dimension drives the "· Nether" tag). */
export type RosterMember = { id: PlayerId; name: string; dimension: DimensionId };

export type ReplicaOptions = {
  worldSize?: { x: number; y: number; z: number };
  /** Where commands from the shell go. Every engine this replica builds gets it. */
  routeDispatch(command: Command): void;
  onRosterChange(): void;
};

/**
 * This client's copy of the server's world: takes in what the server says, and
 * shows the player's own block edits before the server has confirmed them.
 *
 * Travel REPLACES `engine`, and `state` and `self` with it: a dimension's
 * profile, terrain and voxel field are per-engine. So read them from here each
 * time. Keeping one beyond the call at hand would pin the world just left.
 */
export class Replica {
  engine!: GameEngine;
  /** The local player. */
  self!: PlayerState;
  /** What happened that the shell hasn't presented yet. */
  readonly events: GameEvent[] = [];
  /** Between a travel and the sync that says where in the new world we stand. */
  awaitingArrival = false;
  private readonly ledger = createPredictionLedger();
  private readonly playerBuffers = new Map<string, PoseBuffer>();
  private readonly mobBuffers = new Map<number, PoseBuffer>();
  private readonly names = new Map<string, string>();
  /** Every present player's dimension (self included) — the roster panel's source of truth. Replica avatars exist only for OUR dimension. */
  private readonly dims = new Map<string, DimensionId>();

  constructor(
    private readonly welcome: WelcomeMessage,
    private readonly options: ReplicaOptions
  ) {
    this.build(welcome.dimension);
    this.state.dayClock = welcome.dayClock;
    for (const entry of welcome.players) this.upsertPlayer(entry.id, entry.name, entry.dim);
    this.dims.set(welcome.playerId, welcome.dimension);
    const mine = welcome.players.find((entry) => entry.id === welcome.playerId);
    if (mine) this.self.position.set(mine.x, mine.y, mine.z);
  }

  get state(): GameState {
    return this.engine.state;
  }

  /** (Re)builds the replica: an empty mirror world generated from the server's seed for one dimension. */
  private build(dimension: DimensionId): void {
    const { welcome } = this;
    this.engine = new GameEngine({
      seed: welcome.seed,
      worldType: welcome.worldType,
      difficulty: welcome.difficulty,
      hardcore: welcome.hardcore,
      dimension,
      authority: "local",
      replica: true,
      bootPlayer: false,
      ...(this.options.worldSize ? { worldSize: this.options.worldSize } : {})
    });
    this.state.primaryPlayerId = welcome.playerId;
    this.self = this.engine.addPlayer({ id: welcome.playerId });
    this.self.input = createIdleInput();
    this.engine.consumeEvents(); // drop the join echo
    this.engine.routeDispatch = this.options.routeDispatch;
  }

  /**
   * Server-initiated travel for the LOCAL player: rebuild for the target
   * dimension in place. The matching worldSync, which seats us at the arrival
   * portal, is already on the wire behind the message that triggered this.
   */
  travel(dimension: DimensionId, dayClock: number): void {
    this.build(dimension);
    this.state.dayClock = dayClock;
    this.dims.set(this.welcome.playerId, dimension);
    // Nothing from the old space survives: the predictions and interpolation
    // buffers described a world we just left.
    this.ledger.clear();
    this.playerBuffers.clear();
    this.mobBuffers.clear();
    this.awaitingArrival = true;
    this.options.onRosterChange();
  }

  /** The whole dimension from the server: a keyframe for everything this replica mirrors. */
  applyWorldSync(sync: WorldSync): void {
    const { state } = this;
    // The sync is a full keyframe: nothing pending survives it (and the block
    // diff it carries is truth, not an echo to suppress).
    this.ledger.clear();
    state.blockChanges.applySavedChanges(sync.changes);
    state.dayClock = sync.dayClock;
    state.containers.clear();
    for (const { index, slots } of readContainers(sync)) state.containers.set(index, slots);
    state.lootedWorldgenChests = new Set(sync.lootedChests);
    // Where everyone was is timed by the server's ticks. A restarted server counts
    // from zero again, and a buffer takes nothing older than what it holds: keep
    // one, and that friend stands still until the new server has outlived the old.
    this.playerBuffers.clear();
    this.mobBuffers.clear();
    state.mobs = [];
    for (const pose of sync.liveMobs) this.upsertMob(pose);
    // Vehicles and in-flight arrows are replicated in (never simulated on the
    // replica); the join sync is their keyframe. Both were dropped in v1.
    state.vehicles = [];
    this.applyVehicles(sync.vehicles);
    this.applyProjectiles(sync.projectiles);
    this.applyRoster(sync.players);
    // Post-travel: the sync's roster carries our arrival-portal position — the
    // fresh replica seated us at a generic spawn. Ordinary resyncs never snap
    // (the client owns its own movement).
    if (this.awaitingArrival) {
      this.awaitingArrival = false;
      const mine = sync.players.find((entry) => entry.id === this.welcome.playerId);
      if (mine) {
        this.self.position.set(mine.x, mine.y, mine.z);
        this.self.velocity.set(0, 0, 0);
      }
    }
  }

  // ── players ────────────────────────────────────────────────────────────────

  roster(): RosterMember[] {
    return [...this.dims.entries()].map(([id, dimension]) => ({ id, name: this.playerName(id), dimension }));
  }

  playerName(id: PlayerId): string {
    return this.names.get(id) ?? "player";
  }

  /**
   * Roster changes emit join/leave into the replica's event queue; those are
   * presented via the server's own tick `ev` instead, so drop them — but ONLY
   * them: a predicted blockPlaced emitted in the same frame must survive to
   * the shell's drain (its sound/particles are the whole point).
   */
  private dropRosterEchoes(): void {
    const kept = this.engine.consumeEvents().filter((e) => e.type !== "playerJoined" && e.type !== "playerLeft");
    this.events.push(...kept);
  }

  private upsertPlayer(id: string, name: string, dim: DimensionId): void {
    const { state } = this;
    this.names.set(id, name);
    this.dims.set(id, dim);
    if (id === this.welcome.playerId) return;
    if (dim !== state.dimension) {
      // In the world but not in our space: no replica avatar (the renderer
      // would draw them at raw coordinates inside the wrong terrain).
      if (state.players.has(id)) {
        this.engine.removePlayer(id);
        this.dropRosterEchoes();
        this.playerBuffers.delete(id);
      }
      this.options.onRosterChange();
      return;
    }
    if (state.players.has(id)) return;
    this.engine.addPlayer({ id });
    this.dropRosterEchoes();
    this.options.onRosterChange();
  }

  /** Everyone in the world right now: whoever isn't listed has left. */
  applyRoster(roster: RosterEntry[]): void {
    const { state } = this;
    this.dims.clear(); // the roster is the full present set — playerDim races lose to it
    for (const entry of roster) this.upsertPlayer(entry.id, entry.name, entry.dim);
    const present = new Set(roster.map((entry) => entry.id));
    // Anyone who left while we were away is no longer in the roster.
    for (const id of [...state.players.keys()]) {
      if (id === this.welcome.playerId || present.has(id)) continue;
      this.engine.removePlayer(id);
      this.dropRosterEchoes();
      this.playerBuffers.delete(id);
    }
    this.options.onRosterChange();
  }

  playerJoined(entry: RosterEntry): void {
    this.upsertPlayer(entry.id, entry.name, entry.dim);
    this.state.players.get(entry.id)?.position.set(entry.x, entry.y, entry.z);
  }

  playerLeft(id: PlayerId): void {
    if (id !== this.welcome.playerId) this.engine.removePlayer(id);
    this.playerBuffers.delete(id);
    this.dims.delete(id);
    this.dropRosterEchoes();
    this.options.onRosterChange();
  }

  /**
   * Someone ELSE changed dimension. Prune their avatar if they left our space;
   * if they entered it, the very next tick's pose stream re-adds them at their
   * real spot (adding here would flash them at world spawn).
   */
  playerChangedDimension(id: PlayerId, dimension: DimensionId): void {
    this.dims.set(id, dimension);
    if (dimension !== this.state.dimension) {
      if (this.state.players.has(id)) {
        this.engine.removePlayer(id);
        this.dropRosterEchoes();
      }
      this.playerBuffers.delete(id);
    }
    this.options.onRosterChange();
  }

  /** Tick poses are dimension-scoped by the server: anyone listed is in OUR space. */
  applyPlayerPoses(poses: PlayerPose[], tMs: number): void {
    for (const pose of poses) {
      this.upsertPlayer(pose.id, this.playerName(pose.id), this.state.dimension);
      let buffer = this.playerBuffers.get(pose.id);
      if (!buffer) {
        buffer = createPoseBuffer();
        this.playerBuffers.set(pose.id, buffer);
      }
      buffer.push({ tMs, ...pose });
    }
  }

  // ── mobs, vehicles, arrows, chests ─────────────────────────────────────────

  applyMobPoses(poses: MobPose[], tMs: number): void {
    for (const pose of poses) {
      this.upsertMob(pose);
      this.mobBuffers.get(pose.id)?.push({ tMs, x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw });
    }
  }

  /** Every mob there is: one that isn't listed is gone. */
  applyMobsKeyframe(poses: MobPose[], tMs: number): void {
    const alive = new Set(poses.map((pose) => pose.id));
    this.state.mobs = this.state.mobs.filter((mob) => alive.has(mob.id));
    for (const id of [...this.mobBuffers.keys()]) if (!alive.has(id)) this.mobBuffers.delete(id);
    this.applyMobPoses(poses, tMs);
  }

  private upsertMob(pose: MobPose): void {
    const { state } = this;
    let mob = state.mobs.find((m) => m.id === pose.id);
    if (!mob) {
      const kind = (MOB_TEMPLATES[pose.kind as MobKind] ? pose.kind : "zombie") as MobKind;
      const template = MOB_TEMPLATES[kind];
      mob = {
        id: pose.id,
        kind,
        hostile: pose.hostile,
        faction: FACTION_BY_KIND[kind],
        targetId: null,
        retargetTimer: 0,
        hp: pose.hp,
        position: new THREE.Vector3(pose.x, pose.y, pose.z),
        direction: new THREE.Vector3(1, 0, 0),
        yaw: pose.yaw,
        turnTimer: 0,
        speed: template.speed,
        moveSpeed: pose.moveSpeed,
        detectRange: template.detectRange,
        attackDamage: 0,
        attackCooldown: 1,
        attackTimer: 0,
        halfHeight: mobHalfHeight(kind),
        bobSeed: pose.id * 0.7,
        fedTimer: 0,
        ageTimer: 0
      };
      state.mobs.push(mob);
    }
    mob.hp = pose.hp;
    mob.moveSpeed = pose.moveSpeed;
    if (!this.mobBuffers.has(pose.id)) this.mobBuffers.set(pose.id, createPoseBuffer());
  }

  applyVehicles(poses: VehiclePose[]): void {
    for (const pose of poses) this.upsertVehicle(pose);
  }

  private upsertVehicle(pose: VehiclePose): void {
    const { state } = this;
    const kind = (pose.kind === "ship" || pose.kind === "minecart" ? pose.kind : "raft") as VehicleKind;
    let vehicle = state.vehicles.find((v) => v.id === pose.id);
    if (!vehicle) {
      vehicle = { id: pose.id, kind, position: new THREE.Vector3(pose.x, pose.y, pose.z), yaw: pose.yaw, rider: pose.riderId };
      state.vehicles.push(vehicle);
    } else {
      vehicle.position.set(pose.x, pose.y, pose.z);
      vehicle.yaw = pose.yaw;
      vehicle.rider = pose.riderId;
    }
  }

  // Arrows snap per frame (they outrun the ~125 ms interpolation delay). Each
  // tick carries the FULL live set, so absence prunes: an arrow no longer listed
  // has landed/despawned server-side.
  applyProjectiles(poses: ProjectilePose[]): void {
    const { state } = this;
    const present = new Set(poses.map((p) => p.id));
    state.projectiles = state.projectiles.filter((p) => present.has(p.id));
    for (const pose of poses) this.upsertProjectile(pose);
  }

  private upsertProjectile(pose: ProjectilePose): void {
    const { state } = this;
    let projectile = state.projectiles.find((p) => p.id === pose.id);
    if (!projectile) {
      // Non-simulated on the replica: only position + velocity feed the visual
      // (which derives orientation from velocity); the rest are inert placeholders.
      projectile = {
        id: pose.id,
        position: new THREE.Vector3(pose.x, pose.y, pose.z),
        velocity: new THREE.Vector3(pose.vx, pose.vy, pose.vz),
        yaw: 0,
        pitch: 0,
        damage: 0,
        knockback: 0,
        fromPlayer: true,
        ttl: 999
      };
      state.projectiles.push(projectile);
    } else {
      projectile.position.set(pose.x, pose.y, pose.z);
      projectile.velocity.set(pose.vx, pose.vy, pose.vz);
    }
  }

  applyContainer(message: ContainerMessage): void {
    for (const { index, slots } of readContainers({ blockEntities: [message] })) this.state.containers.set(index, slots);
  }

  // ── blocks, and the player's own edits ahead of the server ─────────────────

  applyBlocks(blocks: Array<[number, number]>): void {
    const { state } = this;
    for (const [idx, block] of blocks) {
      // The journal is the authority: it confirms matching predictions (skip
      // the redundant rewrite) and overrides losing ones — refund now (an
      // inventorySlots delta in the same tick wins over this anyway) and
      // revert the dropped prediction's unconfirmed sibling cells (a door's
      // other half): the server's placement may have failed entirely, and a
      // same-batch server write to a reverted cell still lands afterward.
      const { refunds, reverts } = this.ledger.onJournal(idx, block);
      for (const refund of refunds) this.refundToInventory(refund);
      for (const edit of reverts) this.revertPredictedEdit(edit);
      const { x, y, z } = this.cellOf(idx);
      if (state.world.get(x, y, z) !== block) state.blockChanges.set(x, y, z, block); // relights locally too
    }
    state.blockChanges.drainEditsDetailed(); // server writes must never register as predictions
  }

  /** Places the held block at once if the click can only mean that. The ledger remembers it until the server's journal settles it. */
  predictPlacement(nowMs: number, rttMs: number): void {
    const predicted = this.engine.predictPlaceBlock();
    if (predicted) this.ledger.add("place", predicted.edits, predicted.refund, nowMs, rttMs);
  }

  /** Once per frame, after the engine's step: takes in the blocks it just broke, and takes back what the server never confirmed. */
  settlePredictions(nowMs: number, rttMs: number, online: boolean): void {
    const { state } = this;
    // Predictive-mining capture: any journal entries at this point are
    // breaks the replica step just committed (placement and server writes
    // drain inline where they happen). While disconnected the server can't
    // hear the mineHeld stream, so an offline break would ghost forever —
    // undo it on the spot instead of ledgering it.
    const mined = state.blockChanges.drainEditsDetailed().filter((e) => e.block !== e.prev);
    if (mined.length > 0) {
      if (online) {
        this.ledger.add("break", mined, null, nowMs, rttMs);
      } else {
        for (const edit of [...mined].reverse()) {
          const { x, y, z } = this.cellOf(edit.idx);
          state.blockChanges.set(x, y, z, edit.prev);
        }
        state.blockChanges.drainEditsDetailed();
      }
    }
    // Expired predictions: the server neither confirmed nor overrode in
    // time (a rejected place, a lost cmd). Revert newest-first through the
    // same chokepoint that applied them — relighting rides along — and hand
    // the stack back. The echo-suppress window deliberately outlives this:
    // a late confirm re-applies via the journal without a doubled sound.
    for (const prediction of this.ledger.expire(nowMs)) {
      for (const edit of [...prediction.edits].reverse()) {
        if (!edit.confirmed) this.revertPredictedEdit(edit);
      }
      if (prediction.refund) this.refundToInventory(prediction.refund);
      state.blockChanges.drainEditsDetailed(); // reverts aren't predictions either
    }
  }

  /** Whether the server is only repeating what this player already saw at click time. */
  isOwnEcho(event: AttributedGameEvent, nowMs: number): boolean {
    if (event.playerId !== this.welcome.playerId) return false;
    // At a predicted cell, presenting the echo would double the sound and particles.
    if (event.type === "blockPlaced" || event.type === "blockBroken")
      return this.ledger.shouldSuppress(this.state.world.index(event.x, event.y, event.z), nowMs);
    return event.type === "attackSwung"; // the synthetic swing already played
  }

  pendingPredictions(): number {
    return this.ledger.size();
  }

  private cellOf(idx: number) {
    const { world } = this.state;
    const layer = world.sizeX * world.sizeZ;
    const y = Math.floor(idx / layer);
    const rem = idx - y * layer;
    const z = Math.floor(rem / world.sizeX);
    const x = rem - z * world.sizeX;
    return { x, y, z };
  }

  /** Hand a rejected place's stack back; a full inventory drops it silently (the next full delta reconciles). */
  private refundToInventory(refund: PredictionRefund): void {
    const { self } = this;
    const updated = adjustSlotCount(self.inventory, refund.itemId, refund.count, self.selectedSlot);
    if (updated) self.inventory = updated;
  }

  /** Undo one predicted cell through the relight chokepoint (a predicted chest also brought a fresh container). */
  private revertPredictedEdit(edit: { idx: number; block: number; prev: number }): void {
    const { state } = this;
    const { x, y, z } = this.cellOf(edit.idx);
    if (edit.block === BlockId.Chest) state.containers.delete(edit.idx);
    state.blockChanges.set(x, y, z, edit.prev);
  }

  // ── drawing ────────────────────────────────────────────────────────────────

  /** Moves everyone and everything the server moves to where they were at `renderTimeMs`. */
  sample(renderTimeMs: number): void {
    const { state } = this;
    for (const [id, buffer] of this.playerBuffers) {
      const player = state.players.get(id);
      const pose = buffer.sample(renderTimeMs);
      if (player && pose) {
        player.position.set(pose.x, pose.y, pose.z);
        player.yaw = pose.yaw;
        player.pitch = pose.pitch;
      }
    }
    for (const [id, buffer] of this.mobBuffers) {
      const mob = state.mobs.find((m) => m.id === id);
      const pose = buffer.sample(renderTimeMs);
      if (mob && pose) {
        mob.position.set(pose.x, pose.y, pose.z);
        mob.yaw = pose.yaw;
      }
    }
  }
}
