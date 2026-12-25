import { afterEach, beforeEach, describe, expect, type Mock, mock, spyOn, test } from "bun:test";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import WorldSaveGate from "@/components/WorldSaveGate";
import { UnreadableSaveError } from "@/lib/game/save";
import { worldSaves } from "@/lib/game/saveStore";
import type { SaveData } from "@/lib/game/types";

const save = { version: 18, seed: 7, changes: [], players: [] } as unknown as SaveData;

/**
 * What matters here is what does NOT happen: the game mounting on a failed read
 * is what used to overwrite the save, so every failure asserts `children` was
 * never called.
 */
describe("WorldSaveGate", () => {
  // Installed per test and restored: worldSaves and console are shared with every
  // other suite in the run.
  let read: Mock<typeof worldSaves.read>;
  let consoleError: Mock<typeof console.error>;
  beforeEach(() => {
    read = spyOn(worldSaves, "read");
    consoleError = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    read.mockRestore();
    consoleError.mockRestore();
  });

  function setup(props: Partial<Parameters<typeof WorldSaveGate>[0]> = {}) {
    const children = mock((loaded: SaveData | null) => <div>playing {loaded ? loaded.seed : "fresh"}</div>);
    const onRetry = mock();
    const onBack = mock();
    render(
      <WorldSaveGate worldId="w1" worldName="Home" onRetry={onRetry} onBack={onBack} {...props}>
        {children}
      </WorldSaveGate>
    );
    return { children, onRetry, onBack };
  }

  test("mounts the game with the save, or with null when no save exists", async () => {
    read.mockResolvedValue(save);
    setup();
    expect(await screen.findByText("playing 7")).toBeTruthy();

    read.mockResolvedValue(null);
    setup();
    expect(await screen.findByText("playing fresh")).toBeTruthy();
  });

  test("an unreadable save never mounts the game, and offers retry and the way back", async () => {
    read.mockRejectedValue(new UnreadableSaveError("newer"));
    const { children, onRetry, onBack } = setup({ onLoadCloud: mock(async () => {}) });
    expect(await screen.findByText(/newer version of Monecraft/)).toBeTruthy();
    expect(children).not.toHaveBeenCalled();
    // The local copy is intact, just too new — replacing it is never the answer.
    expect(screen.queryByRole("button", { name: "Load cloud copy" })).toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(screen.getByRole("button", { name: "Back to worlds" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  test("an unexpected read error blocks too", async () => {
    read.mockRejectedValue(new Error("boom"));
    const { children } = setup();
    expect(await screen.findByText(/couldn't be reached/)).toBeTruthy();
    expect(children).not.toHaveBeenCalled();
  });

  test("blocked upstream: reports it without reading, and doesn't offer the cloud copy that failed", () => {
    const { children } = setup({ blocked: { reason: "corrupt", copy: "cloud" }, onLoadCloud: mock(async () => {}) });
    expect(screen.getByRole("alert").textContent).toContain("damaged");
    expect(screen.queryByRole("button", { name: "Load cloud copy" })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(children).not.toHaveBeenCalled();
  });

  test("blocked by a damaged local copy: the cloud one can still replace it", () => {
    setup({ blocked: { reason: "corrupt", copy: "local" }, onLoadCloud: mock(async () => {}) });
    expect(screen.getByRole("button", { name: "Load cloud copy" })).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });

  test("a damaged local copy can be replaced from the cloud, and a failure says so", async () => {
    read.mockRejectedValue(new UnreadableSaveError("corrupt"));
    const onLoadCloud = mock(() => Promise.reject(new Error("offline")));
    setup({ onLoadCloud });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Load cloud copy" }));
    expect(onLoadCloud).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("cloud copy couldn't be loaded"));
    expect((screen.getByRole("button", { name: "Load cloud copy" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
