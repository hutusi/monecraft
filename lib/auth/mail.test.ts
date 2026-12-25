import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mailerFromEnv } from "./mail";

const mail = { to: "keeper@example.com", subject: "Hello", text: "Body" };
const configured = { NODE_ENV: "production", RESEND_API_KEY: "key", MAIL_FROM: "Monecraft <noreply@example.com>" };
const realFetch = globalThis.fetch;

const answer = (status: number) => {
  const fake = mock<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response('{"message":"keeper@example.com is blocked"}', { status }));
  globalThis.fetch = fake as unknown as typeof fetch;
  return fake;
};

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("mailerFromEnv", () => {
  test("sends through Resend when it is configured", async () => {
    const fake = answer(200);
    await mailerFromEnv(configured)!(mail);

    const [url, init] = fake.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer key");
    expect(JSON.parse(init.body as string)).toEqual({ from: configured.MAIL_FROM, to: [mail.to], subject: "Hello", text: "Body" });
  });

  test("a refused mail is an error that doesn't repeat the address", async () => {
    answer(422);
    const failure = await mailerFromEnv(configured)!(mail).catch((error: Error) => error);
    expect((failure as Error).message).toBe("Mail provider answered 422");
  });

  test("a production server without the full setup has no mailer", () => {
    expect(mailerFromEnv({ NODE_ENV: "production" })).toBeNull();
    expect(mailerFromEnv({ ...configured, MAIL_FROM: undefined })).toBeNull();
    expect(mailerFromEnv({ ...configured, RESEND_API_KEY: "" })).toBeNull();
  });

  test("local development prints the mail instead of sending it", async () => {
    const fake = answer(200);
    const log = spyOn(console, "info").mockImplementation(() => {});
    await mailerFromEnv({ NODE_ENV: "development" })!(mail);
    expect(log.mock.calls[0][0]).toContain("Body");
    expect(fake).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
