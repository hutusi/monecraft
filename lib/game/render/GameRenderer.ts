import * as THREE from "three";
import { BLOCK_COLORS, createBlockAtlasTexture, voxelRaycast } from "@/lib/world";
import { EYE_HEIGHT, THIRD_PERSON_DISTANCE, THIRD_PERSON_MARGIN, WALK_SPEED } from "@/lib/game/config";
import { sunAngleAt } from "@/lib/game/engine/systems/dayNight";
import type { GameEvent, GameState } from "@/lib/game/engine/state";
import { MOB_TEMPLATES } from "@/lib/game/mobs";
import type { PlayerPalette } from "@/lib/game/playerSkins";
import { cameraOffsetDirection, computeCameraPose } from "./cameraView";
import { type ChunkMeshes, createChunkMeshes } from "./chunkMeshes";
import { DIMENSION_PROFILES, type DimensionProfile } from "./dimensionProfiles";
import { createCrackOverlay, type CrackOverlayView } from "./crackOverlay";
import { createHeldItemView, type HeldItemView } from "./heldItem";
import { createMobVisuals, type MobVisuals } from "./mobVisuals";
import { createParticleSystem, hexToRgb, type ParticleSystem } from "./particleSystem";
import { createPlayerVisuals, type PlayerVisuals } from "./playerVisuals";
import { createRemotePlayerVisuals, type RemotePlayerInfo, type RemotePlayerVisuals } from "./remotePlayerVisuals";
import { createProjectileVisuals, type ProjectileVisuals } from "./projectileVisuals";
import { createBobberVisuals, type BobberVisuals } from "./bobberVisuals";
import { createCaughtItemVisuals, type CaughtItemVisuals } from "./caughtItemVisuals";
import { createPrecipitation, type PrecipitationView } from "./precipitation";
import { createSkyView, type SkyView } from "./skyView";
import { createSpearVisuals, type SpearVisuals } from "./spearVisuals";
import { createVehicleVisuals, type VehicleVisuals } from "./vehicleVisuals";

const scratchEye = new THREE.Vector3();
const scratchDir = new THREE.Vector3();
const scratchPose = new THREE.Vector3();
// First-person rod-tip anchor in camera space (lower-right, well forward of the
// camera — roughly the far end of the held rod). Tuned by eye; the fishing line
// is drawn from here. Third person uses the body's hand anchor instead.
const ROD_TIP_OFFSET = new THREE.Vector3(0.34, -0.18, -0.95);

export type CreateRendererResult = { ok: true; renderer: GameRenderer } | { ok: false; error: string };

// Block light is emitted with this warm tint.
const TORCH_TINT = "vec3(1.35, 1.06, 0.62)";

/**
 * Add per-voxel darkness to a lit world material via the baked aLight attribute
 * (skyExposure, blockLight). The scene's sun + hemisphere already scale with
 * daylight, so day/night needs no extra uniform and no re-mesh: this patch gates
 * the scene-lit color by sky exposure — caves go dark while the surface stays
 * lit and dims at night with the scene lights — then adds block light back as an
 * albedo-tinted glow that survives the gate, so a torch lights a pitch-black
 * cave. `skyLightFloor` (the dimension's minimum visibility) bakes into the
 * shader string — fine, because swap-on-travel rebuilds the whole renderer per
 * dimension. Anchored on stable ShaderChunk includes; the e2e triangle check
 * guards against a future Three.js bump breaking the string replace.
 */
function patchVoxelLighting(material: THREE.MeshStandardMaterial, skyLightFloor: number): void {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = "attribute vec2 aLight;\nvarying vec2 vLight;\n" + shader.vertexShader.replace("void main() {", "void main() {\n  vLight = aLight;");
    shader.fragmentShader =
      "varying vec2 vLight;\n" +
      shader.fragmentShader
        .replace("#include <color_fragment>", "#include <color_fragment>\n  vec3 mcAlbedo = diffuseColor.rgb;")
        .replace(
          "#include <opaque_fragment>",
          `#include <opaque_fragment>\n  gl_FragColor.rgb = gl_FragColor.rgb * max(vLight.x, ${skyLightFloor.toFixed(3)}) + mcAlbedo * vLight.y * ${TORCH_TINT};`
        );
  };
}

/**
 * Maps simulation state to Three.js every frame in sync(): camera from
 * yaw/pitch, the world as per-chunk meshes (chunkMeshes.ts), mob models keyed
 * by mob id, the held item, the crack overlay, and day-night lighting. Owns
 * every GPU resource and frees them in dispose().
 */
export class GameRenderer {
  private readonly mount: HTMLElement;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly webgl: THREE.WebGLRenderer;
  private readonly sun: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly profile: DimensionProfile;
  private readonly daySky: THREE.Color;
  private readonly nightSky: THREE.Color;
  private readonly liveSky: THREE.Color;
  private readonly worldMaterial: THREE.MeshStandardMaterial;
  private readonly glassMaterial: THREE.MeshStandardMaterial;
  // Solid + glass terrain share one block atlas; held as a field so dispose() can
  // release it (THREE.Material.dispose() does not dispose its map texture).
  private readonly blockAtlasTexture: THREE.Texture;
  private readonly chunkMeshes: ChunkMeshes;
  private readonly heldItem: HeldItemView;
  private readonly crackOverlay: CrackOverlayView;
  private readonly mobVisuals: MobVisuals;
  private readonly spearVisuals: SpearVisuals;
  private readonly vehicleVisuals: VehicleVisuals;
  private readonly projectileVisuals: ProjectileVisuals;
  private readonly bobberVisuals: BobberVisuals;
  private readonly bobberTip = new THREE.Vector3();
  private readonly caughtItems: CaughtItemVisuals;
  private readonly catchTarget = new THREE.Vector3();
  private readonly playerVisuals: PlayerVisuals;
  private readonly remotePlayerVisuals: RemotePlayerVisuals;
  /** Names/skins for remote avatars (a NetworkSession provides it; SP renders none). */
  remotePlayerInfo: (id: string) => RemotePlayerInfo = () => ({ name: "player", skinId: null });
  private readonly particles: ParticleSystem;
  /** Null in a skyless dimension (the profile's celestials/precipitation flags). */
  private readonly sky: SkyView | null;
  private readonly precip: PrecipitationView | null;
  private readonly overcastGray = new THREE.Color(0x6b7480);
  private lastSyncMs = Number.NaN;
  private dustDistance = 0;
  private lastFootX = Number.NaN;
  private lastFootZ = Number.NaN;

  /** WebGL context creation can fail (blocked, unsupported) — surface it instead of throwing. */
  static create(mount: HTMLElement, profile: DimensionProfile = DIMENSION_PROFILES.overworld): CreateRendererResult {
    try {
      return { ok: true, renderer: new GameRenderer(mount, profile) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Failed to initialize WebGL renderer" };
    }
  }

  private constructor(mount: HTMLElement, profile: DimensionProfile) {
    this.mount = mount;
    this.profile = profile;
    this.daySky = new THREE.Color(profile.daySky);
    this.nightSky = new THREE.Color(profile.nightSky);
    this.liveSky = new THREE.Color(profile.daySky);
    this.scene = new THREE.Scene();
    this.scene.background = this.liveSky;
    this.scene.fog = new THREE.Fog(this.liveSky, profile.fogNear, profile.fogFar);

    this.camera = new THREE.PerspectiveCamera(75, mount.clientWidth / mount.clientHeight, 0.1, 2000);
    this.webgl = new THREE.WebGLRenderer({ antialias: true });
    this.webgl.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.webgl.setSize(mount.clientWidth, mount.clientHeight);
    mount.appendChild(this.webgl.domElement);

    this.hemiLight = new THREE.HemisphereLight(0xd7efff, 0x9a907f, 1.18);
    this.scene.add(this.hemiLight);

    this.sun = new THREE.DirectionalLight(0xfff4da, 1.28);
    this.sun.position.set(40, 95, 24);
    this.scene.add(this.sun);

    this.blockAtlasTexture = createBlockAtlasTexture();
    this.worldMaterial = new THREE.MeshStandardMaterial({
      map: this.blockAtlasTexture,
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.02,
      side: THREE.DoubleSide
    });
    this.glassMaterial = new THREE.MeshStandardMaterial({
      map: this.blockAtlasTexture,
      vertexColors: true,
      roughness: 0.18,
      metalness: 0.04,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.24,
      depthWrite: false
    });
    // Per-voxel lighting: gate scene-lit terrain by baked sky exposure and add
    // torch/lava block light back as a glow (see patchVoxelLighting).
    patchVoxelLighting(this.worldMaterial, profile.skyLightFloor);
    patchVoxelLighting(this.glassMaterial, profile.skyLightFloor);
    this.chunkMeshes = createChunkMeshes(this.scene, { opaque: this.worldMaterial, glass: this.glassMaterial });
    this.scene.add(this.camera);

    this.heldItem = createHeldItemView(this.camera);
    this.crackOverlay = createCrackOverlay(this.scene);
    this.mobVisuals = createMobVisuals(this.scene);
    this.spearVisuals = createSpearVisuals(this.scene);
    this.vehicleVisuals = createVehicleVisuals(this.scene);
    this.projectileVisuals = createProjectileVisuals(this.scene);
    this.bobberVisuals = createBobberVisuals(this.scene);
    this.caughtItems = createCaughtItemVisuals(this.scene);
    this.playerVisuals = createPlayerVisuals(this.scene);
    this.remotePlayerVisuals = createRemotePlayerVisuals(this.scene);
    this.particles = createParticleSystem(this.scene);
    this.sky = profile.celestials ? createSkyView(this.scene, this.camera) : null;
    this.precip = profile.precipitation ? createPrecipitation(this.scene) : null;
  }

  get domElement(): HTMLCanvasElement {
    return this.webgl.domElement;
  }

  /** Triangles drawn in the last render() — lets E2E tests prove the scene renders without reading pixels. */
  renderedTriangles(): number {
    return this.webgl.info.render.triangles;
  }

  /** Pulls everything visible from the simulation state. Call once per frame, then render(). */
  sync(state: GameState, timeMs: number): void {
    const dtMs = Number.isNaN(this.lastSyncMs) ? 16 : Math.max(0, timeMs - this.lastSyncMs);
    this.lastSyncMs = timeMs;
    if (!state.paused) {
      this.particles.update(dtMs);
      this.emitFootstepDust(state);
    }
    this.syncCamera(state);
    // Flush the camera's world matrix now so the first-person rod-tip anchor
    // (camera.localToWorld below) reads this frame's pose, not the last frame's.
    this.camera.updateMatrixWorld();
    if (!state.paused) this.precip?.sync(state, dtMs, this.camera.position);
    this.chunkMeshes.sync(state.world, state.player.position.x, state.player.position.z);
    this.heldItem.update(state.inventory[state.selectedSlot], {
      timeMs,
      miningActive: state.mining.targetKey !== "",
      moveFactor: state.player.onGround ? Math.min(1, Math.hypot(state.player.velocity.x, state.player.velocity.z) / WALK_SPEED) : 0,
      visible: state.cameraMode === "first",
      fishingActive: state.fishing !== null,
      fishingBiting: state.fishing?.biting ?? false
    });
    this.crackOverlay.update(state.mining, state.world);
    this.mobVisuals.sync(state.mobs, timeMs);
    this.vehicleVisuals.sync(state.vehicles);
    this.spearVisuals.sync(state.thrownSpears);
    this.projectileVisuals.sync(state.projectiles);
    // Body must sync before the rod-tip read so the third-person hand matrices are fresh.
    this.playerVisuals.sync(state, timeMs);
    this.remotePlayerVisuals.sync(state.players, state.primaryPlayerId, this.remotePlayerInfo, timeMs);
    const rodTip = state.cameraMode === "first" ? this.camera.localToWorld(this.bobberTip.copy(ROD_TIP_OFFSET)) : this.playerVisuals.getRodTip(this.bobberTip);
    this.bobberVisuals.sync(state.fishing, rodTip, dtMs);
    this.caughtItems.sync(timeMs, this.catchTarget.set(state.player.position.x, state.player.position.y + EYE_HEIGHT, state.player.position.z));
    this.sky?.sync(state, timeMs);
    this.syncDayNight(state);
  }

  render(): void {
    this.webgl.render(this.scene, this.camera);
  }

  /** One-shot swing for attack clicks (hit or miss) — held item and body arm. */
  triggerSwing(): void {
    this.heldItem.triggerSwing();
    this.playerVisuals.triggerSwing();
  }

  /** Spawns particle bursts for one-shot gameplay events (parallel to audio). */
  handleEvent(event: GameEvent, state: GameState): void {
    switch (event.type) {
      case "blockBroken":
        this.particles.emitBurst({
          x: event.x + 0.5,
          y: event.y + 0.5,
          z: event.z + 0.5,
          count: 10,
          color: BLOCK_COLORS[event.blockId] ?? [0.6, 0.6, 0.6],
          speed: 3.2,
          spread: 1.0,
          gravity: 14,
          drag: 1.6,
          life: [0.35, 0.7],
          size: 0.16,
          colorJitter: 0.08
        });
        break;
      case "blockPlaced":
        this.particles.emitBurst({
          x: event.x + 0.5,
          y: event.y + 0.5,
          z: event.z + 0.5,
          count: 6,
          color: BLOCK_COLORS[event.blockId] ?? [0.6, 0.6, 0.6],
          speed: 1.2,
          spread: 0.6,
          gravity: 6,
          drag: 2.2,
          life: [0.25, 0.45],
          size: 0.12,
          upBias: 0.6
        });
        break;
      case "mobDied":
        this.particles.emitBurst({
          x: event.x,
          y: event.y + 0.4,
          z: event.z,
          count: 14,
          color: hexToRgb(MOB_TEMPLATES[event.kind].modelArgs[0] as number),
          speed: 2.6,
          spread: 1.4,
          gravity: 10,
          drag: 1.4,
          life: [0.4, 0.8],
          size: 0.18
        });
        break;
      case "mobTamed":
        // A puff of pink hearts when a pet bonds with you.
        this.particles.emitBurst({
          x: event.x,
          y: event.y + 0.6,
          z: event.z,
          count: 10,
          color: [0.95, 0.35, 0.55],
          speed: 1.4,
          spread: 0.8,
          gravity: -3,
          drag: 2,
          life: [0.5, 0.9],
          size: 0.16,
          upBias: 0.7,
          colorJitter: 0.06
        });
        break;
      case "mobSpawned":
        // A dark smoke puff conjured from the spawner.
        this.particles.emitBurst({
          x: event.x,
          y: event.y + 0.3,
          z: event.z,
          count: 16,
          color: [0.18, 0.16, 0.22],
          speed: 1.8,
          spread: 1.2,
          gravity: -2,
          drag: 1.8,
          life: [0.5, 1.0],
          size: 0.2,
          upBias: 0.5,
          colorJitter: 0.05
        });
        break;
      case "arrowHit":
        // Steel sparks on a block/mob; a redder spray when it bites the player.
        this.particles.emitBurst({
          x: event.x,
          y: event.y,
          z: event.z,
          count: event.target === "player" ? 8 : 6,
          color: event.target === "player" ? [0.82, 0.22, 0.22] : [0.72, 0.74, 0.78],
          speed: 2.2,
          spread: 1.0,
          gravity: 12,
          drag: 1.8,
          life: [0.18, 0.4],
          size: 0.1
        });
        break;
      case "fishingCast":
        // The rod flicks forward; the bobber arc itself is driven by state.fishing.
        this.heldItem.triggerCast();
        this.playerVisuals.triggerCast();
        break;
      case "fishingBite":
        // A sharp little plume as the fish strikes the bobber.
        this.particles.emitBurst({
          x: event.x,
          y: event.y,
          z: event.z,
          count: 8,
          color: [0.62, 0.8, 0.96],
          speed: 1.8,
          spread: 0.5,
          gravity: 16,
          drag: 1.6,
          upBias: 1.3,
          life: [0.22, 0.45],
          size: 0.09,
          colorJitter: 0.06
        });
        break;
      case "fishingCaught":
        // A bigger splash as the catch breaks the surface on the reel-in.
        this.particles.emitBurst({
          x: event.x,
          y: event.y,
          z: event.z,
          count: 12,
          color: [0.7, 0.85, 0.98],
          speed: 2.4,
          spread: 0.7,
          gravity: 16,
          drag: 1.5,
          upBias: 1.6,
          life: [0.25, 0.55],
          size: 0.1,
          colorJitter: 0.06
        });
        this.heldItem.triggerReel();
        this.playerVisuals.triggerReel();
        // The catch flies from the bobber to the player.
        if (event.items.length > 0) this.caughtItems.spawn(event.items[0].itemId, event.x, event.y, event.z);
        break;
      case "fishingReeledEmpty":
        // No catch, no splash — just the rod's pull-back motion.
        this.heldItem.triggerReel();
        this.playerVisuals.triggerReel();
        break;
      case "bossSummoned":
        // A large, dark conjuring column where the boss appears.
        this.particles.emitBurst({
          x: event.x,
          y: event.y + 1.2,
          z: event.z,
          count: 40,
          color: [0.32, 0.12, 0.42],
          speed: 3.0,
          spread: 2.0,
          gravity: -1,
          drag: 1.4,
          life: [0.6, 1.3],
          size: 0.3,
          upBias: 0.6,
          colorJitter: 0.08
        });
        break;
      case "bossDefeated":
        // A bright triumphant burst on the kill.
        this.particles.emitBurst({
          x: event.x,
          y: event.y + 1.4,
          z: event.z,
          count: 48,
          color: [0.95, 0.82, 0.45],
          speed: 4.2,
          spread: 2.2,
          gravity: 6,
          drag: 1.2,
          life: [0.6, 1.4],
          size: 0.26,
          colorJitter: 0.12
        });
        break;
      case "explosion": {
        // A big fireball plus a slower smoke cloud, both scaled by the blast power.
        const p = event.power;
        this.particles.emitBurst({
          x: event.x,
          y: event.y,
          z: event.z,
          count: Math.round(28 * p),
          color: [0.96, 0.55, 0.16],
          speed: 3.5 + p,
          spread: p,
          gravity: 4,
          drag: 1.6,
          life: [0.3, 0.8],
          size: 0.32,
          colorJitter: 0.14
        });
        this.particles.emitBurst({
          x: event.x,
          y: event.y,
          z: event.z,
          count: Math.round(18 * p),
          color: [0.22, 0.2, 0.18],
          speed: 1.6,
          spread: p * 0.9,
          gravity: -1.5,
          drag: 1.3,
          life: [0.7, 1.6],
          size: 0.42,
          upBias: 0.5,
          colorJitter: 0.06
        });
        break;
      }
      case "tntPrimed":
        // A small spark puff at the fuse as it lights.
        this.particles.emitBurst({
          x: event.x + 0.5,
          y: event.y + 1,
          z: event.z + 0.5,
          count: 6,
          color: [1, 0.85, 0.4],
          speed: 1.4,
          spread: 0.6,
          gravity: 6,
          drag: 1.6,
          life: [0.2, 0.45],
          size: 0.1,
          upBias: 0.5
        });
        break;
      case "ateFood":
        this.particles.emitBurst({
          x: state.player.position.x,
          y: state.player.position.y + 1.4,
          z: state.player.position.z,
          count: 5,
          color: [0.82, 0.6, 0.4],
          speed: 1.6,
          spread: 0.8,
          gravity: 12,
          drag: 1.5,
          life: [0.25, 0.5],
          size: 0.1
        });
        break;
      case "landed":
        this.particles.emitBurst({
          x: state.player.position.x,
          y: state.player.position.y,
          z: state.player.position.z,
          count: Math.min(12, 3 + Math.floor(event.impact)),
          color: [0.7, 0.62, 0.5],
          speed: 0.8 + event.impact * 0.12,
          spread: 1.2,
          gravity: 8,
          drag: 2.5,
          life: [0.2, 0.45],
          size: 0.13,
          upBias: 0.4
        });
        break;
      case "jumped":
        this.particles.emitBurst({
          x: state.player.position.x,
          y: state.player.position.y,
          z: state.player.position.z,
          count: 4,
          color: [0.7, 0.62, 0.5],
          speed: 1.0,
          spread: 1.0,
          gravity: 8,
          drag: 2.5,
          life: [0.15, 0.35],
          size: 0.11
        });
        break;
    }
  }

  /** Kicks a small dust puff every couple of strides while walking on the ground. */
  private emitFootstepDust(state: GameState): void {
    const { player } = state;
    if (state.isDead || !player.onGround || Number.isNaN(this.lastFootX)) {
      this.lastFootX = player.position.x;
      this.lastFootZ = player.position.z;
      return;
    }
    this.dustDistance += Math.hypot(player.position.x - this.lastFootX, player.position.z - this.lastFootZ);
    this.lastFootX = player.position.x;
    this.lastFootZ = player.position.z;
    if (this.dustDistance < 2.4) return;
    this.dustDistance = 0;
    this.particles.emitBurst({
      x: player.position.x,
      y: player.position.y + 0.05,
      z: player.position.z,
      count: 2,
      color: [0.66, 0.58, 0.46],
      speed: 0.5,
      spread: 0.5,
      gravity: 6,
      drag: 2.6,
      life: [0.2, 0.4],
      size: 0.1,
      upBias: 0.3
    });
  }

  /** Applies a skin preset's palette to the player body (live recolor). */
  setPlayerSkin(palette: PlayerPalette): void {
    this.playerVisuals.setPalette(palette);
  }

  handleResize(): void {
    this.camera.aspect = this.mount.clientWidth / this.mount.clientHeight;
    this.camera.updateProjectionMatrix();
    this.webgl.setSize(this.mount.clientWidth, this.mount.clientHeight);
  }

  dispose(): void {
    this.precip?.dispose();
    this.sky?.dispose();
    this.particles.dispose();
    this.playerVisuals.dispose();
    this.remotePlayerVisuals.dispose();
    this.spearVisuals.dispose();
    this.vehicleVisuals.dispose();
    this.projectileVisuals.dispose();
    this.bobberVisuals.dispose();
    this.caughtItems.dispose();
    this.mobVisuals.dispose();
    this.crackOverlay.dispose();
    this.heldItem.dispose();
    this.chunkMeshes.dispose();
    this.worldMaterial.dispose();
    this.glassMaterial.dispose();
    this.blockAtlasTexture.dispose();
    this.webgl.dispose();
    // Give the context back now instead of whenever the canvas is collected:
    // every world opened and portal crossed creates a new one, and past ~16 the
    // browser starts killing the oldest, which may be the one on screen.
    this.webgl.forceContextLoss();
    this.mount.removeChild(this.webgl.domElement);
  }

  private syncCamera(state: GameState): void {
    const { position, yaw, pitch } = state.player;
    scratchEye.set(position.x, position.y + EYE_HEIGHT, position.z);

    let distance = 0;
    if (state.cameraMode !== "first") {
      // Clamp the boom against terrain so walls never occlude the player.
      const dir = cameraOffsetDirection(state.cameraMode, yaw, pitch, scratchDir);
      const hit = voxelRaycast(state.world, scratchEye, dir, THIRD_PERSON_DISTANCE);
      distance = hit ? Math.max(0, hit.distance - THIRD_PERSON_MARGIN) : THIRD_PERSON_DISTANCE;
    }

    const pose = computeCameraPose(state.cameraMode, scratchEye.x, scratchEye.y, scratchEye.z, yaw, pitch, distance, scratchPose);
    this.camera.position.set(pose.posX, pose.posY, pose.posZ);
    this.camera.rotation.order = "YXZ";
    this.camera.rotation.y = pose.yaw;
    this.camera.rotation.x = pose.pitch;
  }

  private syncDayNight(state: GameState): void {
    const sunAngle = sunAngleAt(state.dayClock);
    const daylight = state.daylight;

    this.sun.position.set(Math.cos(sunAngle) * 110, Math.sin(sunAngle) * 108, Math.sin(sunAngle * 0.7) * 80);
    this.sun.intensity = 0.2 + daylight * 1.2;
    this.hemiLight.intensity = 0.24 + daylight * 1.05;

    this.liveSky.copy(this.nightSky).lerp(this.daySky, daylight);

    // Overcast: precipitation pulls the sky toward gray, dims the light, and
    // draws the fog in for an enclosed feel. Cosmetic — daylight itself is unchanged.
    const overcast = state.weather.kind === "clear" ? 0 : state.weather.intensity;
    if (overcast > 0) {
      this.liveSky.lerp(this.overcastGray, overcast * 0.6);
      this.sun.intensity *= 1 - overcast * 0.5;
      this.hemiLight.intensity *= 1 - overcast * 0.35;
    }
    this.scene.fog?.color.copy(this.liveSky);
    if (this.scene.fog instanceof THREE.Fog) this.scene.fog.far = this.profile.fogFar - overcast * 90;
  }
}
