import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as THREE from "three";
import { PROTOCOL_VERSION, type ServerMessage, type WorldSync } from "@/lib/net/protocol";
import { gunzipWorldSync } from "@/lib/net/codec";
import { restoreVehicle } from "@/lib/game/engine/systems/vehicles";
import type { TicketClaims } from "@/lib/net/tickets";
import { FACTION_BY_KIND } from "@/lib/game/mobs";
import type { MobState } from "@/lib/game/engine/state";
import { createMemoryPersistence, parseSaveBlob } from "./persistence";
import { MELEE_REWIND_MAX_TICKS } from "./mobHistory";
import { pushMob } from "@/lib/game/engine/systems/spawnDirector";
import { DimensionShard } from "./dimensionShard";
import { Room, type ClientSink } from "./room";

/**
 * The room's contracts, exercised through fake sockets against the in-memory
 * persistence — every joined client is a scripted sink, every tick is driven
 * by hand (no real timers), and the engine is real, on a smaller world than
 * players get (see WORLD).
 */

// Every test boots a world or two, which a busy machine can take far longer over
// than the default 5 seconds.
setDefaultTimeout(60_000);

/** Room for every coordinate used below, at a sixteenth of the terrain a real room generates. */
const WORLD = { x: 128, y: 150, z: 128 };

type Frame = { kind: "text"; message: ServerMessage } | { kind: "binary"; sync: Promise<WorldSync | null> } | { kind: "close"; code: number };

function fakeSink(): ClientSink & { frames: Frame[]; messagesOf<T extends ServerMessage["t"]>(t: T): Array<Extract<ServerMessage, { t: T }>> } {
  const frames: Frame[] = [];
  return {
    frames,
    send(data) {
      if (typeof data === "string") frames.push({ kind: "text", message: JSON.parse(data) as ServerMessage });
      else frames.push({ kind: "binary", sync: gunzipWorldSync(data) });
    },
    close(code) {
      frames.push({ kind: "close", code });
    },
    bufferedAmount: () => 0,
    messagesOf<T extends ServerMessage["t"]>(t: T) {
      return frames
        .filter((f): f is Extract<Frame, { kind: "text" }> => f.kind === "text")
        .map((f) => f.message)
        .filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);
    }
  };
}

function claimsFor(id: string, wid: string, role: "owner" | "member" = "member"): TicketClaims {
  return { sub: id, wid, name: id.toUpperCase(), skinId: null, role, pv: PROTOCOL_VERSION, iat: 0, exp: 9999999999 };
}

/** Which of the server's block changes a client is missing, once it has applied its frames in order. */
async function missingChanges(sink: ReturnType<typeof fakeSink>, engine: Room["engine"]): Promise<Array<[number, number]>> {
  let held = new Map<number, number>();
  for (const frame of sink.frames) {
    if (frame.kind === "binary") held = new Map((await frame.sync)!.changes);
    else if (frame.kind === "text" && frame.message.t === "tick") for (const [idx, block] of frame.message.blocks ?? []) held.set(idx, block);
  }
  return engine.state.blockChanges.changes().filter(([idx, block]) => held.get(idx) !== block);
}

const move = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, crouch: false };

async function makeRoom(worldId = "w1") {
  const persistence = createMemoryPersistence();
  const record = await persistence.loadWorld(worldId);
  const room = new Room(record!, persistence, () => 0, { worldSize: WORLD });
  // With this little ground, a new world's hostiles can start within reach of a player and hit them mid-test.
  room.engine.state.mobs = room.engine.state.mobs.filter((mob) => !mob.hostile);
  return { room, persistence };
}

describe("a client that falls behind for a moment", () => {
  test("still learns of a raft placed and an arrow gone while its positions were left out", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    let buffered = 0;
    a.bufferedAmount = () => buffered;
    await room.join(claimsFor("alice", "w1"), a);
    const { state } = room.engine;
    const roomTick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);
    state.projectiles.push({
      id: 99,
      position: new THREE.Vector3(5, 100, 5),
      velocity: new THREE.Vector3(8, 0, 0),
      yaw: 0
    } as (typeof state.projectiles)[number]);
    roomTick();
    expect(a.messagesOf("tick").at(-1)?.prj).toHaveLength(1);

    buffered = 512 * 1024; // past the point where positions are left out, short of missing whole frames
    restoreVehicle(state, "raft", 10, 41, 12, 0);
    state.projectiles.length = 0;
    roomTick();
    expect(a.messagesOf("tick").at(-1)?.vp).toBeUndefined();

    buffered = 0;
    roomTick();
    expect(
      a
        .messagesOf("tick")
        .at(-1)
        ?.vp?.map((pose) => pose.id)
    ).toEqual([state.vehicles[0].id]);
    expect(a.messagesOf("tick").at(-1)?.prj).toEqual([]); // absence is what removes the arrow
    roomTick();
    expect(a.messagesOf("tick").at(-1)?.vp).toBeUndefined(); // once is enough
  });
});

describe("room lifecycle", () => {
  test("join → welcome + gzipped world sync; a second join is announced to the first", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    expect(await room.join(claimsFor("alice", "w1", "owner"), a)).toBe(true);

    const welcome = a.messagesOf("welcome")[0];
    expect(welcome).toMatchObject({ protocol: PROTOCOL_VERSION, playerId: "alice", worldId: "w1", role: "owner" });
    expect(welcome.seed).toBeGreaterThan(0);

    const binary = a.frames.find((f) => f.kind === "binary");
    expect(binary).toBeTruthy();
    const sync = await (binary as Extract<Frame, { kind: "binary" }>).sync;
    expect(sync).toMatchObject({ t: "worldSync" });
    expect(Array.isArray(sync!.changes)).toBe(true);

    const b = fakeSink();
    await room.join(claimsFor("bob", "w1"), b);
    expect(a.messagesOf("playerJoined")[0]?.player.id).toBe("bob");
    expect(room.playerCount()).toBe(2);
  });

  // Seating, sync and announcement are one step: a close can only come after it.
  test("a player whose socket closes right behind the join is not left seated", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    const b = fakeSink();
    const joining = room.join(claimsFor("bob", "w1"), b);
    room.leave("bob", b); // what the socket's close handler does
    expect(await joining).toBe(true);
    expect(room.playerCount()).toBe(1);
    expect(a.messagesOf("playerJoined")).toHaveLength(1);
    expect(a.messagesOf("playerLeft")).toHaveLength(1);
  });

  test("a 9th join is refused with ROOM_FULL", async () => {
    const { room } = await makeRoom();
    for (let i = 0; i < 8; i += 1) expect(await room.join(claimsFor(`p${i}`, "w1"), fakeSink())).toBe(true);
    const ninth = fakeSink();
    expect(await room.join(claimsFor("p9", "w1"), ninth)).toBe(false);
    expect(ninth.frames.find((f) => f.kind === "close")).toMatchObject({ code: 4002 });
  });

  test("block edits propagate: one player's placeBlock reaches the other as a tick event", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    await room.join(claimsFor("bob", "w1"), b);
    // Aim alice straight down at the block underfoot and give her a mined-out
    // path… simpler: force a block change through the engine's own dispatch
    // (the same door a cmd message takes) and let the tick broadcast it.
    const alice = room.engine.state.players.get("alice")!;
    alice.inventory = [...alice.inventory];
    room.engine.state.blockChanges.set(5, 5, 5, 1);
    (room.engine as unknown as { emit: (e: unknown) => void }).emit({ type: "blockPlaced", blockId: 1, x: 5, y: 5, z: 5 });
    (room as unknown as { tick(dt: number): void }).tick(0.05);

    const tickB = b.messagesOf("tick").at(-1);
    expect(tickB?.ev.some((e) => e.type === "blockPlaced" && e.x === 5)).toBe(true);
    // …and bob's tick carries alice's pose, not his own.
    expect(tickB?.pp.some((p) => p.id === "alice")).toBe(true);
    expect(tickB?.pp.some((p) => p.id === "bob")).toBe(false);
    // Wire poses are quantized (re-quantizing is a no-op).
    for (const p of tickB!.pp) {
      expect(p.x).toBe(Math.round(p.x * 100) / 100);
      expect(p.yaw).toBe(Math.round(p.yaw * 1000) / 1000);
    }
  });

  // A tick takes the block changes off the engine before it sends them, and no
  // later one repeats them: whoever it skips has to be caught up.
  test("a client skipped while its connection is clogged is caught up on what it missed", async () => {
    const { room } = await makeRoom("w-clogged");
    const tick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);
    const a = fakeSink();
    await room.join(claimsFor("alice", "w-clogged", "owner"), a);
    a.bufferedAmount = () => 2 * 1024 * 1024;
    room.engine.state.blockChanges.set(10, 140, 10, 1);
    const sent = a.frames.length;
    tick();
    expect(a.frames).toHaveLength(sent);
    a.bufferedAmount = () => 0;
    tick();
    expect(await missingChanges(a, room.engine)).toEqual([]);
    expect(a.messagesOf("tick").at(-1)?.self?.hearts).toBeDefined(); // the whole self-delta along with it
    a.frames.length = 0;
    tick();
    expect(a.frames.some((f) => f.kind === "binary")).toBe(false); // once
  });

  test("block changes from a tick that fails half-way still reach everyone", async () => {
    const { room } = await makeRoom("w-halfway");
    const inner = room as unknown as { guardedTick(dt: number, onFault: () => void): void };
    const sinks = [fakeSink(), fakeSink()];
    await room.join(claimsFor("alice", "w-halfway", "owner"), sinks[0]);
    await room.join(claimsFor("bob", "w-halfway"), sinks[1]);
    const collect = spyOn(DimensionShard.prototype as unknown as { movedVehicles(): unknown }, "movedVehicles").mockImplementationOnce(() => {
      throw new Error("after the changes were taken");
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      room.engine.state.blockChanges.set(10, 140, 10, 1);
      inner.guardedTick(0.05, () => {});
      expect(logged).toHaveBeenCalledTimes(1);
      inner.guardedTick(0.05, () => {});
      for (const sink of sinks) expect(await missingChanges(sink, room.engine)).toEqual([]);
    } finally {
      collect.mockRestore();
      logged.mockRestore();
    }
  });

  test("while ticks fail nothing is saved, not even by a shutdown; the first good one ends that", async () => {
    const { room, persistence } = await makeRoom("w-doubt");
    const tick = () => (room as unknown as { guardedTick(dt: number, onFault: () => void): void }).guardedTick(0.05, () => {});
    const { blockChanges } = room.engine.state;
    const cell = (x: number) => room.engine.state.world.index(x, 140, 10);
    const stored = async () => (await parseSaveBlob(persistence.blobs.get("w-doubt")!)).changes.map(([idx]) => idx);
    const store = persistence.storeWorld.bind(persistence);
    let release = () => {};
    persistence.storeWorld = async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return store(...args);
    };
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      blockChanges.set(10, 140, 10, 1);
      void room.persist().catch(() => {});
      const queued = room.persist(); // owed once the first lands
      const step = room.engine.step.bind(room.engine);
      const failing = () => {
        blockChanges.set(11, 140, 10, 1); // half of a change…
        throw new Error("poisoned state"); // …and never the other half
      };
      room.engine.step = failing;
      for (let i = 0; i < 3; i += 1) tick(); // far from the 20 that retire a room
      persistence.storeWorld = store;
      release();
      await expect(queued).rejects.toThrow("simulation is failing"); // told, not left to believe it was saved
      expect(await stored()).toEqual([cell(10)]);

      room.engine.step = step;
      tick();
      await Bun.sleep(5);
      expect(await stored()).toEqual([cell(10), cell(11)]); // the refused store was made up for

      room.engine.step = failing;
      tick();
      blockChanges.set(12, 140, 10, 1);
      await expect(room.shutdown()).rejects.toThrow("simulation is failing");
      expect(await stored()).toEqual([cell(10), cell(11)]);
    } finally {
      logged.mockRestore();
    }
  });

  test("a world where every other tick fails still gets saved, on the interval and at shutdown", async () => {
    const { room, persistence } = await makeRoom("w-limping");
    const inner = room as unknown as { tickCount: number; guardedTick(dt: number, onFault: () => void): void };
    const tick = () => inner.guardedTick(0.05, () => {});
    let stores = 0;
    const store = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = (...args) => {
      stores += 1;
      return store(...args);
    };
    const step = room.engine.step.bind(room.engine);
    let calls = 0;
    room.engine.step = (dt) => {
      calls += 1;
      if (calls % 2 === 1) throw new Error("hiccup");
      step(dt);
    };
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      await room.join(claimsFor("alice", "w-limping"), fakeSink());
      inner.tickCount = 20 * 60 - 2;
      tick(); // fails, right before…
      tick(); // …the interval one
      await Bun.sleep(5);
      expect(stores).toBe(1);

      tick(); // fails, and then the server is told to stop
      await room.shutdown();
      expect(stores).toBeGreaterThan(1);
      expect((await parseSaveBlob(persistence.blobs.get("w-limping")!)).players.map((player) => player.id)).toEqual(["alice"]);
    } finally {
      logged.mockRestore();
    }
  });

  test.each([
    ["exactly the autosave ticks", (tick: number) => tick % 1200 === 0],
    ["every even tick", (tick: number) => tick % 2 === 0],
    ["every odd tick", (tick: number) => tick % 2 === 1]
  ])(
    "autosaves survive failures on %s",
    async (_name, fails) => {
      const { room, persistence } = await makeRoom("w-pattern");
      const inner = room as unknown as { tickCount: number; guardedTick(dt: number, onFault: () => void): void };
      let stores = 0;
      persistence.storeWorld = async () => void (stores += 1);
      room.engine.step = () => {
        if (fails(inner.tickCount)) throw new Error("hiccup");
      };
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        await room.join(claimsFor("alice", "w-pattern"), fakeSink());
        for (const interval of [1200, 2400]) {
          inner.tickCount = interval - 3;
          for (let i = 0; i < 6; i += 1) inner.guardedTick(0.05, () => {});
          await Bun.sleep(5);
          expect(stores).toBe(interval / 1200); // once each, however it had to wait
        }
      } finally {
        logged.mockRestore();
      }
    },
    120_000
  );

  test("tick events carry the acting player's id (echo dedup relies on it)", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    await room.join(claimsFor("bob", "w1"), b);
    const alice = room.engine.state.players.get("alice")!;

    const pose = { x: alice.position.x, y: alice.position.y, z: alice.position.z, yaw: 0, pitch: 0 };
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "attack" }, pose });
    (room as unknown as { tick(dt: number): void }).tick(0.05);

    const swungAt = (sink: typeof a) =>
      sink
        .messagesOf("tick")
        .at(-1)
        ?.ev.find((e) => e.type === "attackSwung");
    expect(swungAt(a)?.playerId).toBe("alice");
    expect(swungAt(b)).toBeUndefined(); // her swing; on his screen it would be his arm
  });

  test("a speed-hacked pose is refused and answered with forcePose; an honest one sticks", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const alice = room.engine.state.players.get("alice")!;
    const { x, y, z } = alice.position;

    await room.handleMessage("alice", { t: "pose", d: "overworld", seq: 1, x: x + 0.4, y, z, yaw: 0.3, pitch: 0, onGround: true, move, mineHeld: false });
    expect(alice.position.x).toBeCloseTo(x + 0.4, 6);
    expect(a.messagesOf("forcePose")).toHaveLength(0);

    await room.handleMessage("alice", { t: "pose", d: "overworld", seq: 2, x: x + 90, y, z: z + 90, yaw: 0, pitch: 0, onGround: true, move, mineHeld: false });
    expect(alice.position.x).toBeCloseTo(x + 0.4, 6); // unmoved
    expect(a.messagesOf("forcePose")).toHaveLength(1);

    // Stale seq replay is silently dropped.
    await room.handleMessage("alice", { t: "pose", d: "overworld", seq: 2, x: x + 1, y, z, yaw: 0, pitch: 0, onGround: true, move, mineHeld: false });
    expect(alice.position.x).toBeCloseTo(x + 0.4, 6);
  });

  test("a first-time joiner takes the world's game mode from the ticket; a returning slice outranks it", async () => {
    const { room } = await makeRoom();
    await room.join({ ...claimsFor("alice", "w1", "owner"), gm: "creative" }, fakeSink());
    const alice = room.engine.state.players.get("alice")!;
    expect(alice.gameMode).toBe("creative");
    // The player switched modes in-game; their slice outranks the ticket on rejoin.
    alice.gameMode = "survival";
    room.leave("alice");
    await room.join({ ...claimsFor("alice", "w1", "owner"), gm: "creative" }, fakeSink());
    expect(room.engine.state.players.get("alice")!.gameMode).toBe("survival");
    // A bogus claim (or a ticket without one) falls back to survival.
    await room.join({ ...claimsFor("bob", "w1"), gm: "godmode" }, fakeSink());
    expect(room.engine.state.players.get("bob")!.gameMode).toBe("survival");
  });

  test("a pose or cmd stamped with the wrong dimension is dropped silently (travel race guard)", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const alice = room.engine.state.players.get("alice")!;
    const { x, y, z } = alice.position;

    // A frame from the world the sender "left": no movement, no forcePose fight.
    await room.handleMessage("alice", { t: "pose", d: "nether", seq: 1, x: x + 0.4, y, z, yaw: 0.3, pitch: 0, onGround: true, move, mineHeld: false });
    expect(alice.position.x).toBeCloseTo(x, 6);
    expect(a.messagesOf("forcePose")).toHaveLength(0);
    // …and a mis-stamped cmd never dispatches (no swing event).
    await room.handleMessage("alice", { t: "cmd", d: "nether", seq: 2, cmd: { type: "attack" }, pose: { x, y, z, yaw: 0, pitch: 0 } });
    (room as unknown as { tick(dt: number): void }).tick(0.05);
    expect(
      a
        .messagesOf("tick")
        .at(-1)
        ?.ev.some((e) => e.type === "attackSwung")
    ).toBe(false);
  });

  test("self-deltas ship only on change; chat is rate-limited and broadcast", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    await room.join(claimsFor("bob", "w1"), b);
    const roomTick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);

    roomTick(); // first tick: full self snapshot
    const first = a.messagesOf("tick").at(-1);
    expect(first?.self?.hearts).toBeDefined();
    roomTick(); // nothing changed → no self at all (or an empty-free tick)
    const second = a.messagesOf("tick").at(-1);
    expect(second?.self).toBeUndefined();

    const alice = room.engine.state.players.get("alice")!;
    alice.hearts = 5;
    roomTick();
    expect(a.messagesOf("tick").at(-1)?.self?.hearts).toBe(5);

    for (let i = 0; i < 5; i += 1) await room.handleMessage("alice", { t: "chat", text: `hi ${i}` });
    const bobChats = b.messagesOf("chat");
    expect(bobChats).toHaveLength(3); // 3/s budget
    expect(bobChats[0]).toMatchObject({ from: "alice", name: "ALICE" });
  });

  test("the self-delta carries advancements and event-driven stats on change; the continuous display stats stay local", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const roomTick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);
    roomTick(); // first tick: full snapshot (baseline the shadow)

    const alice = room.engine.state.players.get("alice")!;
    alice.advancements.add("take_aim");
    alice.stats.set("hostiles_killed", 2);
    roomTick();
    const t = a.messagesOf("tick").at(-1);
    expect(t?.self?.advancements).toContain("take_aim");
    expect(t?.self?.stats?.find((s) => s.id === "hostiles_killed")?.value).toBe(2);

    // play_time accrues client-side (recordTick on the replica), so it is never
    // synced — bumping it alone produces no stats delta.
    alice.stats.set("play_time", 999);
    roomTick();
    expect(
      a
        .messagesOf("tick")
        .at(-1)
        ?.self?.stats?.some((s) => s.id === "play_time")
    ).toBeFalsy();
  });

  test("vehicle and arrow poses reach other clients; the world-sync carries them; arrows prune, parked boats deadband", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    await room.join(claimsFor("bob", "w1"), b);
    const state = room.engine.state;
    restoreVehicle(state, "raft", 10, 41, 12, 1.2);
    const vehicleId = state.vehicles[0].id;
    // High and moving horizontally so the authoritative step doesn't sink it into
    // terrain before we can observe the broadcast (arrows are simulated server-side).
    state.projectiles.push({
      id: 99,
      position: new THREE.Vector3(5, 100, 5),
      velocity: new THREE.Vector3(8, 0, 0),
      yaw: 0,
      pitch: 0,
      damage: 3,
      knockback: 0,
      fromPlayer: true,
      ttl: 5
    });

    // First tick: the freshly-seeded boat (no shadow yet) and the live arrow
    // reach the already-connected client.
    const tickRoom = () => (room as unknown as { tick(dt: number): void }).tick(0.05);
    tickRoom();
    const t = b.messagesOf("tick").at(-1);
    expect(t?.vp?.some((v) => v.id === vehicleId && v.kind === "raft")).toBe(true);
    expect(t?.prj?.some((p) => p.id === 99 && p.vx === 8)).toBe(true);
    // Wire quantization holds on every pose channel (re-quantizing is a no-op).
    for (const v of t!.vp!) {
      expect(v.x).toBe(Math.round(v.x * 100) / 100);
      expect(v.yaw).toBe(Math.round(v.yaw * 1000) / 1000);
    }
    for (const p of t!.prj!) {
      expect(p.x).toBe(Math.round(p.x * 100) / 100);
      expect(p.vx).toBe(Math.round(p.vx * 100) / 100);
    }
    for (const m of t?.mp ?? []) expect(m.x).toBe(Math.round(m.x * 100) / 100);

    // A late joiner's world-sync keyframe carries both (force-emits past the deadband).
    const c = fakeSink();
    await room.join(claimsFor("carol", "w1"), c);
    const sync = await (c.frames.find((f) => f.kind === "binary") as Extract<Frame, { kind: "binary" }>).sync;
    expect(sync!.vehicles.some((v) => v.id === vehicleId && v.kind === "raft")).toBe(true);
    expect(sync!.projectiles.some((p) => p.id === 99)).toBe(true);

    // The arrow despawns: exactly one trailing empty `prj` prunes it client-side,
    // and the unmoved raft is deadbanded out (no `vp`).
    state.projectiles.length = 0;
    tickRoom();
    const t2 = b.messagesOf("tick").at(-1);
    expect(t2?.prj).toEqual([]);
    expect(t2?.vp).toBeUndefined();
    tickRoom();
    expect(b.messagesOf("tick").at(-1)?.prj).toBeUndefined(); // steady state: no arrows, no frame
  });

  test("a mounted rider's self-delta carries the server-owned position and suppresses forcePose", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const state = room.engine.state;
    restoreVehicle(state, "raft", 10, 41, 12, 0);
    const alice = state.players.get("alice")!;
    const vehicleId = state.vehicles[0].id;
    // Seat her directly (the aim flow is covered in the engine suite): what we
    // assert here is the mount transition surfacing on the wire.
    alice.mountedVehicleId = vehicleId;
    state.vehicles[0].rider = "alice";

    (room as unknown as { tick(dt: number): void }).tick(0.05);
    const first = a.messagesOf("tick").at(-1);
    expect(first?.self?.mountedVehicleId).toBe(vehicleId);
    expect(first?.self?.x).toBeCloseTo(10, 6); // syncPlayerToVehicle put her on the raft

    // A pose while mounted is ignored (position is server-owned) and must NOT be
    // answered with forcePose — that reject means "ignore the stream", not "desync".
    a.frames.length = 0;
    await room.handleMessage("alice", { t: "pose", d: "overworld", seq: 1, x: 999, y: 41, z: 999, yaw: 0, pitch: 0, onGround: true, move, mineHeld: false });
    expect(alice.position.x).toBeCloseTo(10, 6);
    expect(a.messagesOf("forcePose")).toHaveLength(0);
  });

  test("leave persists the player's slice; rejoin restores it; shutdown stores the merged world", async () => {
    const { room, persistence } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const alice = room.engine.state.players.get("alice")!;
    alice.xp = 77;
    room.leave("alice");
    expect(room.playerCount()).toBe(0);

    const again = fakeSink();
    await room.join(claimsFor("alice", "w1"), again);
    expect(room.engine.state.players.get("alice")!.xp).toBe(77);

    await room.shutdown();
    const blob = persistence.blobs.get("w1");
    expect(blob).toBeTruthy();
    const save = await parseSaveBlob(blob!);
    expect(save?.version).toBe(18);
    expect(save?.players.find((p) => p.id === "alice")?.xp).toBe(77);
  });

  test("resync answers with a fresh world sync and re-arms the full self-delta", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    (room as unknown as { tick(dt: number): void }).tick(0.05);
    a.frames.length = 0;
    await room.handleMessage("alice", { t: "resync" });
    expect(a.frames.some((f) => f.kind === "binary")).toBe(true);
    (room as unknown as { tick(dt: number): void }).tick(0.05);
    expect(a.messagesOf("tick").at(-1)?.self?.hearts).toBeDefined();
  });

  // Each resync gzips the whole shard diff, and Bun doesn't serialize a socket's
  // concurrent message handlers — so an unbudgeted spam loop stacks full-world
  // gzips against the tick loop every room shares. Budgeted like cmd/chat/attack.
  test("resync is rate-limited per second, and the budget refills at the second boundary", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const tick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);

    a.frames.length = 0;
    for (let i = 0; i < 10; i += 1) await room.handleMessage("alice", { t: "resync" });
    const firstBurst = a.frames.filter((f) => f.kind === "binary").length;
    expect(firstBurst).toBeGreaterThan(0);
    expect(firstBurst).toBeLessThanOrEqual(3); // RESYNC_PER_SECOND, not all 10

    // Cross the second boundary (budgets reset at tick % 20 === 0) → fresh allowance.
    for (let i = 0; i < 20; i += 1) tick();
    a.frames.length = 0;
    await room.handleMessage("alice", { t: "resync" });
    expect(a.frames.some((f) => f.kind === "binary")).toBe(true);
  });
});

describe("ops surface", () => {
  const eyePose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 };

  test("the command log records dispatched commands (with pose) and pose anchors", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);

    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "toggleInventory" }, pose: eyePose });
    for (let i = 0; i < 20; i += 1) (room as unknown as { tick(dt: number): void }).tick(0.05); // triggers a pose checkpoint at tick 20

    const dump = room.logDump();
    expect(dump.worldId).toBe("w1");
    expect(dump.seed).toBeGreaterThan(0);
    const commands = dump.entries.filter((e): e is Extract<typeof e, { cmd: unknown }> => "cmd" in e);
    expect(commands.some((e) => e.cmd.type === "toggleInventory")).toBe(true);
    expect(commands[0].pose).toEqual(eyePose);
    expect(dump.entries.some((e) => !("cmd" in e) && e.playerId === "alice")).toBe(true); // a pose anchor
  });

  test("the ring buffer is bounded to its configured size", async () => {
    const persistence = createMemoryPersistence();
    const record = await persistence.loadWorld("w1");
    const room = new Room(record!, persistence, () => 0, { commandLogSize: 5, worldSize: WORLD }); // tiny log
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    for (let i = 0; i < 30; i += 1)
      await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: i + 1, cmd: { type: "toggleInventory" }, pose: eyePose });
    expect(room.logDump().entries.length).toBeLessThanOrEqual(5);
  });

  test("kick ejects a live player with a fatal close and returns false for a stranger", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    await room.join(claimsFor("bob", "w1"), b);

    expect(room.kick("bob")).toBe(true);
    expect(room.playerCount()).toBe(1);
    expect(b.frames.some((f) => f.kind === "close" && f.code === 4003)).toBe(true); // CLOSE_KICKED
    expect(a.messagesOf("playerLeft").some((m) => m.id === "bob")).toBe(true);
    expect(room.kick("nobody")).toBe(false);
  });

  test("a kick MESSAGE is owner-gated: the owner ejects a member, a member's kick is ignored, self-kick is a no-op", async () => {
    const { room } = await makeRoom();
    const owner = fakeSink();
    const member = fakeSink();
    const target = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), owner);
    await room.join(claimsFor("bob", "w1", "member"), member);
    await room.join(claimsFor("carol", "w1", "member"), target);
    expect((member.messagesOf("welcome")[0] as { role: string }).role).toBe("member");

    // A member trying to kick someone is ignored (the server re-checks the ticket role).
    await room.handleMessage("bob", { t: "kick", targetId: "carol" });
    expect(room.playerCount()).toBe(3);

    // The owner can't kick themselves…
    await room.handleMessage("alice", { t: "kick", targetId: "alice" });
    expect(room.playerCount()).toBe(3);

    // …but the owner ejects carol with a fatal close.
    await room.handleMessage("alice", { t: "kick", targetId: "carol" });
    expect(room.playerCount()).toBe(2);
    expect(target.frames.some((f) => f.kind === "close" && f.code === 4003)).toBe(true); // CLOSE_KICKED
  });

  test("diagnostics report bandwidth once traffic flows", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    for (let i = 0; i < 20; i += 1) (room as unknown as { tick(dt: number): void }).tick(0.05);
    const diag = room.diagnostics();
    expect(diag.players).toBe(1);
    expect(diag.tick).toBe(20);
    expect(diag.kbOutPerSec).toBeGreaterThan(0);
    // Windowed, not lifetime: a second read with no new traffic reports ~0.
    expect(room.diagnostics().kbOutPerSec).toBe(0);
  });

  test("world-wide settings are owner-only over the wire", async () => {
    const { room } = await makeRoom();
    const owner = fakeSink();
    const member = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), owner);
    await room.join(claimsFor("bob", "w1", "member"), member);
    const pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 };

    await room.handleMessage("bob", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "setDifficulty", difficulty: "peaceful" }, pose });
    expect(room.engine.state.difficulty).not.toBe("peaceful"); // member ignored

    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "setDifficulty", difficulty: "peaceful" }, pose });
    expect(room.engine.state.difficulty).toBe("peaceful"); // owner honored
  });

  test("a member can reconnect into a full room (their own slot doesn't count against capacity)", async () => {
    const { room } = await makeRoom();
    // Fill the room to capacity (ROOM_CAPACITY = 8).
    for (let i = 0; i < 8; i += 1) expect(await room.join(claimsFor(`p${i}`, "w1"), fakeSink())).toBe(true);
    expect(room.playerCount()).toBe(8);

    // A NEW 9th player is refused…
    const stranger = fakeSink();
    expect(await room.join(claimsFor("stranger", "w1"), stranger)).toBe(false);
    expect(stranger.frames.some((f) => f.kind === "close" && f.code === 4002)).toBe(true); // CLOSE_ROOM_FULL

    // …but an already-present member reconnecting is admitted (replaces their socket).
    const reconnect = fakeSink();
    expect(await room.join(claimsFor("p3", "w1"), reconnect)).toBe(true);
    expect(room.playerCount()).toBe(8);
  });

  test("a cmd-only client can't inflate the pose clamp (lastPoseTick advances on accepted cmd poses)", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1"), a);
    const alice = room.engine.state.players.get("alice")!;
    const { x, y, z } = alice.position;
    const tickRoom = () => (room as unknown as { tick(dt: number): void }).tick(0.05);

    // Let many ticks pass WITHOUT sending poses, sending only in-place cmds so
    // each advances lastPoseTick. Then a teleport-sized cmd pose must be rejected.
    for (let i = 0; i < 40; i += 1) {
      tickRoom();
      await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: i + 1, cmd: { type: "toggleInventory" }, pose: { x, y, z, yaw: 0, pitch: 0 } });
    }
    a.frames.length = 0;
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 999, cmd: { type: "attack" }, pose: { x: x + 60, y, z: z + 60, yaw: 0, pitch: 0 } });
    expect(alice.position.x).toBeCloseTo(x, 3); // the jump was clamped, not admitted
  });
});

describe("melee lag compensation (view-stamped attacks)", () => {
  /** A stationary passive mob the AI won't move, burn, or aggro. */
  function pushSheep(room: Room, id: number, x: number, y: number, z: number): MobState {
    const sheep = {
      id,
      kind: "sheep",
      hostile: false,
      faction: FACTION_BY_KIND.sheep,
      targetId: null,
      retargetTimer: 0,
      hp: 50,
      position: new THREE.Vector3(x, y, z),
      direction: new THREE.Vector3(),
      yaw: 0,
      turnTimer: 9999,
      speed: 0,
      moveSpeed: 0,
      detectRange: 0,
      attackDamage: 0,
      attackCooldown: 1,
      attackTimer: 0,
      halfHeight: 0.9,
      bobSeed: 0,
      fedTimer: 0,
      ageTimer: 0
    } as unknown as MobState;
    room.engine.state.mobs.push(sheep);
    return sheep;
  }

  /**
   * One room per suite (worldgen is slow); each scenario below re-derives its
   * timing from the CURRENT tick count via ticksSoFar(), so they compose.
   * The aim pose targets the position history actually recorded (the engine
   * may settle a pinned mob during its step), which is what a real client's
   * interpolated view shows too.
   */
  async function setup() {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    const alice = room.engine.state.players.get("alice")!;
    room.engine.state.mobs = [];
    room.engine.state.dayClock = 60; // calm daytime — no hostile spawn noise
    const tick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);
    const tickCount = () => (room as unknown as { tickCount: number }).tickCount;
    const eye = () => new THREE.Vector3(alice.position.x, alice.position.y + 1.62, alice.position.z);
    /** The cmd pose whose eye ray points from alice at `target` (lookDirection inverse). */
    const poseAiming = (target: THREE.Vector3) => {
      const dir = target.clone().sub(eye()).normalize();
      return { x: alice.position.x, y: alice.position.y, z: alice.position.z, yaw: Math.atan2(-dir.x, -dir.z), pitch: Math.asin(dir.y) };
    };
    return { room, alice, tick, tickCount, eye, poseAiming };
  }

  test("a stamped attack hits where the attacker saw the mob; an unstamped one misses live", async () => {
    const { room, tick, tickCount, eye, poseAiming } = await setup();
    const front = eye().add(new THREE.Vector3(0, 0, -2));
    const sheep = pushSheep(room, 4242, front.x, front.y, front.z);

    // Five ticks with the mob pinned in front, then it "bolts" 30 blocks away.
    for (let i = 0; i < 5; i += 1) {
      sheep.position.set(front.x, front.y, front.z);
      tick();
    }
    const seenAt = tickCount(); // the last tick recorded with the mob in front
    const seen = sheep.position.clone(); // wherever the engine settled it — what history holds
    for (let i = 0; i < 3; i += 1) {
      sheep.position.set(front.x + 30, front.y, front.z + 30);
      tick();
    }

    const pose = poseAiming(seen);
    // Unstamped: judged at the live (far) position — a whiff.
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "attack" }, pose });
    expect(sheep.hp).toBe(50);

    // Stamped with the tick alice was rendering: judged where she SAW it.
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 2, cmd: { type: "attack" }, pose, view: seenAt * 50 });
    expect(sheep.hp).toBeLessThan(50);
  });

  test("stale and future view stamps clamp to live behavior", async () => {
    const { room, tick, tickCount, eye, poseAiming } = await setup();
    const front = eye().add(new THREE.Vector3(0, 0, -2));
    const sheep = pushSheep(room, 4243, front.x, front.y, front.z);

    for (let i = 0; i < 3; i += 1) {
      sheep.position.set(front.x, front.y, front.z);
      tick();
    }
    const seenAt = tickCount();
    const seen = sheep.position.clone();
    // Far away for longer than the whole rewind window (18 ticks + slack).
    for (let i = 0; i < MELEE_REWIND_MAX_TICKS + 8; i += 1) {
      sheep.position.set(front.x + 30, front.y, front.z + 30);
      tick();
    }

    const pose = poseAiming(seen);
    // The in-front tick is beyond the clamp: floored inside the far window → miss.
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "attack" }, pose, view: seenAt * 50 });
    expect(sheep.hp).toBe(50);
    // A future stamp clamps to the current tick → plain live selection → miss.
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 2, cmd: { type: "attack" }, pose, view: (tickCount() + 100) * 50 });
    expect(sheep.hp).toBe(50);
  });

  test("a mob with no history at the viewed tick falls back to its live position", async () => {
    const { room, tick, tickCount, eye, poseAiming } = await setup();
    const viewTick = tickCount() + 2;
    for (let i = 0; i < 5; i += 1) tick(); // history exists, but without this mob…
    const front = eye().add(new THREE.Vector3(0, 0, -2));
    const sheep = pushSheep(room, 4244, front.x, front.y, front.z);
    sheep.position.set(front.x, front.y, front.z);
    tick(); // …which only enters history now
    const live = sheep.position.clone();

    // The stamp predates the mob's existence: selection falls back to live → hit.
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "attack" }, pose: poseAiming(live), view: viewTick * 50 });
    expect(sheep.hp).toBeLessThan(50);
  });

  test("attack commands are budgeted per second; the budget refills at the boundary", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    const alice = room.engine.state.players.get("alice")!;
    const pose = { x: alice.position.x, y: alice.position.y, z: alice.position.z, yaw: 0, pitch: 0 };
    const tick = () => (room as unknown as { tick(dt: number): void }).tick(0.05);

    // A 20-attack burst inside one second: only 12 swings make it through.
    for (let i = 0; i < 20; i += 1) await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: i + 1, cmd: { type: "attack" }, pose });
    tick();
    const swings = a
      .messagesOf("tick")
      .at(-1)
      ?.ev.filter((e) => e.type === "attackSwung").length;
    expect(swings).toBe(12);

    // Cross a second boundary (budgets reset every 20th tick) and swing again.
    for (let i = 0; i < 20; i += 1) tick();
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 99, cmd: { type: "attack" }, pose });
    tick();
    expect(
      a
        .messagesOf("tick")
        .at(-1)
        ?.ev.filter((e) => e.type === "attackSwung").length
    ).toBe(1);
  });

  test("a view stamp on a non-attack command is inert", async () => {
    const { room, alice, tick } = await setup();
    tick();
    const pose = { x: alice.position.x, y: alice.position.y, z: alice.position.z, yaw: 0, pitch: 0 };
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "selectSlot", index: 4 }, pose, view: 50 });
    expect(alice.selectedSlot).toBe(4);
  });
});

describe("dimension shards (the nether online)", () => {
  type ShardMap = Map<
    string,
    {
      dimension: string;
      engine: {
        state: import("@/lib/game/engine/state").GameState;
        ensureArrival(a: { x: number; y: number; z: number }): { x: number; y: number; z: number };
      };
    }
  >;
  const shardsOf = (room: Room) => (room as unknown as { shards: { byDimension: ShardMap } }).shards.byDimension;
  const tickOf = (room: Room) => () => (room as unknown as { tick(dt: number): void }).tick(0.05);

  /** Walks a joined player into a lit overworld portal and dwells until the handoff fires. */
  function dwellThroughPortal(room: Room, playerId: string, portalCell: { x: number; y: number; z: number }, tick: () => void): void {
    const player = shardsOf(room).get("overworld")!.engine.state.players.get(playerId)!;
    player.position.set(portalCell.x + 0.5, portalCell.y, portalCell.z + 0.5);
    for (let i = 0; i < 70 && shardsOf(room).get("overworld")!.engine.state.players.has(playerId); i += 1) tick();
  }

  const guardedTickOf = (room: Room) => () =>
    (room as unknown as { guardedTick(dt: number, onFault: () => void): void }).guardedTick(0.05, () => {
      throw new Error("the room was given up on");
    });
  const savedPlayer = async (persistence: ReturnType<typeof createMemoryPersistence>, worldId: string, id: string) =>
    (await parseSaveBlob(persistence.blobs.get(worldId)!)).players.filter((player) => player.id === id);

  // The handoff takes the player out of one engine and seats them in another.
  // Whatever fails in between, they must be somewhere a save will find them.
  test.each(["boot", "ensureArrival", "addPlayer"] as const)(
    "a trip that fails at %s costs the traveler nothing",
    async (failing) => {
      const worldId = `w-trip-${failing}`;
      const { room, persistence } = await makeRoom(worldId);
      const alice = fakeSink();
      const bob = fakeSink();
      await room.join(claimsFor("alice", worldId, "owner"), alice);
      await room.join(claimsFor("bob", worldId), bob);
      room.engine.state.difficulty = "peaceful";
      room.engine.state.players.get("alice")!.xp = 4242;
      const inner = room as unknown as { failedTicks: number; shards: { make(dimension: string, engine: object): unknown } };
      const make = inner.shards.make.bind(inner.shards);
      let failures = 0;
      const fail = () => {
        failures += 1;
        throw new Error("no nether today");
      };
      inner.shards.make = (dimension, engine) => {
        inner.shards.make = make; // once
        if (failing === "boot") return fail();
        const methods = engine as Record<string, unknown>;
        methods[failing] = () => {
          delete methods[failing]; // back to the real one
          fail();
        };
        return make(dimension, engine);
      };
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const tick = guardedTickOf(room);
        const portal = room.engine.ensureArrival({ x: 100, y: 40, z: 100 });
        room.engine.state.players.get("alice")!.position.set(portal.x + 0.5, portal.y, portal.z + 0.5);
        let ticks = 0;
        for (; ticks < 70 && failures === 0; ticks += 1) tick();
        expect(failures).toBe(1);
        expect(inner.failedTicks).toBe(0); // one player's trip, not everyone's tick
        expect(bob.messagesOf("tick")).toHaveLength(ticks);

        tick();
        await room.persist();
        expect(await savedPlayer(persistence, worldId, "alice")).toMatchObject([{ xp: 4242 }]);

        const closed = alice.frames.some((f) => f.kind === "close" && f.code === 1011);
        if (failing === "addPlayer") {
          expect(closed).toBe(true); // already taken out: the client's own retry seats them again
          expect(await room.join(claimsFor("alice", worldId, "owner"), fakeSink())).toBe(true);
        } else expect(closed).toBe(false);
        const player = room.engine.state.players.get("alice")!;
        expect(player.xp).toBe(4242);
        expect(player.stats.get("nether_entered")).toBeUndefined(); // not a trip until they get there
        expect(player.advancements.has("hot_tourist")).toBe(false);

        // Out of the portal and in again: this time it works.
        player.position.set(portal.x + 5.5, portal.y + 20, portal.z + 5.5);
        tick();
        dwellThroughPortal(room, "alice", portal, tick);
        const there = shardsOf(room).get("nether")!.engine.state.players.get("alice")!;
        expect(there.xp).toBe(4242);
        expect(there.stats.get("nether_entered")).toBe(1);
        expect(there.advancements.has("hot_tourist")).toBe(true);
        await room.persist();
        expect(await savedPlayer(persistence, worldId, "alice")).toMatchObject([{ xp: 4242, dimension: "nether" }]);
      } finally {
        logged.mockRestore();
      }
    },
    120_000
  );

  // Booting the nether stalls the server, so several ticks then run back to back,
  // before anything that waits for a promise gets a turn.
  test.each([0, 2])("two players entering different portals %p ticks apart both end up with the server's world", async (gap) => {
    const worldId = `w-pair-${gap}`;
    const { room } = await makeRoom(worldId);
    const sinks = { alice: fakeSink(), bob: fakeSink() };
    await room.join(claimsFor("alice", worldId, "owner"), sinks.alice);
    await room.join(claimsFor("bob", worldId), sinks.bob);
    room.engine.state.difficulty = "peaceful";
    const tick = tickOf(room);
    const enter = (id: string, portal: { x: number; y: number; z: number }) =>
      room.engine.state.players.get(id)!.position.set(portal.x + 0.5, portal.y, portal.z + 0.5);
    const portals = [room.engine.ensureArrival({ x: 100, y: 40, z: 100 }), room.engine.ensureArrival({ x: 160, y: 40, z: 160 })];
    enter("alice", portals[0]);
    for (let i = 0; i < gap; i += 1) tick();
    enter("bob", portals[1]);
    for (let i = 0; i < 70 && room.engine.state.players.size > 0; i += 1) tick();
    for (let i = 0; i < 3; i += 1) tick();
    await Bun.sleep(5); // whatever is still on its way
    tick();

    const nether = shardsOf(room).get("nether")!.engine as Room["engine"];
    expect([...nether.state.players.keys()].sort()).toEqual(["alice", "bob"]);
    expect(nether.state.blockChanges.changes().length).toBeGreaterThan(0);
    expect(await missingChanges(sinks.alice, nether)).toEqual([]);
    expect(await missingChanges(sinks.bob, nether)).toEqual([]);
    // The unlock is announced where they are now, or they would never see it.
    for (const [id, sink] of Object.entries(sinks)) {
      const unlocks = sink.messagesOf("tick").flatMap((m) => m.ev as Array<{ type: string; id?: string; playerId?: string }>);
      expect(unlocks.filter((e) => e.type === "advancementUnlocked" && e.id === "hot_tourist" && e.playerId === id)).toHaveLength(1);
    }
  });

  test("a traveler whose new world can't be sent is disconnected to try again there, not left without updates", async () => {
    const { room, persistence } = await makeRoom("w-nosync");
    const alice = fakeSink();
    await room.join(claimsFor("alice", "w-nosync", "owner"), alice);
    const inner = room as unknown as { failedTicks: number };
    const sync = spyOn(DimensionShard.prototype, "worldSync").mockImplementationOnce(() => {
      throw new Error("can't be packed");
    });
    dwellThroughPortal(room, "alice", room.engine.ensureArrival({ x: 100, y: 40, z: 100 }), guardedTickOf(room));
    sync.mockRestore();
    expect(alice.frames.at(-1)).toEqual({ kind: "close", code: 1011 });
    expect(inner.failedTicks).toBe(0);
    await room.persist();
    expect(await savedPlayer(persistence, "w-nosync", "alice")).toMatchObject([{ dimension: "nether" }]);
    const again = fakeSink();
    expect(await room.join(claimsFor("alice", "w-nosync", "owner"), again)).toBe(true);
    expect(again.messagesOf("welcome")[0].dimension).toBe("nether");
  });

  // A dropped connection is usually noticed by the client first: it is back
  // before the server has given up on the old socket.
  test("reconnecting in the nether before the old socket is gone resumes the same player there", async () => {
    const { room, persistence } = await makeRoom("w-back");
    await room.join(claimsFor("alice", "w-back", "owner"), fakeSink());
    room.engine.state.difficulty = "peaceful";
    room.engine.state.players.get("alice")!.xp = 4242;
    dwellThroughPortal(room, "alice", room.engine.ensureArrival({ x: 100, y: 40, z: 100 }), tickOf(room));

    const again = fakeSink();
    expect(await room.join(claimsFor("alice", "w-back", "owner"), again)).toBe(true);
    expect(again.messagesOf("welcome")[0].dimension).toBe("nether");
    expect(room.engine.state.players.has("alice")).toBe(false); // no second, empty one in the overworld
    expect(shardsOf(room).get("nether")!.engine.state.players.get("alice")!.xp).toBe(4242);
    await room.persist();
    expect(await savedPlayer(persistence, "w-back", "alice")).toMatchObject([{ xp: 4242, dimension: "nether" }]);
  });

  test("the full journey: dwell hands the player to a lazily-born nether shard; channels split; the return trip reuses the portal", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    await room.join(claimsFor("bob", "w1"), b);
    const tick = tickOf(room);
    // Peaceful keeps the journey deterministic — a nether imp knocking the
    // dweller out of the frame would make the dwell timings flaky.
    const alicePos = room.engine.state.players.get("alice")!.position;
    await room.handleMessage("alice", {
      t: "cmd",
      d: "overworld",
      seq: 1,
      cmd: { type: "setDifficulty", difficulty: "peaceful" },
      pose: { x: alicePos.x, y: alicePos.y, z: alicePos.z, yaw: 0, pitch: 0 }
    });

    // A lit overworld portal (what ignition would have produced).
    const portal = room.engine.ensureArrival({ x: 100, y: 40, z: 100 });
    expect(shardsOf(room).has("nether")).toBe(false);

    dwellThroughPortal(room, "alice", portal, tick);

    // The handoff: alice left the overworld engine and lives in the nether shard, latched.
    expect(room.engine.state.players.has("alice")).toBe(false);
    const nether = shardsOf(room).get("nether")!;
    expect(nether).toBeDefined();
    const aliceNether = nether.engine.state.players.get("alice")!;
    expect(aliceNether).toBeDefined();
    expect(aliceNether.timers.portalLatched).toBe(true);
    // She stands inside the nether-side arrival portal. Snapshot the cell —
    // position is a LIVE vector and she moves again below.
    const netherCell = { x: Math.floor(aliceNether.position.x), y: Math.floor(aliceNether.position.y), z: Math.floor(aliceNether.position.z) };
    expect(nether.engine.state.world.get(netherCell.x, netherCell.y, netherCell.z)).toBe(91); // NetherPortal

    // The traveler got dim + a nether worldSync; everyone got playerDim.
    expect(a.messagesOf("dim").at(-1)).toMatchObject({ dimension: "nether" });
    const lastSync = await (a.frames.filter((f) => f.kind === "binary").at(-1) as Extract<Frame, { kind: "binary" }>).sync;
    expect(lastSync?.dimension).toBe("nether");
    expect(lastSync?.players.find((p) => p.id === "alice")?.dim).toBe("nether");
    expect(b.messagesOf("playerDim").at(-1)).toMatchObject({ id: "alice", dimension: "nether" });

    // Channels split: bob's ticks no longer carry alice's pose, and a keyframe
    // window later each side's keyframe describes only its own dimension.
    for (let i = 0; i < 101; i += 1) tick();
    expect(
      b
        .messagesOf("tick")
        .at(-1)
        ?.pp.some((p) => p.id === "alice")
    ).toBe(false);
    const aliceKey = a.messagesOf("mobsKeyframe").at(-1)!;
    expect(aliceKey.mobs.every((m) => m.kind === "imp" || m.kind === "scorcher")).toBe(true);
    const bobKey = b.messagesOf("mobsKeyframe").at(-1)!;
    expect(bobKey.mobs.some((m) => m.kind !== "imp" && m.kind !== "scorcher")).toBe(true);

    // Bob follows through the same portal — the shard already exists.
    dwellThroughPortal(room, "bob", portal, tick);
    expect(nether.engine.state.players.has("bob")).toBe(true);
    tick();
    tick();
    expect(
      a
        .messagesOf("tick")
        .at(-1)
        ?.pp.some((p) => p.id === "bob")
    ).toBe(true);

    // The return trip: step out (unlatch), back in, dwell — and the overworld
    // arrival scan finds the ORIGINAL portal (1:1 coordinates) instead of building.
    const overworldChangesBefore = room.engine.state.blockChanges.changes().length;
    aliceNether.position.set(netherCell.x + 6.5, netherCell.y, netherCell.z + 6.5);
    tick();
    expect(aliceNether.timers.portalLatched).toBe(false);
    aliceNether.position.set(netherCell.x + 0.5, netherCell.y, netherCell.z + 0.5);
    for (let i = 0; i < 70 && nether.engine.state.players.has("alice"); i += 1) tick();
    const aliceHome = room.engine.state.players.get("alice")!;
    expect(aliceHome).toBeDefined();
    expect(a.messagesOf("dim").at(-1)).toMatchObject({ dimension: "overworld" });
    expect(room.engine.state.blockChanges.changes().length).toBe(overworldChangesBefore); // reused, not rebuilt
    const homeFeet = aliceHome.position;
    expect(room.engine.state.world.get(Math.floor(homeFeet.x), Math.floor(homeFeet.y), Math.floor(homeFeet.z))).toBe(91);
  });

  test("persistence composes both halves; leaving in the nether rejoins there", async () => {
    const { room, persistence } = await makeRoom();
    const a = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    const tick = tickOf(room);
    const portal = room.engine.ensureArrival({ x: 100, y: 40, z: 100 });
    dwellThroughPortal(room, "alice", portal, tick);
    const nether = shardsOf(room).get("nether")!;

    // A nether build persists under dimensions.nether with alice's slice stamped nether…
    nether.engine.state.blockChanges.set(20, 40, 20, 3);
    await room.persist();
    const stored = await persistence.loadWorld("w1");
    const save = stored!.save!;
    expect(save.dimensions?.nether?.changes.some(([, block]) => block === 3)).toBe(true);
    expect(save.players.find((p) => p.id === "alice")?.dimension).toBe("nether");
    // …and the overworld half still carries the departure portal's obsidian.
    expect(save.changes.length).toBeGreaterThan(0);

    // Leave in the nether → the offline slice seats the rejoin there.
    room.leave("alice");
    const a2 = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a2);
    expect(a2.messagesOf("welcome")[0]?.dimension).toBe("nether");
    expect(nether.engine.state.players.has("alice")).toBe(true);
  });

  test("an empty nether shard is persisted and dropped after the linger window, then reboots with its builds intact", async () => {
    const persistence = createMemoryPersistence();
    const record = await persistence.loadWorld("w-linger");
    let clock = 0;
    const room = new Room(record!, persistence, () => clock, { worldSize: WORLD });
    const a = fakeSink();
    await room.join(claimsFor("alice", "w-linger", "owner"), a);
    const tick = tickOf(room);
    const portal = room.engine.ensureArrival({ x: 100, y: 40, z: 100 });
    dwellThroughPortal(room, "alice", portal, tick);
    const nether = shardsOf(room).get("nether")!;
    nether.engine.state.blockChanges.set(20, 40, 20, 3);

    // Alice leaves; the shard lingers, then drops once the window passes.
    room.leave("alice");
    tick();
    expect(shardsOf(room).has("nether")).toBe(true);
    clock += 61_000;
    tick();
    expect(shardsOf(room).has("nether")).toBe(false);

    // Rejoining (slice says nether) reboots the shard from the dormant section — the build survived.
    const a2 = fakeSink();
    await room.join(claimsFor("alice", "w-linger", "owner"), a2);
    expect(a2.messagesOf("welcome")[0]?.dimension).toBe("nether");
    expect(shardsOf(room).get("nether")!.engine.state.world.get(20, 40, 20)).toBe(3);
  }, 120_000);

  test("the owner's Peaceful switch despawns hostiles in every shard", async () => {
    const { room } = await makeRoom();
    const a = fakeSink();
    const b = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), a);
    await room.join(claimsFor("bob", "w1"), b);
    const tick = tickOf(room);
    const portal = room.engine.ensureArrival({ x: 100, y: 40, z: 100 });
    dwellThroughPortal(room, "bob", portal, tick);
    const nether = shardsOf(room).get("nether")!;
    // The nether spawns hostiles on its own, but make it deterministic.
    pushMob(nether.engine.state as never, "imp", true, 30, 40, 30, () => 0.5);
    expect(nether.engine.state.mobs.some((m) => m.hostile)).toBe(true);

    const alice = room.engine.state.players.get("alice")!;
    const pose = { x: alice.position.x, y: alice.position.y, z: alice.position.z, yaw: 0, pitch: 0 };
    await room.handleMessage("alice", { t: "cmd", d: "overworld", seq: 1, cmd: { type: "setDifficulty", difficulty: "peaceful" }, pose });
    expect(room.engine.state.difficulty).toBe("peaceful");
    expect(nether.engine.state.difficulty).toBe("peaceful");
    expect(nether.engine.state.mobs.some((m) => m.hostile)).toBe(false);
  }, 120_000);

  test("a room persisted while everyone was in the nether still boots its overworld shard as the OVERWORLD", async () => {
    const persistence = createMemoryPersistence();
    const record = await persistence.loadWorld("w-boot");
    const room = new Room(record!, persistence, () => 0, { worldSize: WORLD });
    const tick = tickOf(room);
    await room.join(claimsFor("alice", "w-boot", "owner"), fakeSink());
    const portal = room.engine.ensureArrival({ x: 100, y: 40, z: 100 });
    dwellThroughPortal(room, "alice", portal, tick);
    // The ONLY player slice in the persisted save now says nether…
    await room.persist();
    const stored = await persistence.loadWorld("w-boot");
    expect(stored!.save!.players[0]?.dimension).toBe("nether");
    // …and the reboot must not let that slice pick the anchor shard's dimension.
    const reboot = new Room(stored!, persistence, () => 0, { worldSize: WORLD });
    expect(reboot.engine.state.dimension).toBe("overworld");
    // The rejoin still lands them in the nether, via the shard machinery.
    const a2 = fakeSink();
    await reboot.join(claimsFor("alice", "w-boot", "owner"), a2);
    expect(a2.messagesOf("welcome")[0]?.dimension).toBe("nether");
  }, 120_000);

  test("a replaced socket's late close cannot tear down the fresh session (leave is sink-scoped)", async () => {
    const { room } = await makeRoom();
    const oldSink = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), oldSink);
    // Reconnect: a new socket takes over; the room closes the old one.
    const newSink = fakeSink();
    await room.join(claimsFor("alice", "w1", "owner"), newSink);
    expect(oldSink.frames.some((f) => f.kind === "close")).toBe(true);

    // The old socket's close event fires late, scoped to ITS sink — a no-op.
    room.leave("alice", oldSink as never);
    expect(room.playerCount()).toBe(1);
    expect(room.engine.state.players.has("alice")).toBe(true);

    // The live socket's close still leaves normally.
    room.leave("alice", newSink as never);
    expect(room.playerCount()).toBe(0);
  });
});

/**
 * Persistence triggers and write coalescing. The room's own persist() is the
 * only thing standing between a live session and a crash, so what SETS it off
 * matters as much as what it writes.
 */
describe("room persistence", () => {
  const tickOf = (room: Room) => () => (room as unknown as { tick(dt: number): void }).tick(0.05);
  /** Jump to the tick before the persist interval, so one tick trips it. */
  const armPersistInterval = (room: Room) => {
    (room as unknown as { tickCount: number }).tickCount = 20 * 60 - 1;
  };
  const playerIn = (room: Room, id: string) =>
    (room as unknown as { shards: { byDimension: Map<string, { engine: { state: { players: Map<string, { xp: number }> } } }> } }).shards.byDimension
      .get("overworld")!
      .engine.state.players.get(id)!;

  // The dirty flag is set by five things — travel, shard evict, join, leave, and
  // block-edit events. A live session moves inventory, health, hunger, effects,
  // XP, stats, advancements and position without touching any of them, so a
  // crash used to drop every bit of it since the last block edit.
  test("an occupied room persists on the interval with no block edit in sight", async () => {
    const persistence = createMemoryPersistence();
    const room = new Room((await persistence.loadWorld("w-interval"))!, persistence, () => 0, { worldSize: WORLD });
    await room.join(claimsFor("alice", "w-interval", "owner"), fakeSink());
    await room.persist(); // join marked dirty; bank that and start clean

    playerIn(room, "alice").xp = 4242; // persisted state, zero block edits

    armPersistInterval(room);
    tickOf(room)();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const stored = await persistence.loadWorld("w-interval");
    expect(stored!.save!.players.find((p) => p.id === "alice")?.xp).toBe(4242);
  }, 120_000);

  test("an empty, clean room doesn't rewrite itself every interval", async () => {
    const persistence = createMemoryPersistence();
    const room = new Room((await persistence.loadWorld("w-idle"))!, persistence, () => 0, { worldSize: WORLD });
    await room.persist();

    let writes = 0;
    const store = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = async (...args) => {
      writes += 1;
      return store(...args);
    };

    armPersistInterval(room);
    tickOf(room)();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toBe(0); // nobody home and nothing owed
  }, 120_000);

  test("overlapping persists coalesce into one in-flight store plus one follow-up", async () => {
    const persistence = createMemoryPersistence();
    const room = new Room((await persistence.loadWorld("w-coalesce"))!, persistence, () => 0, { worldSize: WORLD });

    const started: Array<() => void> = [];
    persistence.storeWorld = () => new Promise<void>((resolve) => started.push(resolve));

    const first = room.persist();
    // Two more while the first is in flight: they owe ONE follow-up between
    // them, not two — a third would compose the same state again.
    const second = room.persist();
    const third = room.persist();
    expect(started).toHaveLength(1);

    started[0]();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toHaveLength(2); // one follow-up covering both requests

    started[1]();
    await Promise.all([first, second, third]);
    expect(started).toHaveLength(2); // and it stops there
  }, 120_000);

  // Without this, a store's success could clear a flag set by an edit that
  // landed DURING the write — swallowing it until some later block edit.
  test("a mutation during a store stays dirty", async () => {
    const persistence = createMemoryPersistence();
    const room = new Room((await persistence.loadWorld("w-midwrite"))!, persistence, () => 0, { worldSize: WORLD });
    await room.persist();

    let release: () => void = () => {};
    persistence.storeWorld = () => new Promise<void>((resolve) => (release = resolve));

    const inFlight = room.persist();
    (room as unknown as { saves: { dirty: boolean } }).saves.dirty = true; // an edit lands mid-write
    release();
    await inFlight;

    expect((room as unknown as { saves: { dirty: boolean } }).saves.dirty).toBe(true);
  }, 120_000);

  // An occupied room persists every interval, so a DB outage must not spray
  // unhandled rejections on the shared process — the tick catches it, and the
  // room stays dirty for the next retry.
  test("an interval persist that fails is caught and leaves the room dirty for retry", async () => {
    const persistence = createMemoryPersistence();
    const room = new Room((await persistence.loadWorld("w-fail"))!, persistence, () => 0, { worldSize: WORLD });
    await room.join(claimsFor("alice", "w-fail", "owner"), fakeSink());
    await room.persist(); // bank the join, start clean
    persistence.storeWorld = () => Promise.reject(new Error("db down"));

    let unhandled: unknown = null;
    const onUnhandled = (err: unknown) => (unhandled = err);
    process.on("unhandledRejection", onUnhandled);
    try {
      armPersistInterval(room);
      expect(() => tickOf(room)()).not.toThrow(); // the interval persist is fire-and-forget + caught
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled).toBeNull(); // the rejection was handled, not leaked
    expect((room as unknown as { saves: { dirty: boolean } }).saves.dirty).toBe(true); // re-marked for retry
  }, 120_000);

  // Terminal shutdown must QUIESCE before its final write — stop the ticker and
  // move live players to offline slices — so nothing mutates the room during the
  // (slow) DB round-trip. Persist-first left the room live during the write, and
  // a change made in that window (an XP gain) never reached the snapshot.
  test("terminal shutdown quiesces the room before its final persist", async () => {
    const persistence = createMemoryPersistence();
    const room = new Room((await persistence.loadWorld("w-quiesce"))!, persistence, () => 0, { worldSize: WORLD });
    await room.join(claimsFor("alice", "w-quiesce", "owner"), fakeSink());
    expect(room.playerCount()).toBe(1);

    let playersWhenWriteBegan = -1;
    const inner = persistence.storeWorld.bind(persistence);
    persistence.storeWorld = async (id, blob, version) => {
      playersWhenWriteBegan = room.playerCount(); // sampled as the final write starts
      return inner(id, blob, version);
    };

    await room.shutdown();
    // Quiesced first → no live players (and a stopped ticker) during the write,
    // so nothing can change under it. Persist-first would sample 1 here.
    expect(playersWhenWriteBegan).toBe(0);
  }, 120_000);
});
