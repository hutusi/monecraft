import { describe, expect, mock, test } from "bun:test";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import GameCrashed from "@/components/game/GameCrashed";

describe("GameCrashed", () => {
  test("offers a reload and the way back, and is honest about what reloading brings back", async () => {
    const onReload = mock();
    const onQuitToWorlds = mock();
    const { rerender } = render(<GameCrashed rewinds={false} onReload={onReload} onQuitToWorlds={onQuitToWorlds} />);
    expect(screen.getByRole("alert").textContent).toContain("pick up where you left off");
    rerender(<GameCrashed rewinds onReload={onReload} onQuitToWorlds={onQuitToWorlds} />);
    expect(screen.getByRole("alert").textContent).toContain("15 seconds earlier");

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Reload world" }));
    await user.click(screen.getByRole("button", { name: "Back to worlds" }));
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onQuitToWorlds).toHaveBeenCalledTimes(1);
  });

  test("an online world is on the server: only the way back", () => {
    render(<GameCrashed rewinds={false} onQuitToWorlds={mock()} />);
    expect(screen.getByRole("alert").textContent).toContain("safe on the server");
    expect(screen.queryByRole("button", { name: "Reload world" })).toBeNull();
  });
});
