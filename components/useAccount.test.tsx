import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { OnlineUser } from "@/lib/auth/client";

const ADA: OnlineUser = { id: "u1", name: "Ada", email: "ada@example.com" };
const currentUser = mock(async (): Promise<OnlineUser | null> => null);
let wentOnline = true;

void mock.module("@/lib/auth/client", () => ({
  authClient: () => ({}),
  onlineUsed: () => wentOnline,
  markOnlineUsed: () => {},
  currentUser
}));

const { useAccount } = await import("./useAccount");

describe("useAccount", () => {
  beforeEach(() => {
    wentOnline = true;
    currentUser.mockReset();
  });

  test("a browser that never went online is not asked", async () => {
    wentOnline = false;
    const { result } = renderHook(() => useAccount());
    await waitFor(() => expect(result.current.probed).toBe(true));
    expect(result.current.user).toBeNull();
    expect(currentUser).not.toHaveBeenCalled();
  });

  test("a signed-in reload never passes through 'probed, but nobody': that would flash the gate", async () => {
    currentUser.mockResolvedValue(ADA);
    const seen: string[] = [];
    renderHook(() => {
      const { user, probed } = useAccount();
      seen.push(`${probed} ${user?.name}`);
    });
    await waitFor(() => expect(seen).toContain("true Ada"));
    expect(seen).not.toContain("true undefined");
  });

  test("a failed probe counts as signed out", async () => {
    currentUser.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useAccount());
    await waitFor(() => expect(result.current.probed).toBe(true));
    expect(result.current.user).toBeNull();
  });

  test("a stalled probe opens the gate at the deadline, and its late answer still signs in", async () => {
    let answer: (user: OnlineUser) => void = () => {};
    currentUser.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const deadlines: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== 4000) return realSetTimeout(run, ms);
      deadlines.push(run);
      return 0;
    }) as typeof setTimeout);
    try {
      const { result } = renderHook(() => useAccount());
      expect(result.current.probed).toBe(false);
      await act(async () => deadlines.forEach((run) => run()));
      expect(result.current).toMatchObject({ probed: true, user: null });
      await act(async () => answer(ADA));
      expect(result.current.user).toEqual(ADA);
    } finally {
      timeout.mockRestore();
    }
  });

  test("signing out elsewhere closes the door to the local worlds, which only leads back to an account", async () => {
    currentUser.mockResolvedValue(ADA);
    const { result } = renderHook(() => useAccount());
    await waitFor(() => expect(result.current.user).toEqual(ADA));
    act(() => result.current.setBrowsingLocal(true));
    currentUser.mockResolvedValue(null);
    await act(() => result.current.refresh());
    expect(result.current).toMatchObject({ user: null, browsingLocal: false });
  });
});
