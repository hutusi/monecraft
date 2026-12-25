import { and, asc, eq, gt } from "drizzle-orm";
import { schema, type Db } from "@/db";
import type { SendMail } from "./mail";

/**
 * Password reset, on top of better-auth's tokens (single-use, stored in
 * `verification`): the mail, its limit, and what a finished reset cleans up.
 */

/** How long a mailed link works. */
export const RESET_LINK_MINUTES = 60;
/**
 * Reset mails per account per hour. better-auth also limits requests, but by
 * address and in one server's memory, which on serverless stops nobody from
 * filling someone's inbox. This counts rows in the database instead.
 */
export const RESET_MAILS_PER_HOUR = 3;

const HOUR_MS = 60 * 60 * 1000;
const { verification } = schema;
const rowOf = (token: string) => eq(verification.identifier, `reset-password:${token}`);

/**
 * The token goes after the `#`: browsers never send that part to a server, so
 * it can't end up in access logs or a Referer header.
 */
export function resetLink(baseURL: string, token: string): string {
  return new URL(`/reset-password#${token}`, baseURL).href;
}

type ResetRequest = { user: { id: string; email: string }; token: string };

/** Mails a link for a token better-auth has just stored. */
export async function mailResetLink(db: Db, sendMail: SendMail, baseURL: string, { user, token }: ResetRequest): Promise<void> {
  const hourAgo = new Date(Date.now() - HOUR_MS);
  const allowed = await db
    .select({ identifier: verification.identifier })
    .from(verification)
    .where(and(eq(verification.value, user.id), gt(verification.createdAt, hourAgo)))
    .orderBy(asc(verification.createdAt), asc(verification.id))
    .limit(RESET_MAILS_PER_HOUR);
  // A token nobody receives must not count, or repeated requests by someone
  // else would keep the account's owner from ever getting another mail.
  if (!allowed.some((row) => row.identifier === `reset-password:${token}`)) {
    await db.delete(verification).where(rowOf(token));
    return;
  }
  try {
    await sendMail({ to: user.email, subject: "Reset your Monecraft password", text: resetMailText(resetLink(baseURL, token)) });
  } catch (error) {
    await db.delete(verification).where(rowOf(token));
    throw error;
  }
}

/** Never the player's name: whoever registered the address chose it. */
function resetMailText(link: string): string {
  return [
    "Someone asked to reset the password of the Monecraft account with this email address.",
    `Choose a new password here:\n${link}`,
    `The link works once, for ${RESET_LINK_MINUTES} minutes.`,
    "If it wasn't you, ignore this email. Your password stays the same."
  ].join("\n\n");
}

/** After a reset, the other links mailed to this account must stop working. */
export async function dropResetLinks(db: Db, userId: string): Promise<void> {
  await db.delete(verification).where(eq(verification.value, userId));
}
