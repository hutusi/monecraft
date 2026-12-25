import { expect, test } from "bun:test";
import { createToaster } from "./toaster";

function recorded() {
  const shown: string[] = [];
  return { shown, toaster: createToaster((text) => shown.push(text)) };
}

test("a message clears itself", async () => {
  const { shown, toaster } = recorded();
  toaster.show("Saved", 5);
  await Bun.sleep(15);
  expect(shown).toEqual(["Saved", ""]);
});

test("an earlier message's timer doesn't wipe the one that replaced it", async () => {
  const { shown, toaster } = recorded();
  toaster.show("Saved", 5);
  toaster.show("Advancement Unlocked", 200);
  await Bun.sleep(20);
  expect(shown).toEqual(["Saved", "Advancement Unlocked"]);
  toaster.dispose();
});

test("a lasting message stays, even past the clear of the one before it", async () => {
  const { shown, toaster } = recorded();
  toaster.show("Saved", 5);
  toaster.show("Resetting...", null);
  await Bun.sleep(20);
  expect(shown).toEqual(["Saved", "Resetting..."]);
});

test("disposing cancels the clear: there is no screen left to clear", async () => {
  const { shown, toaster } = recorded();
  toaster.show("Saved", 5);
  toaster.dispose();
  await Bun.sleep(15);
  expect(shown).toEqual(["Saved"]);
});
