import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";
import { signUp } from "./onlineHelpers";

/**
 * Forgotten password, end to end: the real web server mails a link through a
 * stand-in for Resend (RESEND_API_URL in playwright.config.ts), and the link
 * lets the player back in.
 */

type Mail = { to: string[]; text: string };

const mails: Mail[] = [];
let provider: Server;

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      mails.push(JSON.parse(body) as Mail);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => provider.listen(18081, resolve));
});

test.afterAll(async () => {
  await new Promise((resolve) => provider.close(resolve));
});

test("a forgotten password is replaced through the mailed link", async ({ page, browser }) => {
  const email = `reset-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  await page.goto("/");
  await signUp(page, "Keeper", email);
  await expect(page.getByText("Online Profiles")).toBeVisible({ timeout: 15000 });

  // Another device, where nobody remembers the password.
  const context = await browser.newContext();
  const other = await context.newPage();
  await other.goto("/");
  await other.getByRole("button", { name: "Sign in", exact: true }).click();
  await other.getByLabel("Email").fill(email);
  await other.getByRole("button", { name: "Forgot password?" }).click();
  await other.getByRole("button", { name: "Send link" }).click();
  await expect(other.getByRole("status")).toContainText(email);

  const mailed = () => mails.find((mail) => mail.to.includes(email));
  await expect.poll(mailed, { timeout: 15000 }).toBeTruthy();
  await other.goto(mailed()!.text.match(/https?:\S+/)![0]);
  await other.getByLabel("New password").fill("correct horse battery");
  await other.getByRole("button", { name: "Change password" }).click();
  await other.getByRole("link", { name: "Open the game" }).click();

  await other.getByRole("button", { name: "Sign in", exact: true }).click();
  await other.getByLabel("Email").fill(email);
  await other.getByLabel("Password").fill("correct horse battery");
  await other.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(other.getByText("Online Profiles")).toBeVisible({ timeout: 15000 });
  await context.close();

  // The first device was signed out by the change.
  await page.reload();
  await expect(page.getByRole("button", { name: "Play locally" })).toBeVisible({ timeout: 15000 });
});
