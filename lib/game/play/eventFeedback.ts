import type { AttributedGameEvent, PlayerId } from "@/lib/game/engine/state";
import { ITEM_DEF_BY_ID } from "@/lib/game/items";
import type { DimensionId } from "@/lib/game/types";

/** What the shell does about an event, besides handing it to the renderer and the audio. */
export type EventFeedback = {
  /** A message for the player, shown for `toastMs` (the toaster's default when absent). */
  toast?: string;
  toastMs?: number;
  /** Drop every held key, so nothing keeps walking or mining into what comes next. */
  clearKeys?: boolean;
  /** Leave gameplay capture: there is something on screen to click. */
  freeCursor?: boolean;
  /** Swing the arm in first person. */
  swing?: boolean;
};

/** The player at this screen in an online world. Null = single-player. */
export type Viewer = { readonly playerId: PlayerId; playerName(id: PlayerId): string };

const NOTHING: EventFeedback = {};
/** A panel or an end-of-game screen came up without a key press to free the cursor for it. */
const PANEL_UP: EventFeedback = { clearKeys: true, freeCursor: true };

const SLEEP_DENIED = { daylight: "You can only sleep at night", dimension: "You can't sleep here", hostiles: "Monsters are nearby" } as const;

const itemLabel = (itemId: string): string => ITEM_DEF_BY_ID[itemId]?.label ?? itemId;
const ownTrip = (target: DimensionId): EventFeedback => ({ toast: target === "nether" ? "Entering the Nether…" : "Returning home…", toastMs: 2000 });

/** Pure: the same event always asks for the same thing. Events not listed are for the eyes and ears only. */
export function eventFeedback(event: AttributedGameEvent, viewer: Viewer | null): EventFeedback {
  switch (event.type) {
    // The pause command ignores the first three, so losing the lock doesn't open the menu
    // on top. The other two were opened with a click; the inventory key frees the cursor itself.
    case "died":
    case "gameOver":
    case "bossDefeated":
    case "openedStation":
    case "openedContainer":
      return PANEL_UP;
    case "respawned":
      return { clearKeys: true };
    case "attackSwung":
      return { swing: true };

    case "breakBlocked":
      return { toast: "Not enough room to empty the chest" };
    case "sleepDenied":
      return { toast: SLEEP_DENIED[event.reason] };
    case "portalDenied":
      // "online" is defensive: replicas never light a portal themselves, the server does.
      return { toast: event.reason === "online" ? "Portals can't be lit from here" : "The frame is incomplete" };
    case "summonFailed":
      return { toast: "The totem lies dormant — a beast already walks" };

    case "dimensionTravel":
      // Online the session announces the trip itself, as the playerDimension below.
      return viewer ? NOTHING : ownTrip(event.target);
    case "playerDimension":
      if (!viewer) return NOTHING;
      if (event.playerId === viewer.playerId) return ownTrip(event.dimension);
      return {
        toast: `${viewer.playerName(event.playerId)} ${event.dimension === "nether" ? "entered the Nether" : "returned to the Overworld"}`,
        toastMs: 2000
      };

    case "pickedUp":
      return { toast: event.items.map((drop) => `+${drop.count} ${itemLabel(drop.itemId)}`).join(", ") };
    case "fishingCaught": {
      // Common fish and junk stay diegetic (splash and sound); only the rare treasure earns a toast.
      const treasure = event.items.find((drop) => drop.itemId === "emerald");
      return treasure ? { toast: `Reeled in treasure: ${itemLabel(treasure.itemId)}!` } : NOTHING;
    }
    case "advancementUnlocked":
      return { toast: `Advancement Unlocked: ${event.name}`, toastMs: 2400 };

    case "raidStarted":
      return { toast: `A raid is coming — defend the village! (${event.totalWaves} waves)`, toastMs: 2400 };
    case "raidFailed":
      return { toast: "A raid is already underway" };
    case "raidWaveStarted":
      return { toast: `Raid wave ${event.wave} / ${event.totalWaves}`, toastMs: 1800 };
    case "raidWon":
      return { toast: "The village holds! Raid defended.", toastMs: 2400 };
    case "raidLost":
      return { toast: "The village has fallen...", toastMs: 2400 };

    default:
      return NOTHING;
  }
}
