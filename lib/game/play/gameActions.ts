import type { Difficulty } from "@/lib/game/difficulties";
import type { Command } from "@/lib/game/engine/commands";
import type { GameMode } from "@/lib/game/gameModes";
import type { ArmorSlot, EnchantmentId, Recipe } from "@/lib/game/types";

/** What the page's buttons ask of the engine: one function for each command they send. */
export function createGameActions(dispatch: (command: Command) => void) {
  return {
    selectSlot: (index: number) => dispatch({ type: "selectSlot", index }),
    swapSlots: (from: number, to: number) => dispatch({ type: "swapSlots", from, to }),
    /** Also reaches across to an open chest, whose slots are offset by CONTAINER_SLOT_BASE. */
    moveStack: (from: number, to: number) => dispatch({ type: "moveStack", from, to }),
    toggleEquipArmor: (index: number) => dispatch({ type: "toggleEquipArmor", index }),
    unequipArmor: (slot: ArmorSlot) => dispatch({ type: "unequipArmor", slot }),
    /** Creative: a full stack from the palette. */
    giveItem: (itemId: string) => dispatch({ type: "creativeGiveItem", itemId }),

    craft: (recipe: Recipe) => dispatch({ type: "craft", recipeId: recipe.id }),
    enchant: (enchant: EnchantmentId) => dispatch({ type: "enchant", enchant }),
    anvilCombine: () => dispatch({ type: "anvilCombine" }),
    anvilRepair: () => dispatch({ type: "anvilRepair" }),
    anvilRename: (name: string) => dispatch({ type: "anvilRename", name }),
    grindstoneStrip: () => dispatch({ type: "grindstoneStrip" }),

    toggleAdvancements: () => dispatch({ type: "toggleAdvancements" }),
    toggleCameraView: () => dispatch({ type: "toggleCameraView" }),
    setGameMode: (mode: GameMode) => dispatch({ type: "setGameMode", mode }),
    setDifficulty: (difficulty: Difficulty) => dispatch({ type: "setDifficulty", difficulty }),
    unstuck: () => dispatch({ type: "unstuck" }),
    respawn: () => dispatch({ type: "respawn" }),
    dismissVictory: () => dispatch({ type: "dismissVictory" })
  };
}

export type GameActions = ReturnType<typeof createGameActions>;
