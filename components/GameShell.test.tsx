import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import GameShell from "@/components/GameShell";
import { writeSessionPointer } from "@/lib/game/activeSession";
import { gzipJson } from "@/lib/game/cloudSaves";
import { WORLDGEN_VERSION } from "@/lib/game/config";
import { worldSaves } from "@/lib/game/saveStore";

/**
 * Opening a cloud-linked world while this device's storage misbehaves. The trap
 * is a read that fails and then "succeeds" with nothing: taken at its word, that
 * boots an empty world whose first push carries a valid revision and replaces
 * the account's save. So: the game must not start, and the player is told.
 */
describe("a cloud-linked world whose local copy can't be read", () => {
  const originalFetch = globalThis.fetch;
  let read: Mock<typeof worldSaves.read>;
  let spies: Array<{ mockRestore(): void }>;
  let requests: string[];

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    const profile = { id: "p1", name: "Tester", skinId: "default", createdAt: 1 };
    const world = { id: "w1", profileId: "p1", name: "Home", seed: 7, worldgenVersion: WORLDGEN_VERSION, createdAt: 1, lastPlayedAt: 1, cloudId: "c1" };
    localStorage.setItem("minecraft_profiles_v1", JSON.stringify({ version: 1, profiles: [profile], activeProfileId: "p1" }));
    localStorage.setItem("minecraft_worlds_v1", JSON.stringify({ version: 1, worlds: [world] }));
    localStorage.setItem("minecraft_cloud_rev_w1", "4");
    requests = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${url}`);
      await Bun.sleep(20); // as in life, the answer is not there yet when the request is
      const cloudSave = { version: 18, seed: 7, changes: [], players: [] };
      return new Response((await gzipJson(cloudSave)) as BodyInit, { headers: { "x-save-revision": "4" } });
    }) as unknown as typeof fetch;
    read = spyOn(worldSaves, "read").mockResolvedValue(null);
    spies = [
      read,
      spyOn(worldSaves, "write").mockResolvedValue(undefined),
      spyOn(worldSaves, "migrateAll").mockResolvedValue(undefined),
      spyOn(console, "error").mockImplementation(() => {})
    ];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    globalThis.fetch = originalFetch;
    localStorage.clear();
    sessionStorage.clear();
  });

  const blocked = async () => {
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't be reached");
    expect(document.querySelector(".world-loading")).toBeNull();
  };

  test("opened from the menu, it stays closed until the read works again", async () => {
    read.mockRejectedValueOnce(new Error("storage hiccup")); // then: "no save here"
    render(<GameShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Play locally" }));
    await user.click(await screen.findByTestId("profile-p1"));
    await user.click(await screen.findByTestId("world-w1"));
    await blocked();
    expect(requests.filter((request) => request.startsWith("PUT"))).toEqual([]);

    // Now it reads as empty for real: the cloud copy comes down first.
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(worldSaves.write).toHaveBeenCalledTimes(1));
    expect(requests).toEqual(["GET /api/worlds/c1/save"]);
  });

  test("resumed after a reload, it asks the cloud instead of trusting an empty second read", async () => {
    writeSessionPointer({ profileId: "p1", worldId: "w1" });
    read.mockRejectedValueOnce(new Error("storage hiccup"));
    render(<GameShell />);
    await waitFor(() => expect(worldSaves.write).toHaveBeenCalledTimes(1));
    expect(requests).toEqual(["GET /api/worlds/c1/save"]);
  });
});
