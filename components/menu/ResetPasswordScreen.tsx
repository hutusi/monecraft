"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import MenuScreen from "@/components/menu/MenuScreen";
import { authClient } from "@/lib/auth/client";

const onHashChange = (notify: () => void) => {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
};

/**
 * Where the mailed link lands: choose a new password. The token is read from
 * the part of the address after `#`, which only the browser ever sees.
 */
export default function ResetPasswordScreen() {
  const token = useSyncExternalStore(
    onHashChange,
    () => window.location.hash.slice(1),
    () => null
  );
  const [password, setPassword] = useState("");
  const [phase, setPhase] = useState<"idle" | "busy" | "done">("idle");
  // Belongs to one link: opening a newer one in this tab starts clean.
  const [failure, setFailure] = useState<{ token: string; message: string; dead: boolean } | null>(null);
  const failed = failure !== null && failure.token === token ? failure : null;

  // Rendered on the server, where the address after `#` is unknown.
  if (token === null) return <MenuScreen title="Choose a new password">{null}</MenuScreen>;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setPhase("busy");
    setFailure(null);
    try {
      const { error } = await authClient().resetPassword({ newPassword: password, token });
      if (!error) return setPhase("done");
      const dead = error.code === "INVALID_TOKEN";
      setFailure({ token, dead, message: error.message ?? "That didn't work. Try again in a minute." });
    } catch {
      setFailure({ token, dead: false, message: "Couldn't reach the server — check your connection and try again." });
    }
    setPhase("idle");
  };

  if (phase === "done") {
    return (
      <MenuScreen title="Password changed">
        <p className="menu-note">Every device has been signed out. Sign in with your new password to keep playing.</p>
        <Link className="mc-button" href="/">
          Open the game
        </Link>
      </MenuScreen>
    );
  }

  if (token === "" || failed?.dead) {
    return (
      <MenuScreen title="This link doesn't work">
        <p className="menu-note">It has expired or was already used. Choose “Forgot password?” on the sign-in screen to get a new one.</p>
        <Link className="mc-button" href="/">
          Back to the game
        </Link>
      </MenuScreen>
    );
  }

  return (
    <MenuScreen title="Choose a new password">
      <form className="menu-form account-panel" onSubmit={submit}>
        <label className="menu-field">
          New password
          <input
            className="menu-input"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            maxLength={128}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {failed && <div className="account-error">{failed.message}</div>}
        <button type="submit" className="mc-button" disabled={phase === "busy"}>
          Change password
        </button>
      </form>
    </MenuScreen>
  );
}
