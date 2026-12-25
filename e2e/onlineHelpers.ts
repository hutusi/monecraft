import { expect, type Page } from "@playwright/test";

/**
 * Shared plumbing for the two-browser online journeys (multiplayer.e2e.ts,
 * nether-online.e2e.ts): the account/registration menu walk and the "booted,
 * synced, drawing" bar every online entry must clear. Extracted verbatim from
 * the co-op journey so both specs drive the identical real stack.
 */

/**
 * Context viewport for the two-browser journeys. They run TWO live software-GL
 * render loops at once on the CI runner (which has no GPU), and raster cost
 * scales with pixels — a reduced viewport vs the 1280×720 default cuts each
 * page's render CPU ~2.6×, which is what keeps the rAF-driven pose stream,
 * mining progress, and prediction reconciliation running at real time under
 * load. These specs assert on `window.__monecraft` engine state, never pixels.
 * 640×360 proved TOO small — the Create World menu flow breaks below the
 * short-viewport breakpoints — so 800×450 is the floor that still menus.
 */
export const TWO_BROWSER_VIEWPORT = { width: 800, height: 450 };

/** Console/page errors collected like the smoke fixture does (favicon 404 is noise). */
export function watchErrors(page: Page, sink: string[]): void {
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    if (message.text().includes("Failed to load resource") && message.location().url.endsWith("/favicon.ico")) return;
    sink.push(`${message.text()} (${message.location().url})`);
  });
  page.on("pageerror", (error) => sink.push(String(error)));
}

/** Booted, synced, and drawing: the bar every online entry must clear. */
export async function waitForOnlineGame(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__monecraft !== undefined, undefined, { timeout: 30000 });
  await page.waitForFunction(() => window.__monecraft!.net?.status() === "online", undefined, { timeout: 30000 });
  await page.waitForFunction(() => window.__monecraft!.renderer.renderedTriangles() > 0, undefined, { timeout: 30000 });
}

/** Registers a fresh account: welcome gate's "Sign in" → auth screen → sign-up. */
export async function signUp(page: Page, name: string, email: string): Promise<void> {
  // Each player signs up from an address of their own, as they would in life.
  // The auth server allows 3 sign-ups per 10 s per address, and two two-player
  // specs back to back on one machine make four.
  const part = () => Math.floor(Math.random() * 256);
  await page.setExtraHTTPHeaders({ "x-forwarded-for": `10.${part()}.${part()}.${part()}` });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "I need an account" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Display name").fill(name);
  await page.getByLabel("Password").fill("hunter2hunter2");
  await page.getByRole("button", { name: "Create account" }).click();
}

/** From the account home, creates an online profile and enters its world list. */
export async function createOnlineProfile(page: Page, name: string): Promise<void> {
  // Sign-up → session probe → account home spans two network hops.
  await expect(page.getByText("Online Profiles")).toBeVisible({ timeout: 15000 });
  await page.getByTestId("new-online-profile").click();
  await page.getByLabel("Profile name").fill(name);
  // exact: "Create account" (form) and "Create World" share the substring.
  await page.getByRole("button", { name: "Create", exact: true }).click();
}

/**
 * Waits until the WITNESS's replica shows the PLACER at the placer's own local
 * pose — proof the pose has round-tripped placer → server → witness, so the
 * server's next command raycast (a placeBlock, or the `mineHeld` stream) runs
 * from the very aim the script computed. A blind post-aim sleep is NOT enough on
 * a loaded CI runner: the 20 Hz pose stream can lag the scripted aim by whole
 * seconds, and the server then acts on a STALE look direction. Tolerances sit
 * well above the wire quantization (2 decimals position, 3 decimals angles); yaw
 * compares wrap-aware. The witness renders remotes 125–450 ms in the past, which
 * the poll simply rides out. Callers that also hold a stronger downstream gate
 * (a held dig, placeAt's retry rounds) wrap this in try/catch as a best-effort
 * accelerator; the timeout defaults to the historic 5 s.
 */
export async function poseSettled(placer: Page, witness: Page, timeout = 5000): Promise<void> {
  const want = await placer.evaluate(() => {
    const p = window.__monecraft!.engine.state.player;
    return { x: p.position.x, y: p.position.y, z: p.position.z, yaw: p.yaw, pitch: p.pitch };
  });
  await expect
    .poll(
      () =>
        witness.evaluate((w) => {
          const s = window.__monecraft!.engine.state;
          // With exactly two players, "the other one" is the placer — no id plumbing.
          const remote = [...s.players.values()].find((p) => p !== s.player);
          if (!remote) return Number.POSITIVE_INFINITY;
          const wrap = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
          const posDrift = Math.hypot(remote.position.x - w.x, remote.position.y - w.y, remote.position.z - w.z);
          return posDrift + wrap(remote.yaw, w.yaw) + wrap(remote.pitch, w.pitch);
        }, want),
      { timeout }
    )
    .toBeLessThan(0.08);
}

/**
 * Moves the (flying) player in ≤1-block hops. The 20 Hz pose stream keeps
 * `elapsed` at one tick server-side, so each pose may move at most
 * ~FLY_SPEED×1.6×0.05+0.5 ≈ 1.3 blocks — a bigger hop is refused and
 * force-posed back, which is exactly the stall this helper must avoid.
 */
export async function flyTo(page: Page, target: { x: number; y: number; z: number }, stepSize = 1, ignoreY = false): Promise<void> {
  let lastDist = Infinity;
  let stalled = 0;
  for (let hop = 0; hop < 400; hop += 1) {
    const dist = await page.evaluate(
      ({ t, stepSize: size, ignoreY: flat }) => {
        const p = window.__monecraft!.engine.state.player;
        const dx = t.x - p.position.x;
        const dy = flat ? 0 : t.y - p.position.y;
        const dz = t.z - p.position.z;
        const d = Math.hypot(dx, dy, dz);
        if (d < 0.3) return 0;
        const step = Math.min(size, d);
        p.position.set(p.position.x + (dx / d) * step, p.position.y + (dy / d) * step, p.position.z + (dz / d) * step);
        p.velocity.set(0, 0, 0);
        return d;
      },
      { t: target, stepSize, ignoreY }
    );
    if (dist === 0) return;
    // Collision stall (a canopy or ledge the site scan couldn't see): the
    // physics keeps pushing the hop back. Dodge up-and-sideways and re-run —
    // the straight line re-forms from the new spot.
    stalled = lastDist - dist < 0.05 ? stalled + 1 : 0;
    lastDist = dist;
    if (stalled >= 5) {
      stalled = 0;
      lastDist = Infinity;
      await page.evaluate((h) => {
        const p = window.__monecraft!.engine.state.player;
        p.position.set(p.position.x + (h % 2 === 0 ? 0.8 : -0.8), p.position.y + 1.5, p.position.z);
        p.velocity.set(0, 0, 0);
      }, hop);
    }
    await page.waitForTimeout(120); // let the pose stream carry the hop
  }
  const debug = await page.evaluate(() => {
    const s = window.__monecraft!.engine.state;
    const p = s.player;
    const cell = { x: Math.floor(p.position.x), y: Math.floor(p.position.y), z: Math.floor(p.position.z) };
    return {
      pos: { x: p.position.x, y: p.position.y, z: p.position.z },
      isFlying: p.isFlying,
      dimension: s.dimension,
      status: window.__monecraft!.net?.status(),
      blockAt: s.world.get(cell.x, cell.y, cell.z),
      blockBelow: s.world.get(cell.x, cell.y - 1, cell.z)
    };
  });
  throw new Error(`could not reach ${JSON.stringify(target)}; player=${JSON.stringify(debug)}`);
}

/**
 * Ground movement: sub-clamp steps (a NON-flying player's per-pose allowance
 * is under a block at the 20 Hz cadence) on the XZ plane only — gravity owns
 * y, and chasing a captured y that physics has since settled away from would
 * stall forever against the ground.
 */
export const walkTo = (page: Page, target: { x: number; y: number; z: number }) => flyTo(page, target, 0.8, true);

/**
 * Walks the player off its current column onto a nearby one whose top solid
 * block has clear air above — a guaranteed straight-down dig target. Both
 * players spawn at the SAME deterministic center-land point (findSpawnOnLand),
 * so once one digs a shaft the other can fall into it, over the aquifer the
 * shaft reached, where digging straight down finds only air and water. Call
 * this while the ground is still pristine (before the other player digs) and
 * before any simulated latency, so the walk syncs cleanly. `highestSolidY`
 * skips water/air, so the surface is always solid; in Creative the break is
 * instant regardless of tool, so any solid surface is diggable.
 */
export async function walkToDiggableGround(page: Page): Promise<void> {
  const site = await page.evaluate(() => {
    const s = window.__monecraft!.engine.state;
    const p = s.player;
    const sx = Math.round(p.position.x);
    const sz = Math.round(p.position.z);
    const clearSurface = (x: number, z: number) => {
      if (x < 2 || z < 2 || x >= s.world.sizeX - 2 || z >= s.world.sizeZ - 2) return null;
      const y = s.world.highestSolidY(x, z); // highest SOLID block — never water/air
      return s.world.get(x, y + 1, z) === 0 && s.world.get(x, y + 2, z) === 0 ? { x, y, z } : null;
    };
    for (let r = 4; r <= 24; r += 1) {
      for (const [dx, dz] of [
        [r, 0],
        [0, r],
        [-r, 0],
        [0, -r],
        [r, r],
        [-r, -r],
        [r, -r],
        [-r, r]
      ] as const) {
        const hit = clearSurface(sx + dx, sz + dz);
        if (hit) return hit;
      }
    }
    return null;
  });
  if (!site) throw new Error("no clear solid-surface column within 24 blocks to dig on");
  await walkTo(page, { x: site.x + 0.5, y: site.y + 1, z: site.z + 0.5 });
}

/** Aims the replica player's eye ray at a world point (yaw/pitch convention from lookDirection). */
export async function aimAt(page: Page, target: { x: number; y: number; z: number }): Promise<void> {
  await page.evaluate((t) => {
    const s = window.__monecraft!.engine.state;
    const eye = { x: s.player.position.x, y: s.player.position.y + 1.62, z: s.player.position.z };
    const dx = t.x - eye.x;
    const dy = t.y - eye.y;
    const dz = t.z - eye.z;
    const len = Math.hypot(dx, dy, dz);
    s.player.pitch = Math.asin(dy / len);
    s.player.yaw = Math.atan2(-dx, -dz);
  }, target);
}

/**
 * Places the selected block at a cell through the REAL wire path (aim → the
 * routed placeBlock cmd → server raycast → journal broadcast) and confirms it
 * on the OTHER player's replica — the placer's own world can briefly show an
 * optimistic prediction the server rejected, but only a server-confirmed edit
 * ever reaches the witness. Aim candidates cover the two support geometries:
 * onto the top face of the block below, or out of a horizontal neighbor's
 * side face. Each dispatch is gated on poseSettled (see above), and the whole
 * candidate list gets three rounds before giving up.
 */
export async function placeAt(
  placer: Page,
  witness: Page,
  cell: { x: number; y: number; z: number },
  blockId: number,
  aims: Array<{ x: number; y: number; z: number }>
): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    for (const aim of aims) {
      await aimAt(placer, aim);
      try {
        await poseSettled(placer, witness);
      } catch {
        /* stream is crawling — the dispatch below still gets its chance */
      }
      await placer.evaluate(() => window.__monecraft!.net!.dispatch({ type: "placeBlock" }));
      // Fast path: the witness's replica saw the journal broadcast.
      try {
        await expect.poll(() => witness.evaluate((c) => window.__monecraft!.engine.state.world.get(c.x, c.y, c.z), cell), { timeout: 6000 }).toBe(blockId);
        return;
      } catch {
        /* the ray clipped a different face — or the witness is sluggish */
      }
      // Fallback: the placer's own view is server-confirmed once the block
      // outlives the prediction window (PREDICTION_TIMEOUT_MAX_MS) — an
      // unconfirmed optimistic edit reverts by then, so a survivor is truth
      // even when the witness page is being starved by the runner. Ignition's
      // two-page portal poll still guarantees end-to-end replication.
      const readCell = () => placer.evaluate((c) => window.__monecraft!.engine.state.world.get(c.x, c.y, c.z), cell);
      if ((await readCell()) === blockId) {
        await placer.waitForTimeout(5500);
        if ((await readCell()) === blockId) return;
      }
    }
  }
  const debug = await placer.evaluate((c) => {
    const s = window.__monecraft!.engine.state;
    const p = s.player;
    return {
      pose: { x: p.position.x, y: p.position.y, z: p.position.z, yaw: p.yaw, pitch: p.pitch },
      placerSees: s.world.get(c.x, c.y, c.z),
      held: p.inventory[p.selectedSlot]?.id ?? null,
      net: window.__monecraft!.net?.status()
    };
  }, cell);
  throw new Error(`could not place block ${blockId} at ${JSON.stringify(cell)}; placer=${JSON.stringify(debug)}`);
}

/**
 * Puts a creative-palette item IN HAND: give → swap into a hotbar slot →
 * select. creativeGiveItem fills the lowest empty slot, which on a fresh
 * player is BEYOND the hotbar (the starter kit fills slots 0–8), and
 * selectSlot refuses non-hotbar indices — so the swap is load-bearing. Every
 * step round-trips the server (the SelfDelta echoes confirm).
 */
export async function holdItem(page: Page, itemId: string, hotbarIndex: number): Promise<void> {
  // creativeGiveItem is not a LOCAL_COMMAND and has no optimistic path, so the
  // item appears only after a full cmd → server → SelfDelta → client round-trip.
  // On a build-slammed shared runner that echo can lag well past the 10 s a
  // single poll once allowed (the rest of the suite budgets 30–45 s for such
  // hops). Re-dispatch across three ~10 s rounds — the way placeAt retries — so
  // one slow or dropped echo self-heals instead of failing the run. A duplicate
  // give (if the first was merely slow) is harmless: it fills another slot and
  // findIndex still returns the first.
  const slotOf = () => page.evaluate((id) => window.__monecraft!.engine.state.player.inventory.findIndex((slot) => slot?.id === id), itemId);
  let gave = false;
  for (let round = 0; round < 3 && !gave; round += 1) {
    await page.evaluate((id) => window.__monecraft!.net!.dispatch({ type: "creativeGiveItem", itemId: id }), itemId);
    try {
      await expect.poll(slotOf, { timeout: 10000 }).toBeGreaterThanOrEqual(0);
      gave = true;
    } catch {
      if (round === 2) throw new Error(`creativeGiveItem "${itemId}" never echoed after 3 dispatches`);
    }
  }
  await page.evaluate(
    ({ id, to }) => {
      const s = window.__monecraft!.engine.state;
      const from = s.player.inventory.findIndex((slot) => slot?.id === id);
      if (from !== to) window.__monecraft!.net!.dispatch({ type: "swapSlots", from, to });
      window.__monecraft!.net!.dispatch({ type: "selectSlot", index: to });
    },
    { id: itemId, to: hotbarIndex }
  );
  // 30 s like the suite's other network-hop polls: the swap + select is another
  // server round-trip, and this fires right after the portal build has hammered
  // the shared server.
  await expect
    .poll(() => page.evaluate((to) => window.__monecraft!.engine.state.player.inventory[to]?.id ?? null, hotbarIndex), { timeout: 30000 })
    .toBe(itemId);
}
