/**
 * The game itself — engine, renderer, network code — as separate downloads, so
 * the menu doesn't wait for (or pay for) several hundred kilobytes it doesn't
 * use. preloadGame() fetches them as soon as the menu is idle; by the time
 * someone has picked a world they are normally here.
 */
export const loadGame = () => import("@/components/MinecraftGame");
const loadNetwork = () => import("@/lib/net/NetworkSession");

/**
 * Everything an online world needs, before joining it: a session opened while
 * the game itself can't be shown would leave the player standing there. A
 * failure is shown in the "Couldn't join" dialog, so it says what helps: only a
 * reload retries a failed download.
 */
export async function loadOnlineGame(): Promise<Awaited<ReturnType<typeof loadNetwork>>> {
  try {
    const [network] = await Promise.all([loadNetwork(), loadGame()]);
    return network;
  } catch (cause) {
    throw new Error("the game couldn't be downloaded. Check your connection, then reload the page.", { cause });
  }
}

/** Build output is content-hashed: safe to cache for good, and the only thing worth handing to the service worker. */
export function staticAssets(urls: readonly string[], origin: string): string[] {
  return [...new Set(urls)].filter((url) => url.startsWith(`${origin}/_next/static/`));
}

/**
 * Downloads the game in the background, then makes it available offline: on a
 * first visit the service worker isn't in charge of the page yet, so it never
 * saw these requests and has to be told what to keep (public/sw.js). A failure
 * is ignored here: the browser remembers it until the next page load, so opening
 * a world reports it then (ErrorScreen), with a reload as the way to try again.
 */
export async function preloadGame(): Promise<void> {
  try {
    await Promise.all([loadGame(), loadNetwork()]);
    if (!("serviceWorker" in navigator) || process.env.NODE_ENV !== "production") return;
    const { active } = await navigator.serviceWorker.ready;
    const loaded = performance.getEntriesByType("resource").map((entry) => entry.name);
    active?.postMessage({ type: "keep-assets", urls: staticAssets(loaded, window.location.origin) });
  } catch {
    // See above.
  }
}

/** Runs once the browser has nothing better to do (Safari has no requestIdleCallback). Returns a cancel. */
export function whenIdle(task: () => void): () => void {
  if ("requestIdleCallback" in window) {
    const id = window.requestIdleCallback(task, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = setTimeout(task, 300);
  return () => clearTimeout(id);
}
