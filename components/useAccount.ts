import { useCallback, useEffect, useState } from "react";
import { currentUser, onlineUsed, type OnlineUser } from "@/lib/auth/client";

/** How long the welcome gate may wait for the session probe before showing. */
const PROBE_TIMEOUT_MS = 4000;

/** Resolves when `answer` does, or after `ms`: a stalled request must not hold anything up. */
async function atMost(ms: number, answer: Promise<void>): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([answer, new Promise<void>((resolve) => (deadline = setTimeout(resolve, ms)))]);
  clearTimeout(deadline);
}

/**
 * Who is signed in, if anyone. Offline-first: a browser that never went online
 * is never asked, and a probe that hangs or fails counts as signed out.
 */
export function useAccount() {
  const [user, setUser] = useState<OnlineUser | null>(null);
  // True once the first probe has answered, or was never needed. Until then the
  // welcome gate stays blank, so a signed-in reload goes straight to the account
  // home without flashing the gate.
  const [probed, setProbed] = useState(false);
  // The door to this browser's own profiles and worlds for a signed-in account:
  // cloud saves are set up there, so it has to open without signing out.
  const [browsingLocal, setBrowsingLocal] = useState(false);

  const refresh = useCallback(async () => {
    if (!onlineUsed()) return;
    const answer = currentUser().then(
      (found) => {
        setUser(found);
        if (!found) setBrowsingLocal(false); // signed out: the door has no way back
      },
      () => {} // offline, most likely
    );
    await atMost(PROBE_TIMEOUT_MS, answer); // a later answer still switches to account mode
  }, []);

  useEffect(() => void refresh().then(() => setProbed(true)), [refresh]);

  const signedOut = useCallback(() => setUser(null), []);
  return { user, probed, browsingLocal, setBrowsingLocal, refresh, signedOut };
}
