import { expect, test, type Page } from "@playwright/test";

/**
 * The single-player cloud-save round-trip through the WorldSelect menu, against
 * the real online stack (the Next app on DATABASE_URL=pglite://memory — no game
 * server needed; cloud saves are the /api/worlds blob API, not a WS session).
 *
 * A signed-in ACCOUNT steps through the "Play locally" door, uploads a local
 * world, then downloads it "on another device" — simulated in one context by
 * clearing this device's sync cursor. The proof is that a distinctive edit
 * made before the upload survives the push → delete → pull cycle.
 */

function watchErrors(page: Page, sink: string[]): void {
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    if (message.text().includes("Failed to load resource") && message.location().url.endsWith("/favicon.ico")) return;
    sink.push(`${message.text()} (${message.location().url})`);
  });
  page.on("pageerror", (error) => sink.push(String(error)));
}

/** Booted and drawing (single-player: no `net`). */
async function waitForGame(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__monecraft !== undefined, undefined, { timeout: 30000 });
  await page.waitForFunction(() => window.__monecraft!.renderer.renderedTriangles() > 0, undefined, { timeout: 30000 });
}

/** Signs a new account up, and leaves it inside a new local world called Roamer. */
async function intoNewLocalWorld(page: Page): Promise<void> {
  // Seed a profile for the local-worlds half of the journey (sign-in itself
  // starts at the welcome gate — no local profile needed for it).
  await page.addInitScript(() => {
    if (!localStorage.getItem("minecraft_profiles_v1")) {
      localStorage.setItem(
        "minecraft_profiles_v1",
        JSON.stringify({ version: 1, profiles: [{ id: "cloud-profile", name: "Cloudy", skinId: "default", createdAt: 1 }], activeProfileId: "cloud-profile" })
      );
    }
  });
  await page.goto("/");

  // ── register an account, then reach the local menus through the door ────
  // Unique per attempt: the pglite webServer keeps its data across retries
  // within one run, and a re-registered email fails with "already exists".
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "I need an account" }).click();
  await page.getByLabel("Email").fill(`cloudy-${Date.now().toString(36)}@example.com`);
  await page.getByLabel("Display name").fill("Cloudy");
  await page.getByLabel("Password").fill("hunter2hunter2");
  await page.getByRole("button", { name: "Create account" }).click();

  // Signing in flips the menu to the account home; cloud saves live with the
  // LOCAL worlds, one local-worlds footer link away.
  await expect(page.getByText("Online Profiles")).toBeVisible({ timeout: 15000 });
  await page.getByTestId("play-locally").click();
  await page.getByTestId("profile-cloud-profile").click();

  await page.getByTestId("new-world").click();
  await page.getByLabel("World name").fill("Roamer");
  await page.getByLabel("World seed").fill("7777");
  await page.getByRole("button", { name: "Create World" }).click();
  await waitForGame(page);
}

/** Puts a Stone block in mid-air: nothing generates there, so finding it later can only come from the save. */
async function placeMarker(page: Page): Promise<{ x: number; y: number; z: number }> {
  const marker = await page.evaluate(() => {
    const state = window.__monecraft!.engine.state;
    const x = Math.floor(state.player.position.x);
    const z = Math.floor(state.player.position.z);
    const y = Math.floor(state.player.position.y) + 3;
    const before = state.world.get(x, y, z);
    state.blockChanges.set(x, y, z, 3); // 3 = Stone
    return { x, y, z, before };
  });
  expect(marker.before).toBe(0); // was air — nothing was generated up there
  return marker;
}

const blockAt = (page: Page, at: { x: number; y: number; z: number }) => page.evaluate((m) => window.__monecraft!.engine.state.world.get(m.x, m.y, m.z), at);

test("a single-player world uploads to the cloud and downloads onto a fresh device", async ({ browser }) => {
  test.setTimeout(180000);
  const errors: string[] = [];
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    watchErrors(page, errors);

    await intoNewLocalWorld(page);
    const marker = await placeMarker(page);

    // Save & Quit writes the local save (with the edit) and returns to the list.
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save & Quit to Worlds" }).click();
    await expect(page.getByText("Roamer")).toBeVisible({ timeout: 15000 });

    // ── upload to the cloud; the card flips to Synced ────────────────────────
    await page.getByRole("button", { name: "Upload to cloud" }).click();
    await expect(page.getByText(/Synced/)).toBeVisible({ timeout: 15000 });

    // ── delete the LOCAL copy; the cloud row survives and surfaces as downloadable ─
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText(/This cannot be undone/)).toBeVisible();
    await page.locator(".menu-confirm").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText(/Synced/)).toHaveCount(0); // the local (synced) world is gone

    // Simulate a fresh device: clear this device's sync cursors so the open-time
    // reconcile ADOPTS the cloud save (a cursor at-or-past the remote revision
    // would keep-local and not pull). Cursors are per-world keys now.
    await page.evaluate(() => {
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const key = localStorage.key(i);
        if (key?.startsWith("minecraft_cloud_rev_")) localStorage.removeItem(key);
      }
    });

    // ── download it and confirm the edit round-tripped through the cloud ─────
    const cloudId = await page.evaluate(async () => {
      const response = await fetch("/api/worlds");
      const { worlds } = (await response.json()) as { worlds: Array<{ id: string; kind: string }> };
      return worlds.find((world) => world.kind === "sp-cloud")!.id;
    });
    await page.getByTestId(`cloud-world-${cloudId}`).click();
    await waitForGame(page);

    expect(await blockAt(page, marker), "the Stone block placed before upload survived the cloud round-trip").toBe(3);

    expect(errors, "no console/page errors during the test").toEqual([]);
  } finally {
    await context.close(); // always close the manually-created context, even on a failed assertion
  }
});

/**
 * The account has stored the old world's last upload, but the browser hasn't
 * heard so yet: to the open that follows the reset, the account looks ahead.
 * What tells it apart from another device's save is its stamp (SaveData.origin),
 * which has to come back from the real server and out of the real IndexedDB.
 */
test("a world reset while its last upload is unanswered stays reset", async ({ browser }) => {
  test.setTimeout(180000);
  const errors: string[] = [];
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    watchErrors(page, errors);
    await intoNewLocalWorld(page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save & Quit to Worlds" }).click();
    await page.getByRole("button", { name: "Upload to cloud" }).click();
    await expect(page.getByText(/Synced/)).toBeVisible({ timeout: 15000 });

    // From here on the server gets every upload at once, and the first one's answer waits.
    let answer = () => {};
    const answerable = new Promise<void>((resolve) => (answer = resolve));
    const stored: number[] = [];
    await page.route("**/api/worlds/*/save", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      const response = await route.fetch();
      stored.push(response.status());
      if (stored.length === 1) await answerable;
      await route.fulfill({ response }).catch(() => {}); // the page has stopped waiting for that one
    });

    await page.getByText("Roamer").click();
    await waitForGame(page);
    const marker = await placeMarker(page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save Game" }).click();
    await expect.poll(() => stored, { timeout: 15000 }).toEqual([200]);

    // Both clicks in one go: half a second later the new world would be running,
    // and leaving that one writes a save of its own.
    await page.getByRole("button", { name: "Reset World" }).click();
    await page.evaluate(() => {
      const press = (label: string) => [...document.querySelectorAll("button")].find((button) => button.textContent === label)!.click();
      press("Confirm Reset");
      press("Save & Quit to Worlds");
    });

    await page.getByText("Roamer").click();
    await waitForGame(page);
    expect(await blockAt(page, marker), "the old world didn't come back").toBe(0);

    // Having seen the old world there, the new one goes up on top of it, although
    // that upload still hasn't been answered.
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save & Quit to Worlds" }).click();
    await expect.poll(() => stored.length, { timeout: 15000 }).toBeGreaterThan(1);
    expect(new Set(stored)).toEqual(new Set([200])); // a refusal would mean the device took itself for another
    answer();
    await page.getByText("Roamer").click();
    await waitForGame(page);
    expect(await blockAt(page, marker)).toBe(0);

    expect(errors, "no console/page errors during the test").toEqual([]);
  } finally {
    await context.close();
  }
});
