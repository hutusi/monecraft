import { createDrizzlePersistence, createMemoryPersistence } from "./persistence";
import { RoomRegistry } from "./roomRegistry";
import { createSocketHandlers, newSocketData, type SocketData } from "./socketHandlers";

/**
 * The game server: one Bun process hosting many world rooms over WebSocket.
 * Run with `bun server/index.ts`. Environment:
 *
 *   PORT               listen port (default 8080)
 *   GAME_TICKET_SECRET shared with the web app — REQUIRED (tickets are the door)
 *   PERSISTENCE        "postgres" (default; needs DATABASE_URL) or "memory"
 *   MAX_ROOMS          concurrent worlds in this process (default 6)
 *   ADMIN_TOKEN        guards GET /rooms diagnostics (optional)
 *
 * The socket handshake: the FIRST frame must be a valid `hello` carrying a
 * live ticket (minted by the web app) and a matching protocol version, within
 * 5 seconds — anything else closes the socket with a 4xxx code
 * (server/socketHandlers.ts).
 */

const PORT = Number.parseInt(process.env.PORT ?? "8080", 10);
const SECRET = process.env.GAME_TICKET_SECRET;
const MAX_ROOMS = Number.parseInt(process.env.MAX_ROOMS ?? "6", 10);

if (!SECRET) {
  console.error("GAME_TICKET_SECRET is required (see .env.example)");
  process.exit(1);
}

const persistence = process.env.PERSISTENCE === "memory" ? createMemoryPersistence() : createDrizzlePersistence();
const registry = new RoomRegistry(persistence, MAX_ROOMS);
registry.startSweeper();

/** Built per request: a Response body can only be sent once. */
const forbidden = () => new Response("forbidden", { status: 403 });
/** Bearer-token gate shared by every /rooms* admin endpoint. Absent ADMIN_TOKEN = always denied. */
function authorized(request: Request): boolean {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
  return Boolean(process.env.ADMIN_TOKEN) && token === process.env.ADMIN_TOKEN;
}

const sockets = createSocketHandlers({ secret: SECRET, getRoom: (worldId) => registry.getOrLoad(worldId) });

const server = Bun.serve<SocketData>({
  port: PORT,
  fetch(request, bunServer) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true, rooms: registry.diagnostics().length });
    if (url.pathname === "/rooms") {
      if (!authorized(request)) return forbidden();
      return Response.json({ rooms: registry.diagnostics() });
    }
    // GET /rooms/:id/log — the replay ring buffer for offline debugging.
    const logMatch = url.pathname.match(/^\/rooms\/([^/]+)\/log$/);
    if (logMatch) {
      if (!authorized(request)) return forbidden();
      const room = registry.getExisting(decodeURIComponent(logMatch[1]));
      return room ? Response.json(room.logDump()) : new Response("no such room", { status: 404 });
    }
    // POST /rooms/:id/kick/:playerId — owner-initiated eject (via the web API's admin token).
    const kickMatch = url.pathname.match(/^\/rooms\/([^/]+)\/kick\/([^/]+)$/);
    if (kickMatch && request.method === "POST") {
      if (!authorized(request)) return forbidden();
      const room = registry.getExisting(decodeURIComponent(kickMatch[1]));
      const kicked = room?.kick(decodeURIComponent(kickMatch[2])) ?? false;
      return Response.json({ kicked });
    }
    if (url.pathname === "/ws") {
      const upgraded = bunServer.upgrade(request, { data: newSocketData() });
      if (upgraded) return undefined as unknown as Response;
      return new Response("expected a websocket", { status: 426 });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    // Tick frames are ~1–4 KB of highly repetitive JSON keys — deflate gets
    // 3–5× and browsers negotiate it automatically. Dedicated 16 KB windows:
    // ≤24 sockets (8 players × MAX_ROOMS) costs ~1 MB, trivial on the VM.
    perMessageDeflate: { compress: "16KB", decompress: true },
    open: sockets.open,
    message: sockets.message,
    close: sockets.close
  }
});

console.log(`monecraft game server on :${server.port} (${process.env.PERSISTENCE === "memory" ? "memory" : "postgres"} persistence, ≤${MAX_ROOMS} rooms)`);

// Fly sends SIGTERM on deploy/stop: drain every room (persist + close) first.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void registry.shutdownAll().then(() => process.exit(0));
  });
}
