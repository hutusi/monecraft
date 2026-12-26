/**
 * Latency simulation wraps both directions symmetrically so `ms` reads as a
 * one-way delay (round-trip ≈ 2×ms), matching how a player would set it.
 * Jitter randomizes each message's delay (Math.random is fine here: net
 * tooling, never seed-determined bytes) but delivery stays FIFO — TCP never
 * reorders, and the seq/journal handling downstream assumes order. Each
 * direction drains through a queued delay line: a monotonic delivery cursor
 * makes deadlines non-decreasing, and ONE timer chain delivers in queue
 * order. A setTimeout per message would leave ordering to the timer heap's
 * tie-breaking, which is not stable for equal deadlines — and the cursor
 * clamps bursts to exactly-equal deadlines, so ties are the common case.
 * (This orders when frames START processing; the connection's inbound queue is
 * what keeps their async COMPLETION in the same order.)
 */
export function createLatencySim(initial: { latencyMs: number; jitterMs: number }) {
  let { latencyMs, jitterMs } = initial;
  const delayMs = () => Math.max(0, latencyMs + (jitterMs > 0 ? (Math.random() * 2 - 1) * jitterMs : 0));
  const delayLine = () => {
    const queue: Array<{ deliverAt: number; fire: () => void }> = [];
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const drain = () => {
      timer = null;
      const now = performance.now();
      while (queue.length > 0 && queue[0].deliverAt <= now) queue.shift()!.fire();
      if (queue.length > 0) timer = setTimeout(drain, Math.max(0, queue[0].deliverAt - now));
    };
    return {
      push(fire: () => void) {
        const now = performance.now();
        const deliverAt = Math.max(now + delayMs(), cursor);
        cursor = deliverAt;
        queue.push({ deliverAt, fire });
        if (timer === null) timer = setTimeout(drain, deliverAt - now);
      },
      clear() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        queue.length = 0;
      }
    };
  };

  return {
    set(latency: number, jitter = 0): void {
      latencyMs = Math.max(0, Math.floor(latency));
      jitterMs = Math.max(0, Math.floor(jitter));
    },
    latencyMs: () => latencyMs,
    jitterMs: () => jitterMs,
    /** One direction of the wire: runs each delivery in turn, at once while no latency is set. */
    direction() {
      const line = delayLine();
      return {
        pass(deliver: () => void): void {
          if (latencyMs > 0 || jitterMs > 0) line.push(deliver);
          else deliver();
        },
        clear: line.clear
      };
    }
  };
}

export type LatencySim = ReturnType<typeof createLatencySim>;
