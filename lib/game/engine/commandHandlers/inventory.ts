import { HOTBAR_SLOTS, POISON_DURATION, ROTTEN_FLESH_POISON_CHANCE } from "@/lib/game/config";
import { canInteract } from "@/lib/game/gameModes";
import * as inv from "@/lib/game/inventory";
import { ITEM_DEF_BY_ID, maxStackSizeForItem } from "@/lib/game/items";
import type { InventorySlot } from "@/lib/game/types";
import { CONTAINER_SLOT_BASE } from "../commands";
import { canAct, closePanels } from "../players";
import type { GameState, PlayerState } from "../state";
import { restoreHunger } from "../systems/playerStats";
import { addEffect } from "../systems/statusEffects";
import type { CommandHandlers } from "./types";

export const inventoryCommands = {
  selectSlot({ player }, command) {
    if (command.index >= 0 && command.index < Math.min(HOTBAR_SLOTS, player.inventory.length)) {
      player.selectedSlot = command.index;
    }
  },

  toggleInventory({ player }) {
    if (!canInteract(player.gameMode)) return; // Spectator has no inventory
    if (player.inventoryOpen) {
      closePanels(player); // leaving the panel closes the station, trades or chest behind it
    } else {
      player.inventoryOpen = true;
      player.advancementsOpen = false; // the two full-screen overlays are mutually exclusive
    }
  },

  closePanels({ player }) {
    closePanels(player);
  },

  swapSlots({ player }, command) {
    if (!canInteract(player.gameMode)) return;
    player.inventory = inv.swapSlots(player.inventory, command.from, command.to) ?? player.inventory;
  },

  moveStack({ state, player }, command) {
    if (!canInteract(player.gameMode)) return;
    applyMoveStack(state, player, command.from, command.to);
  },

  toggleEquipArmor({ player }, command) {
    if (!canInteract(player.gameMode)) return;
    const equip = inv.toggleEquipArmor(player.inventory, player.equippedArmor, command.index);
    if (equip) {
      player.inventory = equip.slots;
      player.equippedArmor = equip.equipped;
    }
  },

  unequipArmor({ player }, command) {
    if (!canInteract(player.gameMode)) return;
    const unequip = inv.unequipArmor(player.inventory, player.equippedArmor, command.slot);
    if (unequip) {
      player.inventory = unequip.slots;
      player.equippedArmor = unequip.equipped;
    }
  },

  eatFood({ state, player, emit, rng }) {
    if (!canAct(state, player)) return;
    const slot = player.inventory[player.selectedSlot];
    if (!slot?.id || slot.kind !== "food" || !slot.hunger || slot.count <= 0) return;
    const next = inv.adjustSlotCount(player.inventory, slot.id, -1, player.selectedSlot);
    if (!next) return;
    player.inventory = next;
    player.hunger = restoreHunger(player.hunger, slot.hunger);
    // Rotten flesh sometimes poisons — a never-lethal nibble of risk on the
    // most desperate food. Uses the injected rng so the roll is deterministic.
    if (slot.id === "rotten_flesh" && rng() < ROTTEN_FLESH_POISON_CHANCE) {
      addEffect(player, "poison", POISON_DURATION);
    }
    emit({ type: "ateFood" });
  },

  drinkPotion({ state, player, emit }) {
    if (!canAct(state, player)) return;
    const slot = player.inventory[player.selectedSlot];
    if (!slot?.id || !slot.effect || slot.count <= 0) return;
    const next = inv.adjustSlotCount(player.inventory, slot.id, -1, player.selectedSlot);
    if (!next) return;
    player.inventory = next;
    addEffect(player, slot.effect.id, slot.effect.durationSeconds);
    emit({ type: "drankPotion" });
  },

  creativeGiveItem({ player }, command) {
    // Pulls a full stack from the creative palette into the inventory
    // (lowest empty slot first, so it lands on the hotbar). Creative only.
    if (player.gameMode !== "creative" || !ITEM_DEF_BY_ID[command.itemId]) return;
    player.inventory = inv.adjustSlotCount(player.inventory, command.itemId, maxStackSizeForItem(command.itemId), player.selectedSlot) ?? player.inventory;
  }
} satisfies Partial<CommandHandlers>;

/**
 * Moves a slot between the player inventory and the open chest. Indices at or
 * above CONTAINER_SLOT_BASE address the container; below it, the inventory.
 * Writes back whichever of the two arrays the move touched.
 */
function applyMoveStack(state: GameState, player: PlayerState, from: number, to: number): void {
  const openIndex = player.openContainerIndex;
  const container = openIndex !== null ? state.containers.get(openIndex) : undefined;
  const resolve = (index: number): { arr: InventorySlot[]; local: number } | null => {
    if (index >= CONTAINER_SLOT_BASE) return container ? { arr: container, local: index - CONTAINER_SLOT_BASE } : null;
    return { arr: player.inventory, local: index };
  };
  const a = resolve(from);
  const b = resolve(to);
  if (!a || !b) return;
  const moved = inv.moveStack(a.arr, a.local, b.arr, b.local);
  if (!moved) return;

  // Resolve each side's destination BEFORE writing: the first write reassigns
  // player.inventory, which would make a later `arr === player.inventory` check
  // stale and misroute an inventory↔inventory move into the open chest.
  const aIsInventory = a.arr === player.inventory;
  const bIsInventory = b.arr === player.inventory;
  const writeBack = (isInventory: boolean, next: InventorySlot[]): void => {
    if (isInventory) player.inventory = next;
    else if (openIndex !== null) state.containers.set(openIndex, next);
  };
  writeBack(aIsInventory, moved.a);
  writeBack(bIsInventory, moved.b);
}
