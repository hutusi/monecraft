/**
 * Discrete player intents. Every state mutation triggered by the UI or input
 * controller goes through GameEngine.dispatch with one of these — the single
 * auditable entry point into the simulation.
 */
import type { ArmorSlot, EnchantmentId } from "@/lib/game/types";
import type { GameMode } from "@/lib/game/gameModes";
import type { Difficulty } from "@/lib/game/difficulties";

/**
 * Slot indices passed to `moveStack` at or above this base address the open
 * chest (local index = value - base); below it they address the player
 * inventory. This lets one move command span both grids.
 */
export const CONTAINER_SLOT_BASE = 1000;

export type Command =
  | { type: "selectSlot"; index: number }
  | { type: "toggleInventory" }
  /** Close the open panel. Unlike the toggle it is safe to repeat, which is what a client telling a server needs. */
  | { type: "closePanels" }
  | { type: "toggleAdvancements" }
  | { type: "craft"; recipeId: string }
  | { type: "swapSlots"; from: number; to: number }
  | { type: "moveStack"; from: number; to: number }
  | { type: "toggleEquipArmor"; index: number }
  | { type: "unequipArmor"; slot: ArmorSlot }
  | { type: "eatFood" }
  | { type: "drinkPotion" }
  | { type: "enchant"; enchant: EnchantmentId }
  | { type: "anvilCombine" }
  | { type: "anvilRepair" }
  | { type: "anvilRename"; name: string }
  | { type: "grindstoneStrip" }
  | { type: "placeBlock" }
  | { type: "attack" }
  | { type: "toggleFlight" }
  | { type: "creativeGiveItem"; itemId: string }
  | { type: "setGameMode"; mode: GameMode }
  | { type: "setDifficulty"; difficulty: Difficulty }
  | { type: "unstuck" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "toggleDebug" }
  | { type: "toggleCameraView" }
  | { type: "respawn" }
  | { type: "dismissVictory" }
  /** Get out of bed before the fade starts (multiplayer: stop waiting on the others). */
  | { type: "wakeUp" };
