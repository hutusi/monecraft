import { describe, expect, test } from "bun:test";
import { staticAssets } from "@/components/gameBundle";

describe("staticAssets", () => {
  test("picks this site's build files out of everything the page loaded, once each", () => {
    const origin = "https://game.example";
    const chunk = `${origin}/_next/static/chunks/game.js`;
    expect(staticAssets([chunk, `${origin}/api/worlds`, chunk, "https://other.example/_next/static/chunks/game.js", `${origin}/sw.js`], origin)).toEqual([
      chunk
    ]);
  });
});
