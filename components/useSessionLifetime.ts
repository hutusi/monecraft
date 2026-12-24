import { useEffect } from "react";
import type { NetworkSession } from "@/lib/net/NetworkSession";

/**
 * Closes an online session when its screen is left, however that happens: quit,
 * a switch to another session, or an error that takes the whole page down. The
 * last one is why this isn't left to the buttons — the socket would stay open
 * behind the error screen, with the player standing in everyone else's world.
 */
export function useSessionLifetime(session: Pick<NetworkSession, "dispose"> | null): void {
  useEffect(() => () => session?.dispose(), [session]);
}
