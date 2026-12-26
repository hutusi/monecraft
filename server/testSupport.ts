import { connectNetworkSession, type NetworkSession } from "@/lib/net/NetworkSession";
import { PROTOCOL_VERSION, readClientMessage } from "@/lib/net/protocol";
import type { TicketClaims } from "@/lib/net/tickets";
import type { AttributedGameEvent, PlayerState } from "@/lib/game/engine/state";
import { createMemoryPersistence } from "./persistence";
import { Room, type ClientSink } from "./room";

/**
 * Test-only: real client sessions joined to a real room, with nothing faked but
 * the socket between them. room.test.ts scripts the client and
 * NetworkSession.test.ts scripts the server, so each checks its half against
 * what its author believes the other does. This is for what only shows with both.
 *
 * Not a .test.ts file (bun test would collect it); imported by tests only.
 */

/**
 * Boots in a tenth of the time the real 512x512 takes. Too small for land: players
 * stand on the bedrock, and a test puts down the blocks it needs.
 */
export const SMALL_WORLD = { x: 64, y: 150, z: 64 };

export function claimsFor(id: string, wid: string, role: "owner" | "member" = "member"): TicketClaims {
  return { sub: id, wid, name: id.toUpperCase(), skinId: null, role, pv: PROTOCOL_VERSION, iat: 0, exp: 9999999999 };
}

/** Advances the room by hand: tests own the clock. */
export function tickRoom(room: Room, ticks = 1): void {
  for (let i = 0; i < ticks; i += 1) (room as unknown as { tick(dt: number): void }).tick(0.05);
}

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Frames in flight: each lands in order and on a turn of its own, as they do off
 * a network. Two in one turn would run the second before whatever awaited the
 * first, which no real socket does.
 */
function createWire() {
  let last: Promise<unknown> = Promise.resolve();
  let inFlight = 0;
  return {
    later(deliver: () => void): void {
      inFlight += 1;
      last = last
        .then(nextTurn)
        .then(deliver)
        .finally(() => (inFlight -= 1));
    },
    /** Until nothing is in flight, plus the turns it takes to unzip a world sync. */
    async settle(): Promise<void> {
      for (let quiet = 0; quiet < 3; quiet += 1) {
        if (inFlight > 0) quiet = 0;
        await nextTurn();
      }
    }
  };
}

/** One end of a socket whose other end is a room. */
function socketInto(room: Room, claims: TicketClaims, later: (deliver: () => void) => void, backlog: () => number): WebSocket {
  let readyState = 0;
  const socket = {
    binaryType: "blob",
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onclose: null as ((event: { code: number; reason: string }) => void) | null,
    onerror: null as (() => void) | null,
    get readyState() {
      return readyState;
    },
    send(data: string) {
      later(() => {
        const message = readClientMessage(JSON.parse(data));
        if (!message) return; // off-spec: the real server drops it too
        if (message.t === "hello") void room.join(claims, sink);
        else void room.handleMessage(claims.sub, message);
      });
    },
    close() {
      readyState = 3;
      room.leave(claims.sub, sink);
    }
  };
  const sink: ClientSink = {
    send(data) {
      const frame = typeof data === "string" ? data : data.slice().buffer;
      later(() => socket.onmessage?.({ data: frame }));
    },
    close(code, reason = "") {
      readyState = 3;
      later(() => socket.onclose?.({ code, reason }));
    },
    bufferedAmount: backlog
  };
  later(() => {
    readyState = 1;
    socket.onopen?.();
  });
  return socket as unknown as WebSocket;
}

export type OnlinePlayer = {
  id: string;
  session: NetworkSession;
  /** This player as their own screen has them. */
  readonly here: PlayerState;
  /** The same player as the server has them. */
  readonly there: PlayerState;
  /** Set it, and the server finds this player's line too full to send them its ticks. */
  lineFull: boolean;
};

export type OnlineRoom = {
  /** The room as it is now: a restart replaces it. */
  readonly room: Room;
  join(id: string, role?: "owner" | "member"): Promise<OnlinePlayer>;
  /** Lets everything in flight land, runs one tick, and lets that land too. */
  exchange(ticks?: number): Promise<void>;
  /** A deploy: the server saves and goes, a new one starts from that save, and everyone's session finds its way back. */
  restart(): Promise<void>;
  close(): void;
};

export async function openOnlineRoom({ worldId = "w1", hardcore = false } = {}): Promise<OnlineRoom> {
  const persistence = createMemoryPersistence();
  const boot = async () => {
    const booted = new Room({ ...(await persistence.loadWorld(worldId))!, hardcore }, persistence, () => 0, { worldSize: SMALL_WORLD });
    booted.engine.state.mobs = []; // with no land they would all start on top of the players; a test adds the ones it needs
    return booted;
  };
  let room = await boot();
  const players: OnlinePlayer[] = [];
  const { later, settle } = createWire();
  const untilOnline = async (id: string, session: NetworkSession, withinMs: number) => {
    const deadline = Date.now() + withinMs;
    while (session.status() !== "online") {
      if (Date.now() > deadline) throw new Error(`${id} never got online: ${session.status()}`);
      await settle();
    }
  };

  return {
    get room() {
      return room;
    },
    async join(id, role = "member") {
      const line = { full: false };
      const session = await connectNetworkSession(
        "ws://room",
        "ticket",
        {},
        {
          makeSocket: () => socketInto(room, claimsFor(id, worldId, role), later, () => (line.full ? 2 * 1024 * 1024 : 0)),
          reconnect: async () => ({ url: "ws://room", ticket: "ticket" }),
          worldSize: SMALL_WORLD
        }
      );
      await untilOnline(id, session, 1000);
      const player: OnlinePlayer = {
        id,
        session,
        get here() {
          return session.engine.state.player;
        },
        get there() {
          return room.engine.state.players.get(id)!;
        },
        get lineFull() {
          return line.full;
        },
        set lineFull(full) {
          line.full = full;
        }
      };
      players.push(player);
      return player;
    },
    async exchange(ticks = 1) {
      for (let i = 0; i < ticks; i += 1) {
        await settle();
        tickRoom(room);
        await settle();
      }
    },
    async restart() {
      await room.shutdown();
      room = await boot();
      await settle(); // the news that the old one is gone
      for (const { id, session } of players) await untilOnline(id, session, 5000); // the first retry waits a second
    },
    close() {
      for (const { session } of players) session.dispose();
    }
  };
}

/** Everything this player's shell would present now. */
export function drainEvents(player: OnlinePlayer): AttributedGameEvent[] {
  return [...player.session.engine.consumeEvents(), ...player.session.drainEvents()];
}
