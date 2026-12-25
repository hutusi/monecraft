import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { after } from "next/server";
import { db, schema, type Db } from "@/db";
import { mailerFromEnv, type SendMail } from "./mail";
import { dropResetLinks, mailResetLink, RESET_LINK_MINUTES } from "./passwordReset";

/**
 * Server-side auth: email/password accounts, nothing else. Online play is
 * accounts-only — logged-out Local Players never reach this layer, and the
 * anonymous-guest plugin that once minted throwaway users is gone.
 *
 * Exposed as a factory so tests run the identical wiring against PGlite
 * (lib/auth/auth.test.ts keeps that seam honest).
 */

type AnyDrizzleDb = Parameters<typeof drizzleAdapter>[0];

type AuthOptions = {
  baseURL?: string;
  secret?: string;
  /** Without one, password reset is off and the API says so. */
  sendMail?: SendMail | null;
  /** Finishes work after the response is sent; without it, requests wait. */
  runInBackground?: (task: Promise<unknown>) => void;
};

export function createAuth(database: AnyDrizzleDb, options: AuthOptions = {}) {
  const { sendMail, runInBackground } = options;
  const baseURL = options.baseURL ?? process.env.BETTER_AUTH_URL;
  // Mailed links use the configured origin, never one read from the request:
  // whoever asks for a reset controls that request.
  const linkBase = baseURL ?? "http://localhost:3000";
  return betterAuth({
    baseURL,
    secret: options.secret ?? process.env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(database, {
      provider: "pg",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification
      }
    }),
    emailAndPassword: {
      enabled: true,
      resetPasswordTokenExpiresIn: RESET_LINK_MINUTES * 60,
      // Whoever knew the old password must not stay signed in.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: sendMail ? (request) => mailResetLink(database as Db, sendMail, linkBase, request) : undefined,
      onPasswordReset: ({ user }) => dropResetLinks(database as Db, user.id)
    },
    // Waiting for the mail would make the answer slower for addresses that
    // have an account, which tells a stranger who plays here.
    advanced: runInBackground ? { backgroundTasks: { handler: runInBackground } } : undefined,
    user: {
      additionalFields: {
        skinId: { type: "string", required: false }
      }
    }
  });
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | null = null;

/** The app's auth singleton (lazy: importing this module never needs env). */
export function auth(): Auth {
  instance ??= createAuth(db(), { sendMail: mailerFromEnv(), runInBackground: (task) => after(task) });
  return instance;
}
