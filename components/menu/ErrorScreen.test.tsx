import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { render, screen } from "@testing-library/react";
import ErrorScreen from "@/components/menu/ErrorScreen";

describe("ErrorScreen", () => {
  let consoleError: Mock<typeof console.error>;
  beforeEach(() => {
    consoleError = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => consoleError.mockRestore());

  test("reports the error and offers a way out", () => {
    const error = new Error("boom");
    render(<ErrorScreen error={error} />);
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to the menu" })).toBeTruthy();
    expect(consoleError).toHaveBeenCalledWith("the page failed:", error);
  });

  test("a failed download is called what it is", () => {
    render(<ErrorScreen error={Object.assign(new Error("Failed to load chunk"), { name: "ChunkLoadError" })} />);
    expect(screen.getByText("The game couldn't be downloaded")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Check your connection");
  });
});
