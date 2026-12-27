import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import GameShell from "@/components/GameShell";
import { writeSessionPointer } from "@/lib/game/activeSession";
import { gzipJson } from "@/lib/game/cloudSaves";
import { WORLDGEN_VERSION } from "@/lib/game/config";
import { worldSaves } from "@/lib/game/saveStore";
import type { SaveData } from "@/lib/game/types";

/**
 * Opening a cloud-linked world while this device's storage misbehaves. The trap
 * is a read that fails and then "succeeds" with nothing: taken at its word, that
 * boots an empty world whose first push carries a valid revision and replaces
 * the account's save. So: the game must not start, and the player is told.
 */
describe("opening a cloud-linked world", () => {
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

  /** There is a local save when the world is opened; the read after that fails, so no test boots the game itself. */
  const openThenStop = () => read.mockResolvedValueOnce({ seed: 1 } as SaveData).mockRejectedValue(new Error("enough"));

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

  for (const { what, number, asks } of [
    { what: "the newest save here, it plays on from that without asking", number: 9, asks: [] },
    { what: "an older save here than the last one made, it asks the cloud, which may have that", number: 5, asks: ["GET /api/worlds/c1/save"] }
  ]) {
    test(`resumed after a reload with ${what}`, async () => {
      localStorage.setItem("minecraft_cloud_copy_w1", JSON.stringify({ id: "me", branch: 0, from: 0, last: 9, synced: 0, reset: 0 }));
      writeSessionPointer({ profileId: "p1", worldId: "w1" });
      const local = { seed: 1, origin: { copy: "me", branch: 0, number } } as SaveData;
      for (let time = 0; time < 1 + asks.length; time += 1) read.mockResolvedValueOnce(local);
      read.mockRejectedValue(new Error("enough")); // the game itself needn't boot
      render(<GameShell />);
      await screen.findByRole("alert");
      expect(requests).toEqual(asks);
    });
  }

  test("when neither save is known to be newer, the player's pick is the one that opens", async () => {
    localStorage.removeItem("minecraft_cloud_rev_w1"); // synced by a version that kept no revision
    openThenStop();
    render(<GameShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Play locally" }));
    await user.click(await screen.findByTestId("profile-p1"));
    await user.click(await screen.findByTestId("world-w1"));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("“Home” may have changed on another device");
    expect(worldSaves.write).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Load cloud copy" }));
    await waitFor(() => expect(worldSaves.write).toHaveBeenCalledWith("w1", expect.objectContaining({ version: 18 })));
    expect((await screen.findByRole("alert")).textContent).toContain("Home");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  test("a double click opens the world once", async () => {
    openThenStop();
    render(<GameShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Play locally" }));
    await user.click(await screen.findByTestId("profile-p1"));
    await user.dblClick(await screen.findByTestId("world-w1"));
    expect(screen.getByText("Opening “Home”…")).toBeTruthy();
    await screen.findByRole("alert");
    expect(requests).toEqual(["GET /api/worlds/c1/save"]);
  });
});
