import { describe, expect, mock, test } from "bun:test";
import { act, render, screen } from "@testing-library/react";
import { lazy, type ReactNode } from "react";
import LoadingCover from "@/components/LoadingCover";

const tick = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe("LoadingCover", () => {
  test("is on screen before the game mounts, and leaves only when the game says it is ready", async () => {
    let ready = () => {};
    const game = mock((onReady: () => void) => {
      ready = onReady;
      return <div>the game</div>;
    });
    render(<LoadingCover worldName="Home">{game}</LoadingCover>);
    const cover = screen.getByRole("status");
    expect(cover.textContent).toContain("Home");
    expect(game).not.toHaveBeenCalled(); // mounting blocks the page: the cover must be painted first

    await tick(200);
    expect(screen.getByText("the game")).toBeTruthy();
    expect(screen.getByRole("status")).toBe(cover); // the same element, so its animation never restarts

    act(() => ready());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("the game")).toBeTruthy();
  });

  test("waits for something to mount", async () => {
    const { rerender } = render(<LoadingCover worldName="Home">{null}</LoadingCover>);
    await tick(200);
    expect(screen.getByRole("status")).toBeTruthy();
    rerender(<LoadingCover worldName="Home">{() => <div>the game</div>}</LoadingCover>);
    expect(screen.getByText("the game")).toBeTruthy();
  });

  test("covers for a game that is still downloading", async () => {
    let arrive: (module: { default: () => ReactNode }) => void = () => {};
    const Game = lazy(() => new Promise<{ default: () => ReactNode }>((resolve) => (arrive = resolve)));
    render(<LoadingCover worldName="Home">{() => <Game />}</LoadingCover>);
    await tick(200);
    expect(screen.getByRole("status")).toBeTruthy();
    await act(async () => arrive({ default: () => <div>the game</div> }));
    expect(await screen.findByText("the game")).toBeTruthy();
  });

  test("still mounts in a background tab, where no frame is ever painted", async () => {
    const original = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
    try {
      render(<LoadingCover worldName="Home">{() => <div>the game</div>}</LoadingCover>);
      await tick(200);
      expect(screen.getByText("the game")).toBeTruthy();
    } finally {
      window.requestAnimationFrame = original;
    }
  });
});
