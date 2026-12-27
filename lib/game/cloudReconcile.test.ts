import { describe, expect, test } from "bun:test";
import type { LocalSave } from "@/lib/game/cloudCopy";
import type { PullDecision } from "@/lib/game/cloudSaves";
import { UnreadableSaveError } from "@/lib/game/save";
import type { SaveData } from "@/lib/game/types";
import { reconcileCloudSave, replaceWithCloudCopy } from "./cloudReconcile";

const LOCAL = { seed: 1 } as SaveData;
const CLOUD = { seed: 2 } as SaveData;

function harness(opts: { local: SaveData | null | Error; pull: "adopt" | "keep-local" | "conflict" | Error; writeFails?: boolean; reset?: boolean }) {
  const log: string[] = [];
  const commitCursor = () => log.push("cursor");
  const name = (local: LocalSave) => (local === null ? "none" : local === "reset" ? "reset" : "saved");
  const deps = {
    store: {
      read: async () => {
        if (opts.local instanceof Error) throw opts.local;
        return opts.local;
      },
      write: async (key: string, save: SaveData) => {
        log.push(`write ${key} ${save.seed}`);
        if (opts.writeFails) throw new Error("disk full");
      },
      backup: async (key: string) => void log.push(`backup ${key}`)
    },
    cloud: {
      pull: async (cloudId: string, localKey: string, local: LocalSave): Promise<PullDecision> => {
        log.push(`pull ${cloudId} for ${localKey}, local: ${name(local)}`);
        if (opts.pull instanceof Error) throw opts.pull;
        if (opts.pull === "adopt") return { kind: "adopt", save: CLOUD, commitCursor };
        if (opts.pull === "conflict") return { kind: "conflict", cloudSave: CLOUD, commitCursor: (tookCloud) => log.push(`cursor, took cloud: ${tookCloud}`) };
        return { kind: "keep-local" };
      },
      continueFrom: (localKey: string, local: LocalSave) => void log.push(`continue ${localKey} from ${name(local)}`),
      resetStands: () => opts.reset ?? false
    }
  };
  const open = (takeCloud = false) =>
    reconcileCloudSave(
      "w1",
      "c1",
      async () => {
        log.push("ask");
        return takeCloud;
      },
      deps
    );
  return { log, open, replace: () => replaceWithCloudCopy("w1", "c1", deps) };
}

describe("opening a cloud-linked world", () => {
  test("a newer cloud save is written down before the cursor says we have it", async () => {
    const { log, open } = harness({ local: LOCAL, pull: "adopt" });
    expect(await open()).toBeUndefined();
    expect(log).toEqual(["pull c1 for w1, local: saved", "write w1 2", "cursor"]);
  });

  test("if that write fails, the cursor stays and the world still opens", async () => {
    const { log, open } = harness({ local: null, pull: "adopt", writeFails: true });
    expect(await open()).toBeUndefined();
    expect(log).toEqual(["pull c1 for w1, local: none", "write w1 2"]);
  });

  test("our own newer save is left alone", async () => {
    const { log, open } = harness({ local: LOCAL, pull: "keep-local" });
    expect(await open()).toBeUndefined();
    expect(log).toEqual(["pull c1 for w1, local: saved", "continue w1 from saved"]);
  });

  test("when nobody can tell, the player's answer decides and the cursor follows", async () => {
    const kept = harness({ local: LOCAL, pull: "conflict" });
    await kept.open(false);
    expect(kept.log.slice(1)).toEqual(["ask", "cursor, took cloud: false"]);
    const taken = harness({ local: LOCAL, pull: "conflict" });
    await taken.open(true);
    expect(taken.log.slice(1)).toEqual(["ask", "write w1 2", "cursor, took cloud: true"]);
  });

  test("with a local save, an unreachable cloud doesn't stand in the way", async () => {
    const { open } = harness({ local: LOCAL, pull: new UnreadableSaveError("unavailable") });
    expect(await open()).toBeUndefined();
  });

  // Opening in either case would boot an empty world over a save we couldn't see.
  test("without one, it does", async () => {
    const { open } = harness({ local: null, pull: new UnreadableSaveError("corrupt") });
    expect(await open()).toEqual({ reason: "corrupt", copy: "cloud" });
  });

  // Its save is gone on purpose. The empty world is what the player asked for.
  test("a world that was just reset isn't missing its save", async () => {
    const { log, open } = harness({ local: null, reset: true, pull: "keep-local" });
    expect(await open()).toBeUndefined();
    expect(log).toEqual(["pull c1 for w1, local: reset", "continue w1 from reset"]);
    const offline = harness({ local: null, reset: true, pull: new UnreadableSaveError("unavailable") });
    expect(await offline.open()).toBeUndefined();
  });

  test("an unreadable local copy blocks the world without asking the cloud", async () => {
    const { log, open } = harness({ local: new Error("storage hiccup"), pull: "adopt" });
    expect(await open()).toEqual({ reason: "unavailable", copy: "local" });
    expect(log).toEqual([]);
  });
});

describe("loading the cloud copy over a damaged local one", () => {
  test("backs the damaged one up first", async () => {
    const { log, replace } = harness({ local: LOCAL, pull: "adopt" });
    await replace();
    expect(log).toEqual(["pull c1 for w1, local: none", "backup w1", "write w1 2", "cursor"]);
  });

  test("leaves it untouched when the account has nothing to offer", async () => {
    const { log, replace } = harness({ local: LOCAL, pull: "keep-local" });
    expect(replace()).rejects.toThrow("no cloud copy");
    await Bun.sleep(0);
    expect(log).toEqual(["pull c1 for w1, local: none"]);
  });
});
