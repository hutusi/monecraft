import type { Page, WebSocket } from "@playwright/test";
import { acquirePointerLock, calmDaytime, expect, test } from "./helpers";
import { createOnlineProfile, signUp, waitForOnlineGame } from "./onlineHelpers";

/** The seeded world's name (helpers.ts). */
const WORLD = "Test World";

/** Places a block in the air above the player: an edit nothing else would make. */
const placeMarker = (page: Page) =>
  page.evaluate(() => {
    const { state } = window.__monecraft!.engine;
    const cell = { x: Math.floor(state.player.position.x), y: Math.floor(state.player.position.y) + 20, z: Math.floor(state.player.position.z) };
    state.blockChanges.set(cell.x, cell.y, cell.z, 3); // 3 = Stone
    return cell;
  });

const blockAt = (page: Page, cell: { x: number; y: number; z: number }) =>
  page.evaluate(({ x, y, z }) => window.__monecraft!.engine.state.world.get(x, y, z), cell);

const reloadedWorld = async (page: Page) => {
  await page.getByRole("button", { name: "Reload world" }).click();
  await page.waitForFunction(() => window.__monecraft !== undefined && window.__monecraft.renderer.renderedTriangles() > 0, undefined, { timeout: 30000 });
};

test.describe("when something goes wrong", () => {
  test.use({ allowErrors: true });

  test("a drawing error stops the game with a way back, and loses nothing", async ({ gamePage: page }) => {
    const cell = await placeMarker(page);
    await page.evaluate(() => {
      window.__monecraft!.renderer.render = () => {
        throw new Error("broken on purpose");
      };
    });
    const panel = page.getByRole("alert").filter({ hasText: "The game stopped unexpectedly" });
    await expect(panel).toContainText("pick up where you left off");
    await reloadedWorld(page);
    expect(await blockAt(page, cell)).toBe(3);
  });

  test("a simulation error never saves the state it left behind", async ({ gamePage: page }) => {
    const cell = await page.evaluate(() => {
      const { engine } = window.__monecraft!;
      const { state } = engine;
      const spot = { x: Math.floor(state.player.position.x), y: Math.floor(state.player.position.y) + 20, z: Math.floor(state.player.position.z) };
      engine.step = () => {
        state.blockChanges.set(spot.x, spot.y, spot.z, 3); // half of a change…
        throw new Error("broken on purpose"); // …and never the other half
      };
      return spot;
    });
    await expect(page.getByRole("alert").filter({ hasText: "last save" })).toBeVisible();
    // Leaving through the menus must not save it either.
    await page.getByRole("button", { name: "Back to worlds" }).click();
    await page.getByTestId("world-e2e-world").click();
    await page.waitForFunction(() => window.__monecraft !== undefined, undefined, { timeout: 30000 });
    expect(await blockAt(page, cell)).toBe(0);
  });

  test("losing the graphics pauses the game, and it draws again once they are back", async ({ gamePage: page }) => {
    await calmDaytime(page);
    await acquirePointerLock(page);
    await page.evaluate(() => {
      const gl = window.__monecraft!.renderer.domElement.getContext("webgl2")!;
      const extension = gl.getExtension("WEBGL_lose_context")!;
      (window as unknown as { giveBack: () => void }).giveBack = () => extension.restoreContext();
      extension.loseContext();
    });
    const notice = page.getByText("The graphics were interrupted");
    await expect(notice).toBeVisible();
    await expect(page.getByRole("button", { name: "Back to Game" })).toBeVisible();
    await page.evaluate(() => (window as unknown as { giveBack: () => void }).giveBack());
    await expect(notice).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__monecraft!.renderer.renderedTriangles())).toBeGreaterThan(0);
  });

  // The error panel stays up until the player reads it; everyone else in the
  // world shouldn't have an empty shell standing around until then.
  test("an online world is left as soon as the game can't go on, or can't start", async ({ page }) => {
    const sockets: WebSocket[] = [];
    page.on("websocket", (socket) => void (socket.url().endsWith("/ws") && sockets.push(socket)));
    await page.goto("/");
    await signUp(page, "Gone", `gone-${Date.now().toString(36)}@example.com`);
    await createOnlineProfile(page, "Gone");
    await page.getByTestId("new-online-world").click();
    await page.getByLabel("World name").fill("Left Behind");
    await page.getByRole("button", { name: "Create World" }).click();
    await waitForOnlineGame(page);
    expect(sockets.map((socket) => socket.isClosed())).toEqual([false]);

    await page.evaluate(() => {
      window.__monecraft!.renderer.render = () => {
        throw new Error("broken on purpose");
      };
    });
    await expect(page.getByRole("alert").filter({ hasText: "The game stopped unexpectedly" })).toBeVisible();
    await expect.poll(() => sockets.map((socket) => socket.isClosed())).toEqual([true]);

    await page.getByRole("button", { name: "Back to worlds" }).click();
    await page.evaluate(() => {
      const getContext = HTMLCanvasElement.prototype.getContext as (this: HTMLCanvasElement, type: string, ...rest: unknown[]) => unknown;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        return type.startsWith("webgl") ? null : getContext.call(this, type, ...rest);
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
    await page.getByTestId(/^online-world-/).click();
    await expect(page.getByText("Could not start the 3D renderer")).toBeVisible({ timeout: 30000 });
    await expect.poll(() => sockets.map((socket) => socket.isClosed())).toEqual([true, true]);
  });
});

test.describe("when the game can't be downloaded", () => {
  // The service worker would answer from its cache, which is its job.
  test.use({ allowErrors: true, serviceWorkers: "block" });

  test("the page says so, and trying again goes straight into the world", async ({ gamePage: page }) => {
    const menuHtml = await (await page.request.get("/")).text();
    let reachable = false;
    await page.route("**/_next/static/chunks/**", (route) => {
      const partOfMenu = menuHtml.includes(new URL(route.request().url()).pathname);
      return reachable || partOfMenu ? route.continue() : route.abort();
    });
    await page.reload();
    await expect(page.getByText("The game couldn't be downloaded")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Check your connection" })).toBeVisible();
    reachable = true;
    await page.getByRole("button", { name: "Try again" }).click();
    await page.waitForFunction(() => window.__monecraft !== undefined, undefined, { timeout: 30000 });
  });

  // Joining first left the player standing in the shared world behind an error
  // screen, so nothing may connect until the game can be shown.
  test("an online world isn't joined", async ({ page }) => {
    const gameSockets: string[] = [];
    page.on("websocket", (socket) => void (socket.url().endsWith("/ws") && gameSockets.push(socket.url())));
    let blocked = 0;
    await page.route("**/_next/static/chunks/**", async (route) => {
      const response = await route.fetch();
      // Only the game's own screens: the network code still arrives.
      if (!(await response.text()).includes("The game stopped unexpectedly")) return route.fulfill({ response });
      blocked += 1;
      return route.abort();
    });
    await page.goto("/");
    await signUp(page, "Stranded", `stranded-${Date.now().toString(36)}@example.com`);
    await createOnlineProfile(page, "Stranded");
    await page.getByTestId("new-online-world").click();
    await page.getByLabel("World name").fill("Out of Reach");
    await page.getByRole("button", { name: "Create World" }).click();
    await expect(page.getByRole("alertdialog", { name: "Connection failed" })).toContainText("the game couldn't be downloaded", { timeout: 15000 });
    expect(blocked).toBeGreaterThan(0);
    expect(gameSockets).toEqual([]);
  });
});

test("the loading screen names the world and is gone once the world is drawn", async ({ gamePage: page }) => {
  await expect(page.locator(".world-loading")).toHaveCount(0);
  // Again on a reload, with the page itself noting the moment it appears: a
  // world can open faster than a test can look.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      const cover = document.querySelector(".world-loading");
      if (!cover) return;
      observer.disconnect();
      document.documentElement.dataset.cover = `${cover.textContent} | game mounted: ${document.querySelector(".game-root") !== null}`;
    }).observe(document, { childList: true, subtree: true });
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-cover", `${WORLD}Loading world… | game mounted: false`);
  await page.waitForFunction(() => window.__monecraft !== undefined, undefined, { timeout: 30000 });
  await expect(page.locator(".world-loading")).toHaveCount(0, { timeout: 30000 });
  expect(await page.evaluate(() => window.__monecraft!.renderer.renderedTriangles())).toBeGreaterThan(0);
});
