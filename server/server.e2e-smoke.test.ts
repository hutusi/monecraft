import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { natives } from "../tests/setup";
import { PROTOCOL_VERSION } from "@/lib/net/protocol";
import { signTicket } from "@/lib/net/tickets";

/**
 * One REAL socket against the REAL server process (memory persistence): the
 * fake-sink suite covers room logic; this covers what fakes can't — Bun.serve
 * wiring, the upgrade path, the hello deadline plumbing, and binary frames on
 * an actual WebSocket.
 *
 * The shared test setup registers happy-dom, whose browser-emulating fetch/
 * WebSocket can't reach real sockets — this file uses the Bun natives the
 * setup captured before registration.
 */

const PORT = 20000 + Math.floor(Math.random() * 10000);
const SECRET = "smoke-secret";
const ADMIN = "smoke-admin";
let proc: ReturnType<typeof Bun.spawn> | null = null;

/** Spawns the real server and waits for /health to answer. */
async function startServer(port: number, env: Record<string, string>): Promise<ReturnType<typeof Bun.spawn>> {
  const spawned = Bun.spawn(["bun", "server/index.ts"], {
    cwd: import.meta.dir + "/..",
    env: { ...process.env, PORT: String(port), GAME_TICKET_SECRET: SECRET, ADMIN_TOKEN: ADMIN, ...env },
    stdout: "pipe",
    stderr: "pipe"
  });
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await natives.fetch(`http://localhost:${port}/health`);
      if (response.ok) return spawned;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  spawned.kill();
  throw new Error("game server did not come up");
}

beforeAll(async () => {
  proc = await startServer(PORT, { PERSISTENCE: "memory" });
}, 20000);

afterAll(() => {
  proc?.kill();
});

describe("game server over a real socket", () => {
  test("hello with a valid ticket → welcome + binary world sync; garbage ticket → 4000", async () => {
    const ticket = await signTicket({ sub: "smoke-1", wid: "smoke-world", name: "Smoke", skinId: null, role: "owner", pv: PROTOCOL_VERSION }, SECRET);

    const ws = new natives.WebSocket(`ws://localhost:${PORT}/ws`);
    ws.binaryType = "arraybuffer";
    const frames: Array<string | ArrayBuffer> = [];
    const welcome = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no welcome")), 15000);
      ws.onmessage = (event) => {
        frames.push(event.data as string | ArrayBuffer);
        // welcome (text) + worldSync (binary) both in → done.
        if (frames.some((f) => typeof f === "string") && frames.some((f) => typeof f !== "string")) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onopen = () => ws.send(JSON.stringify({ t: "hello", ticket, protocol: PROTOCOL_VERSION }));
    });
    await welcome;
    const text = frames.find((f) => typeof f === "string") as string;
    expect(JSON.parse(text)).toMatchObject({ t: "welcome", playerId: "smoke-1", worldId: "smoke-world" });
    const binary = frames.find((f) => typeof f !== "string") as ArrayBuffer;
    expect(binary.byteLength).toBeGreaterThan(16);
    ws.close();

    const bad = new natives.WebSocket(`ws://localhost:${PORT}/ws`);
    const closed = new Promise<number>((resolve) => {
      bad.onclose = (event) => resolve(event.code);
      bad.onopen = () => bad.send(JSON.stringify({ t: "hello", ticket: "garbage", protocol: PROTOCOL_VERSION }));
    });
    expect(await closed).toBe(4000);
  }, 30000);

  test("/health answers; /rooms requires the admin token", async () => {
    expect((await natives.fetch(`http://localhost:${PORT}/health`)).ok).toBe(true);
    expect((await natives.fetch(`http://localhost:${PORT}/rooms`)).status).toBe(403);
  });

  test("admin diagnostics + replay log are token-gated and report the joined room", async () => {
    const auth = { headers: { authorization: `Bearer ${ADMIN}` } };
    // The prior test joined "smoke-world"; it lingers loaded (idle-evict is 5 min).
    const rooms = (await (await natives.fetch(`http://localhost:${PORT}/rooms`, auth)).json()) as { rooms: Array<{ worldId: string; kbOutPerSec: number }> };
    expect(rooms.rooms.some((r) => r.worldId === "smoke-world")).toBe(true);

    expect((await natives.fetch(`http://localhost:${PORT}/rooms/smoke-world/log`)).status).toBe(403); // no token
    const dump = (await (await natives.fetch(`http://localhost:${PORT}/rooms/smoke-world/log`, auth)).json()) as {
      worldId: string;
      seed: number;
      entries: unknown[];
    };
    expect(dump.worldId).toBe("smoke-world");
    expect(dump.seed).toBeGreaterThan(0);

    expect((await natives.fetch(`http://localhost:${PORT}/rooms/does-not-exist/log`, auth)).status).toBe(404);
  });

  // Runs after the first test on purpose: the room must be warm, or the join is
  // still loading the world when the socket goes and never gets as far as a seat.
  test("sockets that vanish right after hello leave nobody seated", async () => {
    const join = async (id: string) => {
      const ticket = await signTicket({ sub: id, wid: "smoke-world", name: id, skinId: null, role: "member", pv: PROTOCOL_VERSION }, SECRET);
      const ws = new natives.WebSocket(`ws://localhost:${PORT}/ws`);
      await new Promise<void>((resolve) => {
        ws.onclose = () => resolve();
        ws.onopen = () => {
          ws.send(JSON.stringify({ t: "hello", ticket, protocol: PROTOCOL_VERSION }));
          ws.close();
        };
      });
    };
    await Promise.all(["ghost-1", "ghost-2", "ghost-3"].map(join));
    const seated = async () => {
      const auth = { headers: { authorization: `Bearer ${ADMIN}` } };
      const { rooms } = (await (await natives.fetch(`http://localhost:${PORT}/rooms`, auth)).json()) as { rooms: Array<{ worldId: string; players: number }> };
      return rooms.find((room) => room.worldId === "smoke-world")!.players;
    };
    await Bun.sleep(500); // every join has either finished or been abandoned by now
    expect(await seated()).toBe(0);
  }, 15000);
});

describe("game server with its database down", () => {
  // The query's rejection used to go unhandled, which exits the process — and
  // with it every world being played.
  test("a join is told to retry, and the process survives it", async () => {
    const port = PORT + 1;
    // Port 1 refuses connections immediately.
    const server = await startServer(port, { PERSISTENCE: "postgres", DATABASE_URL: "postgres://nobody:none@127.0.0.1:1/none" });
    try {
      const ticket = await signTicket({ sub: "p", wid: "w", name: "P", skinId: null, role: "owner", pv: PROTOCOL_VERSION }, SECRET);
      const ws = new natives.WebSocket(`ws://localhost:${port}/ws`);
      const code = await new Promise<number>((resolve) => {
        ws.onclose = (event) => resolve(event.code);
        ws.onopen = () => ws.send(JSON.stringify({ t: "hello", ticket, protocol: PROTOCOL_VERSION }));
      });
      expect(code).toBe(1011);
      expect((await natives.fetch(`http://localhost:${port}/health`)).ok).toBe(true);
      expect(server.exitCode).toBeNull();
    } finally {
      server.kill();
    }
  }, 40000);
});
