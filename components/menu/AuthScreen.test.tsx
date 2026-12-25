import { describe, expect, mock, test } from "bun:test";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// The form talks to better-auth over fetch; swap the client module for a
// controllable fake. Mirror the module's FULL export surface — bun's
// mock.module fixes the shape for whichever test file loads first.
const fake = {
  user: null as null | { id: string; name: string; email: string },
  resetFor: null as null | string,
  resetError: null as null | { code?: string; message?: string },
  resetGate: Promise.resolve()
};
// Reads through a call so TS's flow narrowing (fake.user = null in a test)
// doesn't collapse the type at the assertion site.
const fakeUserName = () => fake.user?.name;

void mock.module("@/lib/auth/client", () => ({
  authClient: () => ({
    signUp: {
      email: async ({ email, name }: { email: string; name: string }) => {
        fake.user = { id: "u-new", name, email };
        return { error: null };
      }
    },
    signIn: {
      email: async ({ email }: { email: string }) => {
        if (email.startsWith("fail")) return { error: { message: "Invalid email or password" } };
        fake.user = { id: "u-known", name: email.split("@")[0], email };
        return { error: null };
      }
    },
    signOut: async () => {
      fake.user = null;
      return { error: null };
    },
    requestPasswordReset: async ({ email }: { email: string }) => {
      fake.resetFor = email;
      await fake.resetGate;
      return { error: fake.resetError };
    }
  }),
  onlineUsed: () => true,
  markOnlineUsed: () => {},
  currentUser: async () => fake.user
}));

const { default: AuthScreen } = await import("./AuthScreen");

describe("AuthScreen", () => {
  test("opens directly on the sign-in form — no closed state, no local-profile UI", () => {
    render(<AuthScreen onAuthChange={mock()} onBack={mock()} />);

    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy(); // the submit
    // Sign-in mode until toggled; nothing about local profiles.
    expect(screen.queryByLabelText("Display name")).toBeNull();
    expect(screen.queryByLabelText("Profile name")).toBeNull();
  });

  test("the toggle flips to the create-account form and back", async () => {
    const user = userEvent.setup();
    render(<AuthScreen onAuthChange={mock()} onBack={mock()} />);

    await user.click(screen.getByRole("button", { name: "I need an account" }));
    expect(screen.getByLabelText("Display name")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "I have an account" }));
    expect(screen.queryByLabelText("Display name")).toBeNull();
  });

  test("Back returns to the welcome gate", async () => {
    const user = userEvent.setup();
    const onBack = mock();
    render(<AuthScreen onAuthChange={mock()} onBack={onBack} />);

    await user.click(screen.getByTestId("back-to-welcome"));
    expect(onBack).toHaveBeenCalled();
  });

  test("a successful sign-in notifies the shell", async () => {
    const user = userEvent.setup();
    fake.user = null;
    const onAuthChange = mock();
    render(<AuthScreen onAuthChange={onAuthChange} onBack={mock()} />);

    await user.type(screen.getByLabelText("Email"), "keeper@example.com");
    await user.type(screen.getByLabelText("Password"), "hunter2hunter2");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(onAuthChange).toHaveBeenCalled();
    expect(fakeUserName()).toBe("keeper");
  });

  test("a failed sign-in's error clears when switching modes", async () => {
    const user = userEvent.setup();
    fake.user = null;
    render(<AuthScreen onAuthChange={mock()} onBack={mock()} />);

    await user.type(screen.getByLabelText("Email"), "fail@example.com");
    await user.type(screen.getByLabelText("Password"), "hunter2hunter2");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByText("Invalid email or password")).toBeTruthy();

    // The message was about sign-in; carrying it into the sign-up form would
    // read as a sign-up failure that never happened.
    await user.click(screen.getByRole("button", { name: "I need an account" }));
    expect(screen.queryByText("Invalid email or password")).toBeNull();
  });

  test("registering through the toggle notifies the shell too", async () => {
    const user = userEvent.setup();
    fake.user = null;
    const onAuthChange = mock();
    render(<AuthScreen onAuthChange={onAuthChange} onBack={mock()} />);

    await user.click(screen.getByRole("button", { name: "I need an account" }));
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Display name"), "Newbie");
    await user.type(screen.getByLabelText("Password"), "hunter2hunter2");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(onAuthChange).toHaveBeenCalled();
    expect(fakeUserName()).toBe("Newbie");
  });

  test("a forgotten password asks for a link, keeping the email already typed", async () => {
    const user = userEvent.setup();
    fake.resetError = null;
    render(<AuthScreen onAuthChange={mock()} onBack={mock()} />);

    await user.type(screen.getByLabelText("Email"), "keeper@example.com");
    await user.click(screen.getByRole("button", { name: "Forgot password?" }));
    expect(screen.queryByLabelText("Password")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send link" }));

    expect(fake.resetFor as string | null).toBe("keeper@example.com");
    // Never confirms that the address has an account.
    expect(screen.getByRole("status").textContent).toContain("If keeper@example.com has an account");

    await user.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });

  test("the confirmation names the address the link went to", async () => {
    const user = userEvent.setup();
    fake.resetError = null;
    let open = () => {};
    fake.resetGate = new Promise((resolve) => (open = resolve));
    render(<AuthScreen onAuthChange={mock()} onBack={mock()} />);

    await user.click(screen.getByRole("button", { name: "Forgot password?" }));
    await user.type(screen.getByLabelText("Email"), "keeper@example.com");
    await user.click(screen.getByRole("button", { name: "Send link" }));
    await user.type(screen.getByLabelText("Email"), ".au"); // while it is being sent
    open();

    expect((await screen.findByRole("status")).textContent).toContain("If keeper@example.com has an account");
  });

  test("a server without email says that reset isn't available", async () => {
    const user = userEvent.setup();
    fake.resetError = { code: "RESET_PASSWORD_DISABLED", message: "Reset password isn't enabled" };
    render(<AuthScreen onAuthChange={mock()} onBack={mock()} />);

    await user.click(screen.getByRole("button", { name: "Forgot password?" }));
    await user.type(screen.getByLabelText("Email"), "keeper@example.com");
    await user.click(screen.getByRole("button", { name: "Send link" }));
    expect(screen.getByText("Password reset isn't available on this server.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
