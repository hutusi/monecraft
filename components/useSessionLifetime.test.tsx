import { describe, expect, mock, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import { useSessionLifetime } from "@/components/useSessionLifetime";

describe("useSessionLifetime", () => {
  const setup = () => {
    const session = { dispose: mock() };
    return { session, ...renderHook(({ current }) => useSessionLifetime(current), { initialProps: { current: session as typeof session | null } }) };
  };

  test("keeps the session while its screen stays, whatever else re-renders", () => {
    const { session, rerender } = setup();
    rerender({ current: session });
    expect(session.dispose).not.toHaveBeenCalled();
  });

  test("closes it when the screen is left", () => {
    const { session, rerender } = setup();
    rerender({ current: null });
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  test("closes it when the page goes down around it", () => {
    const { session, unmount } = setup();
    unmount();
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });
});
