/** One message on screen at a time. */
export type Toaster = {
  /** Replaces whatever is showing. It clears itself after `ms`; `null` leaves it up until the next message. */
  show(text: string, ms?: number | null): void;
  /** Cancels the pending clear, for when the screen it belongs to goes away. */
  dispose(): void;
};

export const TOAST_MS = 1200;

export function createToaster(setText: (text: string) => void): Toaster {
  let clearing: ReturnType<typeof setTimeout> | undefined;
  return {
    show(text, ms = TOAST_MS) {
      // Messages often arrive in one burst (an unlock along with a pickup), and an
      // earlier, shorter timer must not wipe the message that replaced its own.
      clearTimeout(clearing);
      setText(text);
      if (ms !== null) clearing = setTimeout(() => setText(""), ms);
    },
    dispose: () => clearTimeout(clearing)
  };
}
