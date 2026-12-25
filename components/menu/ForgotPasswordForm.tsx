"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth/client";

type ForgotPasswordFormProps = {
  /** Whatever was already typed into the sign-in form. */
  initialEmail: string;
  onBack: () => void;
};

/** Asks for a reset link by email. Swapped in by AccountForm. */
export default function ForgotPasswordForm({ initialEmail, onBack }: ForgotPasswordFormProps) {
  const [email, setEmail] = useState(initialEmail);
  const [phase, setPhase] = useState<"idle" | "busy" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setPhase("busy");
    setError(null);
    try {
      const result = await authClient().requestPasswordReset({ email });
      if (!result.error) return setPhase("sent");
      setError(
        result.error.code === "RESET_PASSWORD_DISABLED"
          ? "Password reset isn't available on this server."
          : (result.error.message ?? "That didn't work. Try again in a minute.")
      );
    } catch {
      setError("Couldn't reach the server — check your connection and try again.");
    }
    setPhase("idle");
  };

  if (phase === "sent") {
    return (
      <div className="menu-form account-panel" role="status">
        <p>
          If <strong>{email}</strong> has an account, a link to choose a new password is on its way.
        </p>
        <p>Nothing after a few minutes? Check your spam folder.</p>
        <button type="button" className="mc-button" onClick={onBack}>
          Back to sign in
        </button>
      </div>
    );
  }

  return (
    <form className="menu-form account-panel" onSubmit={submit}>
      <p>Enter your account&apos;s email address and we&apos;ll send you a link to choose a new password.</p>
      <label className="menu-field">
        Email
        <input
          className="menu-input"
          type="email"
          autoComplete="email"
          required
          // The confirmation names this address, so it can't change on the way.
          readOnly={phase === "busy"}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      {error && <div className="account-error">{error}</div>}
      <div className="menu-form-actions">
        <button type="submit" className="mc-button" disabled={phase === "busy"}>
          Send link
        </button>
        <button type="button" className="mc-button" disabled={phase === "busy"} onClick={onBack}>
          Cancel
        </button>
      </div>
    </form>
  );
}
