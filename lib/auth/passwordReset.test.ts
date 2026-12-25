import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { closeTestDb, createTestDb, type TestDb } from "@/db/testDb";
import { schema } from "@/db";
import type { Mail } from "./mail";
import { RESET_MAILS_PER_HOUR } from "./passwordReset";
import { createAuth, type Auth } from "./server";

/** The whole reset through the real better-auth wiring and real SQL. */

const EMAIL = "keeper@example.com";
const OLD = "hunter2hunter2";
const NEW = "correct horse battery";

let db: TestDb;
let auth: Auth;
let mails: Mail[];
let mailDown: boolean;
let mailHangs: boolean;

beforeEach(async () => {
  db = await createTestDb();
  mails = [];
  mailDown = false;
  mailHangs = false;
  auth = createAuth(db as never, {
    baseURL: "https://play.example.com",
    secret: "test-secret-test-secret-test-secret",
    sendMail: async (mail) => {
      if (mailDown) throw new Error("provider down");
      if (mailHangs) await new Promise(() => {});
      mails.push(mail);
    }
  });
  await auth.api.signUpEmail({ body: { email: EMAIL, password: OLD, name: "Visit evil.example" } });
});

afterEach(async () => {
  await closeTestDb(db);
});

const ask = (email = EMAIL) => auth.api.requestPasswordReset({ body: { email } });
const linkIn = (mail: Mail) => new URL(mail.text.match(/https?:\S+/)![0]);
const tokenIn = (mail: Mail) => linkIn(mail).hash.slice(1);
const reset = (token: string, newPassword = NEW) => auth.api.resetPassword({ body: { token, newPassword } });
const tokens = async () => (await db.select().from(schema.verification)).filter((row) => row.identifier.startsWith("reset-password:"));
const passTime = (minutes: number) => db.execute(sql`update verification set expires_at = expires_at - ${minutes} * interval '1 minute'`);
const signIn = (password: string) => auth.api.signInEmail({ body: { email: EMAIL, password } });

describe("password reset", () => {
  test("the mailed link sets a new password and signs every device out", async () => {
    await ask();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(EMAIL);

    await reset(tokenIn(mails[0]));
    expect(await db.select().from(schema.session)).toHaveLength(0);
    await expect(signIn(OLD)).rejects.toThrow();
    expect((await signIn(NEW)).user.email).toBe(EMAIL);
  });

  test("the link points at our own site and keeps its token out of server logs", async () => {
    await ask();
    const link = linkIn(mails[0]);
    expect(link.origin + link.pathname + link.search).toBe("https://play.example.com/reset-password");
    expect(tokenIn(mails[0]).length).toBeGreaterThanOrEqual(24);
  });

  test("the mail doesn't carry the name, which a stranger may have chosen", async () => {
    await ask();
    expect(mails[0].subject + mails[0].text).not.toContain("evil.example");
  });

  test("an unknown address gets the same answer and no mail", async () => {
    const unknown = await ask("nobody@example.com");
    expect(mails).toHaveLength(0);
    expect(unknown).toEqual(await ask());
  });

  test("a link works once, and using one ends the others", async () => {
    await ask();
    await ask();
    const [first, second] = mails.map(tokenIn);
    await reset(second);
    await expect(reset(second)).rejects.toThrow("Invalid token");
    await expect(reset(first)).rejects.toThrow("Invalid token");
  });

  test("a link stops working after an hour", async () => {
    await ask();
    await db.update(schema.verification).set({ expiresAt: new Date(Date.now() - 1000) });
    await expect(reset(tokenIn(mails[0]))).rejects.toThrow("Invalid token");
    expect((await signIn(OLD)).user.email).toBe(EMAIL);
  });

  test("a password that is too short doesn't use up the link", async () => {
    await ask();
    await expect(reset(tokenIn(mails[0]), "short")).rejects.toThrow("Password too short");
    await reset(tokenIn(mails[0]));
    expect((await signIn(NEW)).user.email).toBe(EMAIL);
  });

  test("nobody can flood an inbox, or lock its owner out by trying", async () => {
    for (let i = 0; i < RESET_MAILS_PER_HOUR + 4; i++) await ask();
    expect(mails).toHaveLength(RESET_MAILS_PER_HOUR);
    // A refused request leaves no working token behind.
    expect(await tokens()).toHaveLength(RESET_MAILS_PER_HOUR);

    // Mail goes out again after an hour, and no sooner.
    await passTime(58);
    await ask();
    expect(mails).toHaveLength(RESET_MAILS_PER_HOUR);
    await passTime(3);
    await ask();
    expect(mails).toHaveLength(RESET_MAILS_PER_HOUR + 1);
  });

  test("the limit holds when requests arrive together", async () => {
    await Promise.all(Array.from({ length: RESET_MAILS_PER_HOUR + 5 }, () => ask()));
    expect(mails).toHaveLength(RESET_MAILS_PER_HOUR);
    // Refusing the others left every mailed link alone.
    expect((await tokens()).map((row) => row.identifier).sort()).toEqual(mails.map((mail) => `reset-password:${tokenIn(mail)}`).sort());
    await reset(tokenIn(mails[RESET_MAILS_PER_HOUR - 1]));
  });

  test("a finished reset doesn't start the count again", async () => {
    for (let i = 0; i < RESET_MAILS_PER_HOUR; i++) await ask();
    await reset(tokenIn(mails[0]));
    await ask();
    expect(mails).toHaveLength(RESET_MAILS_PER_HOUR);
  });

  test("one player's requests don't use up another's", async () => {
    await auth.api.signUpEmail({ body: { email: "friend@example.com", password: OLD, name: "Friend" } });
    for (let i = 0; i < RESET_MAILS_PER_HOUR; i++) await ask();
    await ask("friend@example.com");
    expect(mails.at(-1)!.to).toBe("friend@example.com");
  });

  test("a mail that couldn't be sent doesn't count", async () => {
    mailDown = true;
    for (let i = 0; i < RESET_MAILS_PER_HOUR; i++) await ask();
    expect(await db.select().from(schema.verification)).toHaveLength(0);
    mailDown = false;
    await ask();
    expect(mails).toHaveLength(1);
  });

  test("a server that dies while sending doesn't use up the hour", async () => {
    mailHangs = true;
    for (let i = 0; i < RESET_MAILS_PER_HOUR; i++) void ask();
    while ((await db.select().from(schema.verification)).length < RESET_MAILS_PER_HOUR * 2) await new Promise((resolve) => setTimeout(resolve, 5));
    mailHangs = false;
    await passTime(2);
    await ask();
    expect(mails).toHaveLength(1);
  });

  test("without a mailer, the request says reset is off", async () => {
    const mute = createAuth(db as never, { baseURL: "https://play.example.com", secret: "test-secret-test-secret-test-secret" });
    const failure = await mute.api.requestPasswordReset({ body: { email: EMAIL } }).catch((error: { body?: { code?: string } }) => error);
    expect((failure as { body?: { code?: string } }).body?.code).toBe("RESET_PASSWORD_DISABLED");
    expect(await db.select().from(schema.verification)).toHaveLength(0);
  });
});
