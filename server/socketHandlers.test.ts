import { afterEach, beforeEach, describe, expect, type Mock, mock, spyOn, test } from "bun:test";
import { UnreadableSaveError } from "@/lib/game/save";
import { CLOSE_BAD_TICKET, CLOSE_PROTOCOL_MISMATCH, CLOSE_ROOM_FULL, CLOSE_WORLD_FAULT, PROTOCOL_VERSION } from "@/lib/net/protocol";
import { signTicket } from "@/lib/net/tickets";
import { createSocketHandlers, type GameSocket, newSocketData, type SocketData } from "./socketHandlers";

/**
 * The socket lifecycle against fake sockets and fake rooms: what matters is the
 * ORDER things happen in — a close landing at each await of the join — which a
 * real socket can only hit by luck.
 */

const SECRET = "test-secret";
type FakeRoom = { [K in keyof NonNullable<SocketData["room"]>]: Mock<NonNullable<SocketData["room"]>[K]> };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function fakeRoom(join: () => Promise<boolean> = async () => true): FakeRoom {
  return { join: mock(join), leave: mock(() => {}), handleMessage: mock(async () => {}) };
}

const hello = async (overrides: { ticket?: string; protocol?: number } = {}) =>
  JSON.stringify({
    t: "hello",
    protocol: PROTOCOL_VERSION,
    ticket: await signTicket({ sub: "p1", wid: "w1", name: "P", skinId: null, role: "owner", pv: PROTOCOL_VERSION }, SECRET),
    ...overrides
  });
const PING = JSON.stringify({ t: "ping", id: 1, tMs: 1 });

function connect(getRoom: () => Promise<SocketData["room"]>) {
  const handlers = createSocketHandlers({ secret: SECRET, getRoom });
  const closes: number[] = [];
  const ws: GameSocket = {
    data: newSocketData(),
    send: () => {},
    close: (code = 1000) => {
      if (closes.length > 0) return;
      closes.push(code);
      handlers.close(ws); // Bun fires the close handler for server-side closes too
    },
    getBufferedAmount: () => 0
  };
  handlers.open(ws);
  return { ws, closes, message: (raw: unknown) => handlers.message(ws, raw), disconnect: () => handlers.close(ws) };
}

describe("socket handlers", () => {
  let logged: Mock<typeof console.error>;
  beforeEach(() => {
    logged = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => logged.mockRestore());

  test("hello → joined → frames reach the room → close leaves with this socket's sink", async () => {
    const room = fakeRoom();
    const socket = connect(async () => room);
    await socket.message(PING); // before hello: dropped
    await socket.message(await hello());
    await socket.message(PING);
    expect(room.handleMessage).toHaveBeenCalledTimes(1);
    socket.disconnect();
    expect(room.leave).toHaveBeenCalledWith("p1", room.join.mock.calls[0][1]);
    expect(socket.closes).toEqual([]);
  });

  test("a wrong protocol, a bad ticket and a full server each close with their own code", async () => {
    const full = connect(async () => null);
    await full.message(await hello());
    expect(full.closes).toEqual([CLOSE_ROOM_FULL]);

    const getRoom = mock(async () => fakeRoom());
    const stale = connect(getRoom);
    await stale.message(await hello({ protocol: PROTOCOL_VERSION - 1 }));
    expect(stale.closes).toEqual([CLOSE_PROTOCOL_MISMATCH]);
    const forged = connect(getRoom);
    await forged.message(await hello({ ticket: "garbage" }));
    expect(forged.closes).toEqual([CLOSE_BAD_TICKET]);
    expect(getRoom).not.toHaveBeenCalled();
  });

  test("a second hello while the first is still joining doesn't seat the player twice", async () => {
    const room = fakeRoom();
    const loading = deferred<FakeRoom>();
    const socket = connect(() => loading.promise);
    const raw = await hello();
    const first = socket.message(raw);
    await socket.message(raw);
    loading.resolve(room);
    await first;
    expect(room.join).toHaveBeenCalledTimes(1);
  });

  describe("a socket that closes mid-join never leaves a seated player behind", () => {
    test("while the ticket is being verified: the room isn't even loaded", async () => {
      const getRoom = mock(async () => fakeRoom());
      const socket = connect(getRoom);
      const pending = socket.message(await hello());
      socket.disconnect();
      await pending;
      expect(getRoom).not.toHaveBeenCalled();
    });

    test("while the world is loading: the player is never seated", async () => {
      const room = fakeRoom();
      const loading = deferred<FakeRoom>();
      const requested = deferred<void>();
      const socket = connect(() => {
        requested.resolve();
        return loading.promise;
      });
      const pending = socket.message(await hello());
      await requested.promise;
      socket.disconnect();
      loading.resolve(room);
      await pending;
      expect(room.join).not.toHaveBeenCalled();
    });

    test("while the room is syncing them: they leave at once, and stay gone", async () => {
      const syncing = deferred<boolean>();
      const seated = deferred<void>();
      const room = fakeRoom(() => {
        seated.resolve();
        return syncing.promise;
      });
      const socket = connect(async () => room);
      const pending = socket.message(await hello());
      await seated.promise;
      socket.disconnect();
      expect(room.leave).toHaveBeenCalledTimes(1);
      syncing.resolve(true);
      await pending;
      expect(socket.ws.data.phase).toBe("closed");
    });
  });

  // Each of these used to be an unhandled rejection, which exits the process and
  // every room in it. The awaited promise resolving IS the assertion.
  describe("errors stay inside their own socket", () => {
    test("a failed load closes with a retryable 1011", async () => {
      const socket = connect(() => Promise.reject(new Error("db down")));
      await socket.message(await hello());
      expect(socket.closes).toEqual([1011]);
    });

    test("an unreadable save closes with the fatal world fault", async () => {
      const socket = connect(() => Promise.reject(new UnreadableSaveError("corrupt")));
      await socket.message(await hello());
      expect(socket.closes).toEqual([CLOSE_WORLD_FAULT]);
    });

    test("a join that throws after seating the player unseats them", async () => {
      const room = fakeRoom(() => Promise.reject(new Error("gzip failed")));
      const socket = connect(async () => room);
      await socket.message(await hello());
      expect(socket.closes).toEqual([1011]);
      expect(room.leave).toHaveBeenCalled();
    });

    test("a frame that throws closes only its sender, even if leaving throws too", async () => {
      const room = fakeRoom();
      const socket = connect(async () => room);
      await socket.message(await hello());
      room.handleMessage.mockRejectedValue(new Error("bad state"));
      room.leave.mockImplementation(() => {
        throw new Error("broken engine");
      });
      await socket.message(PING);
      expect(socket.closes).toEqual([1011]);
    });
  });
});
