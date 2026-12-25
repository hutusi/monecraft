/**
 * Outgoing email, behind one function so the provider is a one-file choice.
 * Resend is called over plain HTTP: one request doesn't justify an SDK.
 */

export type Mail = { to: string; subject: string; text: string };
export type SendMail = (mail: Mail) => Promise<void>;

const RESEND_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 10_000;

type MailEnv = Partial<Record<"RESEND_API_KEY" | "MAIL_FROM" | "RESEND_API_URL" | "NODE_ENV", string>>;

/**
 * The mailer this environment is set up for, or null when a production server
 * has none, so features that need mail can say so. Outside production, mail is
 * printed to the console: local work needs no provider and mails nobody.
 */
export function mailerFromEnv(env: MailEnv = process.env): SendMail | null {
  const { RESEND_API_KEY: apiKey, MAIL_FROM: from } = env;
  if (apiKey && from) return resendMailer({ apiKey, from, url: env.RESEND_API_URL || RESEND_URL });
  if (env.NODE_ENV === "production") return null;
  return async (mail) => console.info(`[mail] to ${mail.to}: ${mail.subject}\n${mail.text}`);
}

function resendMailer({ apiKey, from, url }: { apiKey: string; from: string; url: string }): SendMail {
  return async ({ to, subject, text }) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    // The status is enough to act on; the body can repeat the address.
    if (!response.ok) throw new Error(`Mail provider answered ${response.status}`);
  };
}
