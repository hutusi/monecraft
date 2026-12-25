import { and, eq, gt, or } from "drizzle-orm";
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
/** How long a mail may count before it is known to be sent; longer than mail.ts waits. */
const SENDING_MS = 60 * 1000;
const { verification } = schema;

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
  const tokenRow = eq(verification.identifier, `reset-password:${token}`);
  const receipt = await reserveMail(db, user.id);
  if (!receipt) return void (await db.delete(verification).where(tokenRow));
  const receiptRow = eq(verification.id, receipt);
  try {
    await sendMail({ to: user.email, subject: "Reset your Monecraft password", text: resetMailText(resetLink(baseURL, token)) });
  } catch (error) {
    await db.delete(verification).where(or(tokenRow, receiptRow));
    throw error;
  }
  const until = new Date(Date.now() + HOUR_MS);
  await db.update(verification).set({ expiresAt: until }).where(receiptRow);
}

/**
 * Counts one mail against the account's hour, or returns null when it is used
 * up. The count has rows of its own, beside the tokens: those go away when a
 * link is used. Only mails count, never refused requests, or repeated requests
 * by someone else would keep the account's owner from ever getting another.
 *
 * It counts for a minute until the mail is sent and the caller extends it, so
 * a server that dies in between doesn't cost the owner a mail for an hour.
 */
async function reserveMail(db: Db, userId: string): Promise<string | null> {
  const identifier = `reset-mail:${userId}`;
  return db.transaction(async (tx) => {
    // Requests for one account take turns on its row, so none slips past the count.
    await tx.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.id, userId)).for("no key update");
    const now = Date.now();
    const recent = await tx
      .select({ id: verification.id })
      .from(verification)
      .where(and(eq(verification.identifier, identifier), gt(verification.expiresAt, new Date(now))));
    if (recent.length >= RESET_MAILS_PER_HOUR) return null;
    const id = crypto.randomUUID();
    await tx.insert(verification).values({ id, identifier, value: "mailed", expiresAt: new Date(now + SENDING_MS) });
    return id;
  });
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
