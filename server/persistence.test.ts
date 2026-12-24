import { describe, expect, test } from "bun:test";
import type { SaveData } from "@/lib/game/types";
import { createMemoryPersistence, MAX_DECOMPRESSED_SAVE_BYTES, parseSaveBlob } from "./persistence";

/**
 * The seam where stored bytes become engine state. Everything here is about
 * refusing bad input without taking the process down with it.
 */

const gzip = (text: string) => Bun.gzipSync(new TextEncoder().encode(text));

const minimalSave = (): SaveData => ({ version: 18, seed: 1337, changes: [], players: [] }) as unknown as SaveData;

describe("parseSaveBlob", () => {
  test("round-trips a stored save through the validation/migration chain", async () => {
    const parsed = await parseSaveBlob(gzip(JSON.stringify(minimalSave())));
    expect(parsed.seed).toBe(1337);
    expect(parsed.version).toBe(18);
  });

  test("rejects bytes that aren't gzip, and gzip that isn't a save", async () => {
    const corrupt = { name: "UnreadableSaveError", reason: "corrupt" };
    await expect(parseSaveBlob(new Uint8Array([1, 2, 3, 4]))).rejects.toMatchObject(corrupt);
    await expect(parseSaveBlob(gzip("not json at all"))).rejects.toMatchObject(corrupt);
    await expect(parseSaveBlob(gzip(JSON.stringify({ nope: true })))).rejects.toMatchObject(corrupt);
  });

  test("tells a save from a newer build apart from a damaged one", async () => {
    await expect(parseSaveBlob(gzip(JSON.stringify({ ...minimalSave(), version: 99 })))).rejects.toMatchObject({ reason: "newer" });
  });

  // Deliberately a *valid, parseable* save inflated past the cap — not garbage.
  // Garbage would prove nothing: an unbounded inflate would allocate the whole
  // thing and then still be refused by the JSON parse, so the test would pass
  // with or without the bound. Here the only thing that can refuse it is the
  // cap, and the pair below pins it: same bytes, bigger cap, parses fine.
  test("refuses to inflate past its cap (decompression bomb)", async () => {
    const bomb = gzip(JSON.stringify({ ...minimalSave(), pad: "x".repeat(8 * 1024 * 1024) }));
    expect(bomb.byteLength).toBeLessThan(64 * 1024); // ~8 MiB of heap from a few KiB of stored bytes

    await expect(parseSaveBlob(bomb, 1024 * 1024)).rejects.toMatchObject({ reason: "corrupt" }); // capped below it → refused
    expect((await parseSaveBlob(bomb, 16 * 1024 * 1024)).seed).toBe(1337); // capped above it → the same bytes parse
  });

  test("the default cap is generous next to a real save, but bounded", () => {
    expect(MAX_DECOMPRESSED_SAVE_BYTES).toBeGreaterThan(16 * 1024 * 1024);
    expect(MAX_DECOMPRESSED_SAVE_BYTES).toBeLessThan(256 * 1024 * 1024);
  });
});

describe("loadWorld", () => {
  test("a world with no blob has a null save; one with an unreadable blob rejects instead of claiming that", async () => {
    const persistence = createMemoryPersistence();
    expect((await persistence.loadWorld("w"))!.save).toBeNull();
    persistence.blobs.set("w", gzip("damaged"));
    await expect(persistence.loadWorld("w")).rejects.toMatchObject({ reason: "corrupt" });
  });
});
