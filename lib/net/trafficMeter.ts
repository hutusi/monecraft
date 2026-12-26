const WINDOW_MS = 2000;

/**
 * Client-side traffic for the F3 overlay, averaged over a rolling window.
 * Inbound counts post-decompression frame sizes — an approximation when
 * permessage-deflate is negotiated, but the right number for "what does the
 * client have to process".
 */
export function createTrafficMeter() {
  let inBytes = 0;
  let outBytes = 0;
  let windowStartMs = 0;
  let inKBps = 0;
  let outKBps = 0;
  return {
    received(bytes: number): void {
      inBytes += bytes;
    },
    sent(bytes: number): void {
      outBytes += bytes;
    },
    /** Call every frame; starts a new window when this one is full. */
    roll(nowMs: number): void {
      if (windowStartMs === 0) windowStartMs = nowMs;
      const elapsed = nowMs - windowStartMs;
      if (elapsed < WINDOW_MS) return;
      inKBps = inBytes / 1024 / (elapsed / 1000);
      outKBps = outBytes / 1024 / (elapsed / 1000);
      inBytes = 0;
      outBytes = 0;
      windowStartMs = nowMs;
    },
    rates: () => ({ inKBps, outKBps })
  };
}

export type TrafficMeter = ReturnType<typeof createTrafficMeter>;
