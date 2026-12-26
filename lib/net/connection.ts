import { decodeServerFrame, encodeClientMessage, gunzipWorldSync } from "./codec";
import type { LatencySim } from "./latencySim";
import {
  CLOSE_BAD_TICKET,
  CLOSE_KICKED,
  CLOSE_PROTOCOL_MISMATCH,
  CLOSE_ROOM_FULL,
  CLOSE_SLOW_CLIENT,
  CLOSE_WORLD_FAULT,
  PROTOCOL_VERSION,
  RECONNECT_DELAYS_MS,
  type ServerMessage,
  type WelcomeMessage,
  type WorldSync
} from "./protocol";
import type { TrafficMeter } from "./trafficMeter";

export type NetStatus = "connecting" | "syncing" | "online" | "reconnecting" | "closed";

/** A fresh place to connect: the reconnect ladder calls this to re-mint a ticket. */
export type JoinGrant = { url: string; ticket: string };

/** Closes we don't retry: the door said no, or we'd just be kicked again. */
const FATAL_CLOSES = new Set<number>([CLOSE_BAD_TICKET, CLOSE_PROTOCOL_MISMATCH, CLOSE_ROOM_FULL, CLOSE_KICKED, CLOSE_WORLD_FAULT, CLOSE_SLOW_CLIENT]);

/**
 * The refusals that end a reconnect. Fewer than FATAL_CLOSES, because the ladder
 * exists for a server on its way out or back: one that is draining for a deploy
 * answers "no room available" to everyone, and the next rung reaches its
 * replacement. A bad ticket is retried too, since every rung mints a new one.
 */
const FATAL_REFUSALS = new Set<number>([CLOSE_PROTOCOL_MISMATCH, CLOSE_KICKED, CLOSE_WORLD_FAULT]);

/** The server closed the socket instead of welcoming it. */
class RefusedError extends Error {
  constructor(
    readonly code: number,
    readonly reason: string
  ) {
    super(`refused: ${code} ${reason}`);
  }
}

const HANDSHAKE_TIMEOUT_MS = 15000;

export type ConnectionEvents = {
  makeSocket(url: string): WebSocket;
  /** Re-mint a ticket for the reconnect ladder; omit to disable reconnection. */
  reconnect?: () => Promise<JoinGrant | null>;
  onStatus(status: NetStatus, detail?: string): void;
  /** Every frame after the welcome, unpacked, in the order the server sent them. */
  onMessage(message: ServerMessage | WorldSync): void;
  /** Back in the same world on a new socket, before anything else it says. */
  onResumed(welcome: WelcomeMessage): void;
};

/**
 * The line to the server, whichever socket is carrying it at the moment. It
 * keeps frames in order, drops those of a socket that has been replaced, and
 * climbs the reconnect ladder when the line goes dead. What the messages mean
 * is the session's business.
 */
export function createConnection(events: ConnectionEvents, sim: LatencySim, traffic: TrafficMeter) {
  const outbound = sim.direction();
  const inbound = sim.direction();
  let disposed = false;
  let ws: WebSocket | null = null;
  // Each socket handshake claims the next generation, and its steady-state close
  // handler carries that number. A close is honored only for the live
  // generation — so a superseded socket's late close (the server kicks the old
  // connection when a reconnect's join lands) can't tear down its successor, and
  // acting on a close bumps the counter so the SAME socket's error+close pair —
  // browsers fire both on an abnormal drop — schedules exactly one reconnect.
  let generation = 0;

  /** Opens a socket, says hello, and waits to be welcomed. */
  const handshake = (currentTicket: string, serverUrl: string): Promise<WelcomeMessage> =>
    new Promise<WelcomeMessage>((resolve, reject) => {
      const socket = events.makeSocket(`${serverUrl.replace(/\/$/, "")}/ws`);
      socket.binaryType = "arraybuffer";
      ws = socket;
      const gen = (generation += 1); // this socket's identity for the steady-state close guard
      const timer = setTimeout(() => {
        reject(new Error("join timed out"));
        try {
          socket.close();
        } catch {
          /* already closing */
        }
      }, HANDSHAKE_TIMEOUT_MS);
      socket.onopen = () => socket.send(encodeClientMessage({ t: "hello", ticket: currentTicket, protocol: PROTOCOL_VERSION }));
      socket.onerror = () => reject(new Error("connection failed"));
      socket.onclose = (event) => reject(new RefusedError(event.code, event.reason));
      socket.onmessage = (event) => {
        const message = decodeServerFrame(event.data);
        if (message?.t === "welcome") {
          clearTimeout(timer);
          // Hand the socket over to the steady-state handlers, tagged with this
          // socket's generation so a superseded socket's close is ignored.
          socket.onmessage = (frame) => onServerFrame(gen, frame.data);
          socket.onclose = (frame) => onSocketClosed(gen, frame.code, frame.reason);
          // `error` is ALWAYS followed by `close` (WebSocket spec), so let close
          // carry the real code. Handling error here too would consume the
          // generation with 1006, masking a fatal close code that follows (e.g. a
          // 4003 kick) — the session would then reconnect instead of closing.
          socket.onerror = () => {};
          resolve(message);
        }
      };
    });

  // Frames must APPLY in arrival order, not just start in it. Only the binary
  // worldSync is async (it awaits gunzip, which in a browser spans several
  // macrotasks); the text path is fully synchronous. So the one reordering risk
  // is a later text `tick` finishing while an earlier worldSync is still
  // inflating and then being clobbered when the worldSync lands. (Bun's
  // synchronous gunzip masks it, so it never showed in tests.)
  //
  // Fix without making the common case async: a text frame applies synchronously
  // UNLESS a binary frame is in flight, in which case it (and anything after it)
  // waits in `queued` until the gunzip settles, then replays in order. Keeping
  // text synchronous when nothing is pending matters — it is the overwhelmingly
  // common frame, and everything downstream reads engine state right after.
  //
  // Each frame carries the generation of the socket it arrived on. A frame from a
  // superseded socket (a reconnect happened) or one arriving after dispose is
  // dropped — otherwise an old socket's binary frame could finish its gunzip
  // after the reconnect and apply a stale worldSync, or flip a disposed session
  // back to "online". `disposed`/`generation` are re-checked AFTER the gunzip
  // await too, since the session can change while a binary frame inflates.
  const isStaleFrame = (gen: number): boolean => disposed || gen !== generation;
  let inflight: Promise<void> | null = null;
  const queued: Array<{ gen: number; data: unknown }> = [];
  const pump = () => {
    while (inflight === null && queued.length > 0) {
      const { gen, data } = queued.shift()!;
      if (isStaleFrame(gen)) continue; // superseded socket or disposed session — drop
      if (typeof data === "string") {
        void process(gen, data); // sync: the text path has no await before it returns
      } else {
        // finally re-pumps so frames buffered during the gunzip drain in order.
        inflight = process(gen, data)
          .catch(() => {})
          .finally(() => {
            inflight = null;
            pump();
          });
      }
    }
  };
  const onServerFrame = (gen: number, data: unknown) => {
    traffic.received(typeof data === "string" ? data.length : ((data as ArrayBuffer).byteLength ?? 0));
    inbound.pass(() => {
      queued.push({ gen, data });
      pump();
    });
  };

  async function process(gen: number, data: unknown): Promise<void> {
    if (typeof data === "string") {
      const message = decodeServerFrame(data);
      if (message) events.onMessage(message);
      return;
    }
    const sync = await gunzipWorldSync(new Uint8Array(data as ArrayBuffer));
    // The gunzip spanned macrotasks — a reconnect or dispose in that window
    // makes this worldSync stale; applying it would clobber the live replica.
    if (sync && !isStaleFrame(gen)) events.onMessage(sync);
  }

  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const onSocketClosed = (gen: number, code: number, reason: string) => {
    if (disposed) return;
    // Only the live socket's close counts. A stale generation is a superseded
    // socket closing (the server kicked it, or it lost a reconnect race) — the
    // session it belonged to is already gone. Bumping the counter here makes
    // this socket stale too, so its error+close pair acts once, not twice.
    if (gen !== generation) return;
    generation += 1;
    if (FATAL_CLOSES.has(code) || !events.reconnect) {
      events.onStatus("closed", `${code} ${reason}`);
      return;
    }
    scheduleReconnect();
  };

  const scheduleReconnect = () => {
    if (disposed) return;
    if (reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
      events.onStatus("closed", "could not reconnect");
      return;
    }
    if (reconnectTimer) clearTimeout(reconnectTimer); // never leave a ladder rung orphaned
    const delay = RECONNECT_DELAYS_MS[reconnectAttempt];
    reconnectAttempt += 1;
    events.onStatus("reconnecting", `attempt ${reconnectAttempt}`);
    reconnectTimer = setTimeout(() => void tryReconnectOnce(), delay);
  };

  async function tryReconnectOnce(): Promise<void> {
    if (disposed || !events.reconnect) return;
    const grant = await events.reconnect();
    if (disposed) return;
    if (!grant) {
      scheduleReconnect();
      return;
    }
    try {
      const resumed = await handshake(grant.ticket, grant.url);
      if (disposed) return;
      events.onResumed(resumed);
      reconnectAttempt = 0;
      events.onStatus("syncing");
    } catch (error) {
      if (disposed) return;
      if (error instanceof RefusedError && FATAL_REFUSALS.has(error.code)) events.onStatus("closed", `${error.code} ${error.reason}`);
      else scheduleReconnect();
    }
  }

  return {
    /** The first handshake. Rejects when the server refuses or can't be reached. */
    open: (url: string, ticket: string) => handshake(ticket, url),
    isOpen: () => ws?.readyState === WebSocket.OPEN,
    /** Sends a frame, or drops it when the line is down. */
    send(data: string): void {
      const socket = ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      traffic.sent(data.length);
      outbound.pass(() => {
        try {
          if (socket.readyState === WebSocket.OPEN) socket.send(data);
        } catch {
          /* socket closed under us */
        }
      });
    },
    dispose(): void {
      if (disposed) return; // a crashed game, then its screen, both end it
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      outbound.clear();
      inbound.clear();
      events.onStatus("closed", "left world");
      try {
        ws?.close(1000, "leaving");
      } catch {
        /* already closed */
      }
    }
  };
}
