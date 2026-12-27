import { cloudSaves, type CloudSaves } from "@/lib/game/cloudSaves";
import type { GameEngine } from "@/lib/game/engine/GameEngine";
import { worldSaves, type WorldSaveStore } from "@/lib/game/saveStore";
import type { SaveData } from "@/lib/game/types";
import type { Toaster } from "./toaster";

/**
 * Everything that writes one mounted world's save: to this device, and for a
 * cloud-linked world to the account as well.
 *
 * Travel, Load and Reset each settle what is on disk and then remount the game
 * to boot from it. Until that remount, any other write would put the live state
 * back over it, and there are plenty that could: the autosave timer, a tab
 * switch, the teardown itself. So each of the three is a **handover**: no write
 * gets past one, and there is one at a time, or a second would end the first
 * one's protection with its own.
 */
export type WorldPersistence = {
  /** The autosave and the Save button: writes the live state and says so. */
  save(engine: SaveSource): void;
  /** The same without a word, for a moment that has its own screen. */
  saveQuietly(engine: SaveSource): void;
  /** The page may be going away: starts the write before returning. */
  flush(engine: SaveSource): void;
  /** Writes the save that boots the player in the other dimension, then remounts. */
  travel(engine: SaveSource, ...trip: Parameters<GameEngine["serializeForTravel"]>): void;
  /** Back to what is on disk, dropping everything since. */
  load(): void;
  /** Deletes the save, so the remount regenerates the world from its seed. */
  reset(): void;
  /** From here on what is on disk stands, whether that is the last good save or none at all. */
  hold(): void;
  /** The game is being torn down: one last quiet save, unless what is on disk is to stand. Ends a handover and a hold. */
  close(engine: SaveSource): void;
};

type SaveSource = Pick<GameEngine, "serialize" | "serializeForTravel">;

/** A travel, load or reset, from the request until the game closes for the remount. */
type Handover = {
  /** Still finding out whether there is anything to hand over to. */
  looking: boolean;
  remount?: ReturnType<typeof setTimeout>;
};

export function createWorldPersistence(deps: {
  worldId: string;
  /** The account's copy of this world, when it has one. */
  cloudId?: string;
  /** An online world: the game server saves it, and nothing here may. */
  serverOwned: boolean;
  say: Toaster["show"];
  /** Boot the game again from whatever is on disk now. */
  remount: () => void;
  store?: Pick<WorldSaveStore, "read" | "write" | "remove" | "flushWrite">;
  cloud?: Pick<CloudSaves, "stamp" | "upload" | "markReset">;
}): WorldPersistence {
  const { worldId, cloudId, serverOwned, say, remount, store = worldSaves, cloud = cloudSaves } = deps;
  let held = false;
  let handover: Handover | null = null;
  /** Latches once another device wins a write: from then on we'd only be overwriting theirs. */
  let cloudConflict = false;

  const mayWrite = () => !serverOwned && !held && !handover;
  /**
   * Waits for the disk, then either remounts or lets the player carry on. A game
   * closed in the meantime does neither: the shell would remount whichever world
   * is open by then.
   */
  const whenSettled = <T>(mine: Handover, work: Promise<T>, settle: (result: T) => { remountIn: number } | { stay: string; ms?: number }, failed: string) => {
    const carryOn = (why: string, ms?: number) => {
      handover = null;
      say(why, ms);
    };
    void work.then(
      (result) => {
        if (handover !== mine) return;
        const next = settle(result);
        if ("stay" in next) return carryOn(next.stay, next.ms);
        mine.looking = false;
        mine.remount = setTimeout(remount, next.remountIn); // a moment for the toast that says why
      },
      () => handover === mine && carryOn(failed)
    );
  };

  /** Every write of a linked world goes through here first, or the account's save couldn't be told from an older one. */
  const stamped = (data: SaveData) => (cloudId ? cloud.stamp(worldId, data) : data);

  /** `notify`: tell the player if another device has taken over. The next open pulls that device's save. */
  const upload = (data: SaveData, notify: boolean) => {
    if (!cloudId || cloudConflict) return;
    cloud.upload(cloudId, worldId, data, {
      notify,
      onConflict: (shouldWarn) => {
        cloudConflict = true;
        if (shouldWarn) say("This world changed on another device — your changes here won't sync. Reopen to catch up.");
      }
    });
  };

  const write = (engine: SaveSource, quiet: boolean) => {
    if (!mayWrite()) return;
    let data: SaveData;
    try {
      data = stamped(engine.serialize());
    } catch {
      if (!quiet) say("Save failed");
      return;
    }
    // Queued, latest wins. "Saved" waits until this or newer data is durable, and
    // a remount's read is ordered after it by the store.
    void store.write(worldId, data).then(
      () => quiet || say("Saved"),
      () => quiet || say("Save failed")
    );
    upload(data, !quiet);
  };

  return {
    save: (engine) => write(engine, false),
    saveQuietly: (engine) => write(engine, true),
    flush(engine) {
      if (!mayWrite()) return;
      const data = stamped(engine.serialize());
      store.flushWrite(worldId, data);
      upload(data, true);
    },
    travel(engine, target, anchor) {
      if (serverOwned || handover) return;
      handover = { looking: false }; // before the write, or a flush in between puts the pre-travel state back
      // No upload: the next autosave pushes both dimensions' sections together.
      whenSettled(handover, store.write(worldId, stamped(engine.serializeForTravel(target, anchor))), () => ({ remountIn: 60 }), "Travel failed — save error");
    },
    load() {
      if (handover) return;
      handover = { looking: true }; // before the read, or an autosave during it is what gets loaded
      whenSettled(
        handover,
        store.read(worldId),
        (save) => {
          if (!save) return { stay: "No save found", ms: 1400 };
          say("Loaded");
          return { remountIn: 120 };
        },
        "Couldn't read the save"
      );
    },
    reset() {
      if (handover) return;
      say("Resetting...", null);
      handover = { looking: false }; // before the delete, or an autosave during it brings the save back
      const takeBack = cloudId ? cloud.markReset(worldId) : null; // before the delete: the tab may close as soon as that is through
      const removed = store.remove(worldId);
      // The save is still there, whether or not the game is still open by then. Its
      // upload may have had its turn during the reset, and been dropped. One without
      // a stamp was never queued, and mustn't be: it wouldn't be known as ours again.
      const undo = async () => {
        takeBack?.();
        const save = await store.read(worldId);
        if (save?.origin) upload(save, false);
      };
      if (takeBack) removed.catch(undo).catch(() => {}); // unreadable: the next save goes up instead
      whenSettled(handover, removed, () => ({ remountIn: 500 }), "Reset failed");
    },
    hold() {
      held = true;
    },
    close(engine) {
      clearTimeout(handover?.remount);
      // A load that hasn't found a save yet has rolled nothing back, and there may
      // be none: until it has, leaving saves the session like any other time.
      if (handover?.looking) handover = null;
      write(engine, true);
      handover = null;
      held = false;
    }
  };
}
