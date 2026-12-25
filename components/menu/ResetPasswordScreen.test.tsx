import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

type Answer = { error: null | { code?: string; message?: string } };
let answer: () => Promise<Answer>;
const resetPassword = mock<(input: { newPassword: string; token: string }) => Promise<Answer>>(() => answer());

// The module's full export surface: bun fixes the shape for the first loader.
void mock.module("@/lib/auth/client", () => ({
  authClient: () => ({ resetPassword }),
  onlineUsed: () => false,
  markOnlineUsed: () => {},
  currentUser: async () => null
}));

const { default: ResetPasswordScreen } = await import("./ResetPasswordScreen");

beforeEach(() => {
  resetPassword.mockClear();
  answer = async () => ({ error: null });
  window.location.hash = "#token-1";
});

afterEach(() => {
  window.location.hash = "";
});

const submit = async (password = "a new password") => {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("New password"), password);
  await user.click(screen.getByRole("button", { name: "Change password" }));
};

describe("ResetPasswordScreen", () => {
  test("changes the password with the link's token", async () => {
    render(<ResetPasswordScreen />);
    await submit();
    expect(resetPassword).toHaveBeenCalledWith({ newPassword: "a new password", token: "token-1" });
    expect(screen.getByText("Password changed")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the game" }).getAttribute("href")).toBe("/");
  });

  test("a used or expired link says how to get a new one", async () => {
    answer = async () => ({ error: { code: "INVALID_TOKEN", message: "Invalid token" } });
    render(<ResetPasswordScreen />);
    await submit();
    expect(screen.getByText("This link doesn't work")).toBeTruthy();
    expect(screen.queryByLabelText("New password")).toBeNull();
  });

  test("a newer link opened in the same tab gets its own try", async () => {
    answer = async () => ({ error: { code: "INVALID_TOKEN", message: "Invalid token" } });
    render(<ResetPasswordScreen />);
    await submit();
    act(() => {
      window.location.hash = "#token-2";
      window.dispatchEvent(new Event("hashchange"));
    });
    expect(screen.getByLabelText("New password")).toBeTruthy();
  });

  test("a newer link also works after a finished reset", async () => {
    render(<ResetPasswordScreen />);
    await submit();
    act(() => {
      window.location.hash = "#token-2";
      window.dispatchEvent(new Event("hashchange"));
    });
    await submit("yet another password");
    expect(resetPassword).toHaveBeenLastCalledWith({ newPassword: "yet another password", token: "token-2" });
  });

  test("a late answer for an older link doesn't touch the newer one", async () => {
    let finish: (answer: Answer) => void = () => {};
    answer = () => new Promise((resolve) => (finish = resolve));
    render(<ResetPasswordScreen />);
    await submit();
    act(() => {
      window.location.hash = "#token-2";
      window.dispatchEvent(new Event("hashchange"));
    });
    await act(async () => finish({ error: null }));
    expect(screen.queryByText("Password changed")).toBeNull();
    expect((screen.getByRole("button", { name: "Change password" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("an address without a token never shows the form", () => {
    window.location.hash = "";
    render(<ResetPasswordScreen />);
    expect(screen.getByText("This link doesn't work")).toBeTruthy();
  });

  test("no connection keeps the form, to try again", async () => {
    answer = async () => {
      throw new Error("offline");
    };
    render(<ResetPasswordScreen />);
    await submit();
    expect(screen.getByText(/Couldn't reach the server/)).toBeTruthy();
    answer = async () => ({ error: null });
    await userEvent.setup().click(screen.getByRole("button", { name: "Change password" }));
    expect(screen.getByText("Password changed")).toBeTruthy();
  });
});
