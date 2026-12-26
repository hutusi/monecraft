import { GameEngine } from "@/lib/game/engine/GameEngine";
import type { Command } from "@/lib/game/engine/commands";
import { type GameEvent, type PlayerId } from "@/lib/game/engine/state";
import { hasWorldPanel } from "@/lib/game/engine/players";
import { TICK_SECONDS } from "@/lib/game/engine/tickDriver";
import type { DimensionId } from "@/lib/game/types";
import { createClockSync } from "./clock";
import { encodeClientMessage, qAng, qPos } from "./codec";
import { createDelayController } from "./interpolation";
import { createConnection, type JoinGrant, type NetStatus } from "./connection";
import { createLatencySim } from "./latencySim";
import { Replica, type RosterMember } from "./replica";
import { applySelfDelta } from "./selfDelta";
import { createTrafficMeter } from "./trafficMeter";
import { type ServerMessage, type WorldSync } from "./protocol";

/**
 * The client end of a multiplayer world: owns the WebSocket and a REPLICA
 * engine the existing renderer/audio/HUD consume unchanged. Outbound, it
 * streams the local player's pose at tick rate and routes commands — local
 * presentation stays on the replica, gameplay goes to the server (selectSlot
 * optimistically does both). Inbound, it applies the server's block journal,
 * replays events into the shell's existing event drain, feeds pose buffers
 * for ~125 ms-delayed interpolation, and overwrites the local player's
 * private state from self-deltas (the server owns your vitals).
 *
 * The engine outlives the socket: a dropped connection (anything but a fatal
 * close — a bad ticket, a kick, a slow-client shed) runs a reconnect ladder
 * that mints a fresh ticket and redoes the handshake, re-syncing the same
 * replica in place — the player sees a brief "reconnecting" badge, not a
 * dead world.
 */

export type { JoinGrant, NetStatus } from "./connection";
export type { RosterMember } from "./replica";

export type NetworkSessionCallbacks = {
  onStatus?(status: NetStatus, detail?: string): void;
  onChat?(entry: { from: string; name: string; text: string }): void;
  /** Server events the shell's drain should also see (toasts, audio, particles). */
  onEvent?(event: GameEvent): void;
  /**
   * The LOCAL player's dimension changed (server-initiated travel): the
   * replica engine was just rebuilt for it, so the shell must rebuild the
   * renderer (dimension profiles are construction-time) — the ws stays open.
   */
  onDimension?(dimension: DimensionId): void;
};

export type NetworkSessionOptions = {
  /** Socket factory (tests inject a fake). */
  makeSocket?: (url: string) => WebSocket;
  /** Re-mint a ticket for the reconnect ladder; omit to disable reconnection. */
  reconnect?: () => Promise<JoinGrant | null>;
  /** Artificial round-trip delay (ms) for local latency testing; overridable at runtime. */
  simulatedLatencyMs?: number;
  /** Replica world footprint — tests shrink it; production must match the server's (default). */
  worldSize?: { x: number; y: number; z: number };
};

/** Commands that never leave the client: pure presentation on the replica. */
const LOCAL_COMMANDS = new Set<Command["type"]>([
  "toggleInventory",
  "toggleAdvancements",
  "toggleDebug",
  "toggleCameraView",
  "pause",
  "resume",
  "dismissVictory"
]);

/** Ping cadence — 1 Hz keeps the clock's min-RTT window (~16 samples) fresh at ~40 B/s. */
const PING_INTERVAL_MS = 1000;

/** Live connection stats for the F3 overlay (poll, don't subscribe). */
export type NetStats = {
  rttMs: number;
  /** Tick inter-arrival jitter (p90 deviation from the 50 ms nominal). */
  jitterMs: number;
  /** How far in the past remote entities currently render. */
  interpDelayMs: number;
  inKBps: number;
  outKBps: number;
  /** Optimistic block edits awaiting server confirmation. */
  pendingPredictions: number;
};

export type NetworkSession = {
  /** The live replica engine. REBOUND on dimension travel — re-read it after onDimension, never cache it across a swap. */
  readonly engine: GameEngine;
  readonly playerId: PlayerId;
  /** The local player's role in this world (from the join ticket) — gates the owner controls. */
  readonly role: "owner" | "member";
  /** UI subscriptions (React components mount after connect; unsubscribe on cleanup). */
  subscribeChat(listener: (entry: { from: string; name: string; text: string }) => void): () => void;
  subscribeStatus(listener: (status: NetStatus) => void): () => void;
  /** Fires whenever a player joins or leaves — the roster panel re-reads roster(). */
  subscribeRoster(listener: () => void): () => void;
  status(): NetStatus;
  rttMs(): number;
  /** Everyone currently in the world (including you). */
  roster(): RosterMember[];
  /** Names for remote player ids (name tags, chat). */
  playerName(id: PlayerId): string;
  dispatch(command: Command): void;
  applyLook(deltaYaw: number, deltaPitch: number): void;
  sendChat(text: string): void;
  /** Owner-only: eject a player (no-op server-side for a non-owner). */
  kick(targetId: PlayerId): void;
  /**
   * Debug knob: inject symmetric latency on every send/receive (0 disables).
   * `jitterMs` randomizes each message's delay by ±jitter (FIFO preserved —
   * TCP never reorders); omitting it resets jitter to 0.
   */
  setSimulatedLatency(ms: number, jitterMs?: number): void;
  simulatedLatency(): number;
  simulatedJitter(): number;
  /** Connection stats snapshot for the debug overlay. */
  netStats(): NetStats;
  /** Server events since the last drain — feed the shell's existing event handler. */
  drainEvents(): GameEvent[];
  /** Call once per rAF after engine.step: flushes the pose stream and samples interpolation. */
  afterFrame(nowMs: number): void;
  dispose(): void;
};

export async function connectNetworkSession(
  url: string,
  ticket: string,
  callbacks: NetworkSessionCallbacks = {},
  options: NetworkSessionOptions = {}
): Promise<NetworkSession> {
  const envLatency = Number.parseInt(process.env.NEXT_PUBLIC_NET_SIM_LATENCY_MS ?? "", 10);
  const envJitter = Number.parseInt(process.env.NEXT_PUBLIC_NET_SIM_JITTER_MS ?? "", 10);
  const latency = createLatencySim({
    latencyMs: options.simulatedLatencyMs ?? (Number.isFinite(envLatency) ? envLatency : 0),
    jitterMs: Number.isFinite(envJitter) ? Math.max(0, envJitter) : 0
  });
  const traffic = createTrafficMeter();

  let status: NetStatus = "connecting";
  const chatListeners = new Set<(entry: { from: string; name: string; text: string }) => void>();
  const statusListeners = new Set<(status: NetStatus) => void>();
  const rosterListeners = new Set<() => void>();
  const setStatus = (next: NetStatus, detail?: string) => {
    status = next;
    callbacks.onStatus?.(next, detail);
    for (const listener of statusListeners) listener(next);
  };
  const notifyRoster = () => {
    for (const listener of rosterListeners) listener();
  };

  const clock = createClockSync();
  const delayCtl = createDelayController();
  let serverTickTimeMs = 0;

  const connection = createConnection(
    {
      makeSocket: options.makeSocket ?? ((u) => new WebSocket(u)),
      ...(options.reconnect ? { reconnect: options.reconnect } : {}),
      onStatus: setStatus,
      onMessage,
      onResumed(resumed) {
        // It may be a new server with its own time: ask for that at once, and
        // stamp no attack with the old one's until it has answered.
        clock.reset();
        lastRenderTimeMs = null;
        lastPingMs = Number.NEGATIVE_INFINITY;
        // Same room, same id: keep the replica; the world-sync that follows
        // re-seeds it. Just refresh the roster and the server-time anchor.
        // EXCEPT when the server has us in another dimension (a drop raced a
        // travel, or we were moved while away) — then rebuild for it first so
        // the incoming sync lands in the right world.
        if (resumed.dimension !== replica.state.dimension) {
          travelTo(resumed.dimension, resumed.tick, resumed.dayClock);
        } else {
          serverTickTimeMs = resumed.tick * TICK_SECONDS * 1000;
        }
        replica.applyRoster(resumed.players);
      }
    },
    latency,
    traffic
  );
  const welcome = await connection.open(url, ticket);
  setStatus("syncing");

  const playerId = welcome.playerId;

  // Every dispatch from the UI/input controller routes here (see
  // GameEngine.routeDispatch): presentation stays local, gameplay goes up.
  // Reinstalled on every replica rebuild (dimension travel).
  const routeDispatch = (command: Command) => {
    if (LOCAL_COMMANDS.has(command.type)) {
      const hadWorldPanel = hasWorldPanel(replica.self);
      replica.engine.dispatch(command, playerId);
      // The server opened that panel and holds the player still behind it
      // until it hears they closed it.
      if (hadWorldPanel && !hasWorldPanel(replica.self)) sendCmd({ type: "closePanels" });
      return;
    }
    if (command.type === "selectSlot") replica.engine.dispatch(command, playerId); // optimistic
    // Optimistic placement: apply locally when the replica is sure the click
    // is a pure block place, and remember it for journal reconciliation. The
    // cmd travels REGARDLESS — the server stays authoritative either way —
    // but never predict what can't currently be sent (a phantom un-sent edit
    // would only ever revert).
    if (command.type === "placeBlock" && status === "online" && connection.isOpen()) replica.predictPlacement(performance.now(), clock.rttMs());
    // Swing feedback is pure cosmetics — present it at click time and swallow
    // the attributed echo (hit results, damage, knockback stay server-owned).
    if (command.type === "attack" && status === "online") replica.events.push({ type: "attackSwung" });
    sendCmd(command);
  };

  const replica = new Replica(welcome, { ...(options.worldSize ? { worldSize: options.worldSize } : {}), routeDispatch, onRosterChange: notifyRoster });
  serverTickTimeMs = welcome.tick * TICK_SECONDS * 1000;

  const present = (event: GameEvent) => {
    replica.events.push(event);
    callbacks.onEvent?.(event);
  };

  /** The server moved the LOCAL player to another dimension. The socket stays open. */
  const travelTo = (dimension: DimensionId, tick: number, dayClock: number) => {
    setStatus("syncing");
    replica.travel(dimension, dayClock);
    serverTickTimeMs = tick * TICK_SECONDS * 1000;
    delayCtl.reset(); // the jitter window described the world we just left
    present({ type: "playerDimension", playerId, dimension });
    callbacks.onDimension?.(dimension);
  };

  function onMessage(message: ServerMessage | WorldSync): void {
    switch (message.t) {
      case "worldSync":
        // A sync for a dimension we're no longer in is a stale resync that
        // raced a travel swap — applying it would write the wrong world's
        // block diff into this replica.
        if (message.dimension !== replica.state.dimension) return;
        // A (re)sync follows a gap that is not jitter — don't let it poison the window.
        delayCtl.reset();
        serverTickTimeMs = message.tick * TICK_SECONDS * 1000;
        replica.applyWorldSync(message);
        setStatus("online");
        return;
      case "tick": {
        delayCtl.onTickArrival(performance.now(), message.n);
        serverTickTimeMs = message.n * TICK_SECONDS * 1000;
        if (message.blocks) replica.applyBlocks(message.blocks);
        if (message.day !== undefined) replica.state.dayClock = message.day;
        if (message.self) applySelfDelta(replica.self, message.self);
        replica.applyPlayerPoses(message.pp, serverTickTimeMs);
        replica.applyMobPoses(message.mp, serverTickTimeMs);
        if (message.vp) replica.applyVehicles(message.vp);
        if (message.prj) replica.applyProjectiles(message.prj);
        const nowMs = performance.now();
        for (const event of message.ev) {
          // Everyone gets the victory screen and closes their own, so it is kept here.
          if (event.type === "bossDefeated") replica.state.victory = true;
          if (!replica.isOwnEcho(event, nowMs)) present(event);
        }
        return;
      }
      case "mobsKeyframe":
        replica.applyMobsKeyframe(message.mobs, message.n * TICK_SECONDS * 1000);
        return;
      case "playerJoined":
        replica.playerJoined(message.player);
        return;
      case "playerLeft":
        replica.playerLeft(message.id);
        return;
      case "dim":
        travelTo(message.dimension, message.tick, message.dayClock);
        return;
      case "playerDim":
        if (message.id === playerId) return; // our own travel is the dim + worldSync pair above
        replica.playerChangedDimension(message.id, message.dimension);
        present({ type: "playerDimension", playerId: message.id, dimension: message.dimension });
        return;
      case "container":
        replica.applyContainer(message);
        return;
      case "chat":
        callbacks.onChat?.(message);
        for (const listener of chatListeners) listener(message);
        return;
      case "pong":
        clock.onPong(message.tMs, performance.now(), message.serverTick);
        return;
      case "forcePose":
        replica.self.position.set(message.x, message.y, message.z);
        replica.self.velocity.set(0, 0, 0);
        return;
      case "welcome":
        return;
    }
  }

  // ── outbound ────────────────────────────────────────────────────────────────
  let seq = 0;
  let lastPoseSentMs = 0;
  let lastPingMs = 0;
  /** The last frame's interpolation render time (server timeline ms) — the attack view stamp. Null until the clock syncs. */
  let lastRenderTimeMs: number | null = null;

  const sendCmd = (command: Command) => {
    seq += 1;
    // Foot position (matching the pose stream): the server clamps it into
    // player.position, then the engine derives the eye/aim ray from it by
    // adding EYE_HEIGHT — sending eye height here would double that offset.
    // Attacks additionally carry the render-time view stamp so the server can
    // rewind melee target selection to what this player saw (bounded there).
    connection.send(
      encodeClientMessage({
        t: "cmd",
        seq,
        d: replica.state.dimension,
        cmd: command,
        pose: {
          x: qPos(replica.self.position.x),
          y: qPos(replica.self.position.y),
          z: qPos(replica.self.position.z),
          yaw: qAng(replica.self.yaw),
          pitch: qAng(replica.self.pitch)
        },
        ...(command.type === "attack" && lastRenderTimeMs !== null ? { view: Math.round(Math.max(0, lastRenderTimeMs)) } : {})
      })
    );
  };

  const session: NetworkSession = {
    // A getter, not a snapshot: dimension travel rebinds the engine.
    get engine() {
      return replica.engine;
    },
    playerId,
    role: welcome.role,
    subscribeChat(listener) {
      chatListeners.add(listener);
      return () => chatListeners.delete(listener);
    },
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeRoster(listener) {
      rosterListeners.add(listener);
      return () => rosterListeners.delete(listener);
    },
    roster: () => replica.roster(),
    kick(targetId) {
      if (targetId !== playerId) connection.send(encodeClientMessage({ t: "kick", targetId }));
    },
    drainEvents: () => replica.events.splice(0),
    status: () => status,
    rttMs: () => clock.rttMs(),
    playerName: (id) => replica.playerName(id),

    dispatch(command) {
      replica.engine.dispatch(command); // routeDispatch handles the local/network split
    },

    applyLook(deltaYaw, deltaPitch) {
      replica.engine.applyLook(deltaYaw, deltaPitch);
    },

    sendChat(text) {
      if (text.trim()) connection.send(encodeClientMessage({ t: "chat", text: text.slice(0, 256) }));
    },

    setSimulatedLatency: latency.set,
    simulatedLatency: latency.latencyMs,
    simulatedJitter: latency.jitterMs,

    netStats: () => ({
      rttMs: clock.rttMs(),
      jitterMs: delayCtl.jitterMs(),
      interpDelayMs: delayCtl.currentDelayMs(),
      ...traffic.rates(),
      pendingPredictions: replica.pendingPredictions()
    }),

    afterFrame(nowMs) {
      traffic.roll(nowMs);
      const open = connection.isOpen();
      replica.settlePredictions(performance.now(), clock.rttMs(), open && status === "online");
      // Pose stream at tick rate — but NOT while a travel swap awaits its
      // worldSync: the fresh replica seated `self` at a generic spawn, and
      // streaming that transient position can walk the server player out of
      // the arrival portal (clearing the latch — an idle player then re-dwells
      // and ping-pongs between dimensions).
      if (open && !replica.awaitingArrival && nowMs - lastPoseSentMs >= TICK_SECONDS * 1000) {
        lastPoseSentMs = nowMs;
        seq += 1;
        connection.send(
          encodeClientMessage({
            t: "pose",
            seq,
            d: replica.state.dimension,
            x: qPos(replica.self.position.x),
            y: qPos(replica.self.position.y),
            z: qPos(replica.self.position.z),
            yaw: qAng(replica.self.yaw),
            pitch: qAng(replica.self.pitch),
            onGround: replica.self.onGround,
            move: replica.self.input.move,
            mineHeld: replica.self.input.mineHeld
          })
        );
      }
      if (open && nowMs - lastPingMs >= PING_INTERVAL_MS) {
        lastPingMs = nowMs;
        connection.send(encodeClientMessage({ t: "ping", id: seq, tMs: nowMs }));
      }
      // Interpolation: remote entities render in the past, far enough to
      // absorb the measured arrival jitter (adaptive, slewed — no warping).
      const renderTime = (clock.ready() ? clock.estimatedServerTimeMs(nowMs) : serverTickTimeMs) - delayCtl.effectiveDelayMs(nowMs);
      // The view stamp for lag compensation: a click lands between frames, so
      // the mobs on screen are the ones THIS sample time drew. Only trusted
      // once the clock is synced — until then attacks go out unstamped.
      if (clock.ready()) lastRenderTimeMs = renderTime;
      replica.sample(renderTime);
    },

    dispose: connection.dispose
  };
  return session;
}
