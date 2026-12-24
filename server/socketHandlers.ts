import { decodeClientFrame } from "@/lib/net/codec";
import { UnreadableSaveError } from "@/lib/game/save";
import { CLOSE_BAD_TICKET, CLOSE_PROTOCOL_MISMATCH, CLOSE_ROOM_FULL, CLOSE_WORLD_FAULT, PROTOCOL_VERSION, type ClientMessage } from "@/lib/net/protocol";
import { verifyTicket } from "@/lib/net/tickets";
import type { ClientSink, Room } from "./room";

/**
 * One socket's life, from open to close, kept out of index.ts so it can be
 * driven by a fake socket. Two rules hold it together:
 *
 *  - A socket can close at ANY await of the join. `phase` is re-checked after
 *    each one, and the room/player/sink are recorded BEFORE the room seats the
 *    player, so a close landing mid-join always finds what it must undo. (It
 *    used to find nothing, and the player stayed seated with no socket: the room
 *    never went idle and held one of the process's few room slots.)
 *  - Nothing thrown here may escape. Every room shares this process, and an
 *    unhandled rejection exits it — one failed database query during a join
 *    took every world down.
 */

const HELLO_DEADLINE_MS = 5000;
/** "Internal error" — the client's reconnect ladder treats it as retryable. */
const CLOSE_INTERNAL_ERROR = 1011;

export type SocketData = {
  phase: "new" | "joining" | "joined" | "closed";
  helloTimer: ReturnType<typeof setTimeout> | null;
  room: Pick<Room, "join" | "leave" | "handleMessage"> | null;
  playerId: string | null;
  /** THIS socket's sink identity — scopes the leave so a replaced socket's late close can't tear down its successor. */
  sink: ClientSink | null;
};

export function newSocketData(): SocketData {
  return { phase: "new", helloTimer: null, room: null, playerId: null, sink: null };
}

/** The slice of Bun's ServerWebSocket the handlers use. */
export type GameSocket = {
  data: SocketData;
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
  getBufferedAmount(): number;
};

type HelloMessage = Extract<ClientMessage, { t: "hello" }>;

export type SocketDeps = {
  secret: string;
  /** The room for a world. Null: unknown world or no capacity. Rejects when it can't be loaded. */
  getRoom(worldId: string): Promise<SocketData["room"]>;
};

export function createSocketHandlers({ secret, getRoom }: SocketDeps) {
  const leave = ({ room, playerId, sink }: SocketData) => {
    if (!room || !playerId || !sink) return;
    try {
      room.leave(playerId, sink);
    } catch (error) {
      console.error(`leave failed (player ${playerId}):`, error);
    }
  };

  const fail = (ws: GameSocket, error: unknown) => {
    leave(ws.data);
    if (error instanceof UnreadableSaveError) {
      // Not retryable, and not a fresh world either: the room never loaded, so
      // nothing can persist over the blob.
      const reason = error.reason === "newer" ? "this world was saved by a newer server version" : "this world's save can't be read";
      ws.close(CLOSE_WORLD_FAULT, reason);
    } else ws.close(CLOSE_INTERNAL_ERROR, "server error");
  };

  // Read through a call: TypeScript would otherwise keep the phase narrowed
  // across the awaits that are exactly where it changes.
  const hasClosed = (ws: GameSocket): boolean => ws.data.phase === "closed";

  const admit = async (ws: GameSocket, hello: HelloMessage): Promise<void> => {
    ws.data.phase = "joining"; // synchronously, so a second hello can't start a second join
    if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer);
    if (hello.protocol !== PROTOCOL_VERSION) return ws.close(CLOSE_PROTOCOL_MISMATCH, `server speaks v${PROTOCOL_VERSION}`);
    const claims = await verifyTicket(hello.ticket, secret);
    if (hasClosed(ws)) return;
    if (!claims || claims.pv !== PROTOCOL_VERSION) return ws.close(CLOSE_BAD_TICKET, "invalid ticket");
    const room = await getRoom(claims.wid);
    if (hasClosed(ws)) return;
    if (!room) return ws.close(CLOSE_ROOM_FULL, "no room available");
    const sink: ClientSink = {
      send: (data) => void ws.send(data),
      close: (code, reason) => ws.close(code, reason),
      bufferedAmount: () => ws.getBufferedAmount()
    };
    Object.assign(ws.data, { room, playerId: claims.sub, sink } satisfies Partial<SocketData>);
    const seated = await room.join(claims, sink);
    if (seated && !hasClosed(ws)) ws.data.phase = "joined";
  };

  return {
    open(ws: GameSocket): void {
      ws.data.helloTimer = setTimeout(() => ws.close(CLOSE_BAD_TICKET, "no hello"), HELLO_DEADLINE_MS);
    },

    async message(ws: GameSocket, raw: unknown): Promise<void> {
      const message = decodeClientFrame(typeof raw === "string" ? raw : null);
      if (!message) return;
      const { phase, room, playerId } = ws.data;
      try {
        if (phase === "joined" && room && playerId) await room.handleMessage(playerId, message);
        // Pre-admission, only a hello gets anywhere; frames during the join drop.
        else if (phase === "new" && message.t === "hello") await admit(ws, message);
      } catch (error) {
        console.error(`socket ${phase === "new" ? "join" : message.t} failed (player ${ws.data.playerId ?? "unknown"}):`, error);
        fail(ws, error);
      }
    },

    close(ws: GameSocket): void {
      ws.data.phase = "closed";
      if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer);
      leave(ws.data);
    }
  };
}
