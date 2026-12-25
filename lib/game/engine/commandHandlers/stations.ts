import {
  canMaterialRepair,
  combineSlots,
  findSacrificeIndex,
  isAnvilGear,
  materialRepair,
  repairMaterialFor,
  sanitizeCustomName,
  wouldCombineHelp
} from "@/lib/game/anvil";
import { ANVIL_COMBINE_COST_LEVELS, ANVIL_RENAME_COST_LEVELS, ANVIL_REPAIR_COST_LEVELS, ENCHANT_COST_LEVELS } from "@/lib/game/config";
import { applyEnchant, canEnchant } from "@/lib/game/enchantments";
import { canInteract } from "@/lib/game/gameModes";
import { canStripEnchantments, enchantRefund, stripEnchantments } from "@/lib/game/grindstone";
import * as inv from "@/lib/game/inventory";
import { createEmptySlot } from "@/lib/game/items";
import { RECIPES } from "@/lib/game/recipes";
import { tradeProfession } from "@/lib/game/trades";
import { isUsingStation } from "../players";
import { spendXpLevels } from "../systems/xp";
import type { CommandHandlers } from "./types";

export const stationCommands = {
  craft({ player, emit }, command) {
    const recipe = RECIPES.find((entry) => entry.id === command.recipeId);
    if (!recipe || player.isDead || !canInteract(player.gameMode)) return;
    // Station recipes (e.g. furnace smelting) require that station to be open.
    // The UI gates these too, but dispatch is the spoofable surface to guard.
    if (recipe.station && recipe.station !== player.craftingStation) return;
    // A villager trade additionally requires the open villager's profession —
    // you can't craft a blacksmith trade while talking to a farmer.
    if (recipe.station === "villager" && tradeProfession(recipe.id) !== player.activeVillagerProfession) return;
    const next = inv.craft(player.inventory, recipe);
    if (!next) return;
    player.inventory = next;
    // A broadly-useful craft signal: drives items_crafted + the craft/brew/trade
    // advancements. Station recipes still emit `smelted` for the audio director.
    emit({ type: "crafted", recipeId: recipe.id });
    if (recipe.station) emit({ type: "smelted" });
  },

  enchant({ player, emit }, command) {
    // Only at an open enchanting table; applies to the selected item instance.
    if (!isUsingStation(player, "enchanting")) return;
    const slot = player.inventory[player.selectedSlot];
    if (!canEnchant(slot, command.enchant)) return;
    if (!spendXpLevels(player, ENCHANT_COST_LEVELS)) return; // too few levels
    const next = [...player.inventory];
    next[player.selectedSlot] = applyEnchant(slot, command.enchant);
    player.inventory = next;
    emit({ type: "enchanted", enchant: command.enchant });
  },

  anvilCombine({ player, emit }) {
    // Combine a duplicate of the selected gear into it: repair + merge enchants.
    if (!isUsingStation(player, "anvil")) return;
    const i = player.selectedSlot;
    const target = player.inventory[i];
    if (!isAnvilGear(target)) return;
    const sacrifice = findSacrificeIndex(player.inventory, i);
    if (sacrifice < 0 || !wouldCombineHelp(target, player.inventory[sacrifice])) return;
    if (!spendXpLevels(player, ANVIL_COMBINE_COST_LEVELS)) return;
    const next = [...player.inventory];
    next[i] = combineSlots(target, player.inventory[sacrifice]);
    next[sacrifice] = createEmptySlot();
    player.inventory = next;
    emit({ type: "anvilCombined" });
  },

  anvilRepair({ player, emit }) {
    // Repair the selected gear by consuming one unit of its tier material.
    if (!isUsingStation(player, "anvil")) return;
    const i = player.selectedSlot;
    const target = player.inventory[i];
    if (!canMaterialRepair(target, player.inventory)) return;
    const material = repairMaterialFor(target)!;
    if (!spendXpLevels(player, ANVIL_REPAIR_COST_LEVELS)) return;
    const consumed = inv.adjustSlotCount(player.inventory, material, -1);
    if (!consumed) return; // belt-and-braces: canMaterialRepair already verified stock
    consumed[i] = materialRepair(target);
    player.inventory = consumed;
    emit({ type: "anvilRepaired" });
  },

  anvilRename({ player, emit }, command) {
    // Rename the selected durable item (or clear the name with "").
    if (!isUsingStation(player, "anvil")) return;
    const slot = player.inventory[player.selectedSlot];
    if (!isAnvilGear(slot)) return;
    const name = sanitizeCustomName(command.name);
    if ((slot.customName ?? "") === name) return; // no-op: nothing to charge for
    if (!spendXpLevels(player, ANVIL_RENAME_COST_LEVELS)) return;
    const next = [...player.inventory];
    next[player.selectedSlot] = { ...slot, customName: name || undefined };
    player.inventory = next;
    emit({ type: "anvilRenamed" });
  },

  grindstoneStrip({ player, emit }) {
    // Strip the selected gear's enchantments, refunding XP for them.
    if (!isUsingStation(player, "grindstone")) return;
    const slot = player.inventory[player.selectedSlot];
    if (!canStripEnchantments(slot)) return;
    player.xp += enchantRefund(slot);
    const next = [...player.inventory];
    next[player.selectedSlot] = stripEnchantments(slot);
    player.inventory = next;
    emit({ type: "grindstoneStripped" });
  }
} satisfies Partial<CommandHandlers>;
