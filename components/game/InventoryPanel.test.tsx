import { describe, expect, mock, test } from "bun:test";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import InventoryPanel from "@/components/game/InventoryPanel";
import { CHEST_SLOTS, INVENTORY_SLOTS } from "@/lib/game/config";
import { CONTAINER_SLOT_BASE } from "@/lib/game/engine/commands";
import { createEmptyArmorEquipment, createEmptySlot, createSlot } from "@/lib/game/items";
import { RECIPES } from "@/lib/game/recipes";
import type { InventorySlot, Recipe } from "@/lib/game/types";

function makeInventory(...items: Array<[string, number] | null>): InventorySlot[] {
  const slots = Array.from({ length: INVENTORY_SLOTS }, () => createEmptySlot());
  items.forEach((item, i) => {
    if (item) slots[i] = createSlot(item[0], item[1]);
  });
  return slots;
}

type PanelProps = Parameters<typeof InventoryPanel>[0];

function renderPanel(shown: Partial<PanelProps["snapshot"]> = {}) {
  const snapshot: PanelProps["snapshot"] = {
    inventory: makeInventory(["dirt", 10], ["stone", 5], ["helmet", 1]),
    equippedArmor: createEmptyArmorEquipment(),
    selectedSlot: 0,
    craftingStation: null,
    activeVillagerProfession: null,
    gameMode: "survival",
    container: null,
    xpLevel: 0,
    ...shown
  };
  const actions = {
    swapSlots: mock(),
    moveStack: mock(),
    toggleEquipArmor: mock(),
    unequipArmor: mock(),
    craft: mock(),
    enchant: mock(),
    anvilCombine: mock(),
    anvilRepair: mock(),
    anvilRename: mock(),
    grindstoneStrip: mock(),
    giveItem: mock()
  };
  render(<InventoryPanel snapshot={snapshot} actions={actions} />);
  return actions;
}

/** An inventory with exactly what a recipe costs. */
const ingredientsOf = (recipe: Recipe) => makeInventory(...recipe.cost.map((cost): [string, number] => [cost.slotId, cost.count]));

function slotButtons() {
  // Inventory slot wells, excluding the armor column and recipe entries.
  return screen.getAllByRole("button").filter((button) => button.className.includes("inv-slot") && !button.className.includes("armor-slot"));
}

function recipeOrder() {
  // The recipe entries in DOM order, identified by their aria-label (the recipe label).
  return screen
    .getAllByRole("button")
    .filter((button) => button.className.includes("recipe-entry"))
    .map((button) => button.getAttribute("aria-label"));
}

describe("InventoryPanel", () => {
  test("renders all inventory slots plus recipe buttons", () => {
    renderPanel();
    expect(slotButtons()).toHaveLength(INVENTORY_SLOTS);
    expect(screen.getByRole("button", { name: "2 Wood -> 4 Planks" })).toBeTruthy();
  });

  test("recipes are grouped under category headers in the fixed display order", () => {
    renderPanel();
    const headers = screen.getAllByText(/^(Tools|Weapons|Armor|Building|Food|Materials|Smelting|Trades)$/).map((el) => el.textContent);
    // Every group is present (each category has at least one recipe) and ordered.
    expect(headers).toEqual(["Tools", "Weapons", "Armor", "Building", "Food", "Materials", "Smelting", "Trades"]);
  });

  test("craftable-now recipes sort above locked ones within a group", () => {
    const stone = RECIPES.find((recipe) => recipe.id === "stone_pickaxe")!;
    const wood = RECIPES.find((recipe) => recipe.id === "wood_pickaxe")!;
    renderPanel({ inventory: ingredientsOf(stone) });
    const order = recipeOrder();
    // Both are Tools; only the stone pickaxe is craftable, so it floats above the wood one.
    expect(order.indexOf(stone.label)).toBeLessThan(order.indexOf(wood.label));
  });

  test("slots are ordered storage first, hotbar row last, with icons and counts", () => {
    renderPanel();
    const slots = slotButtons();
    // DOM order: the 27 storage slots (indices 9..35) render above the hotbar row (0..8).
    expect(slots[27].getAttribute("aria-label")).toBe("Slot 1: Dirt");
    // Dirt appears as the slot icon and again inside recipe ingredients.
    expect(screen.getAllByAltText("Dirt").length).toBeGreaterThan(0);
    expect(screen.getByText("10")).toBeTruthy(); // the dirt stack count
  });

  test("clicking two slots swaps them via swapSlots", async () => {
    const user = userEvent.setup();
    const actions = renderPanel();
    const slots = slotButtons();

    await user.click(slots[0]); // pending — first storage slot, inventory index 9
    expect(slots[0].className).toContain("pending");
    await user.click(slots[1]);
    expect(actions.swapSlots).toHaveBeenCalledWith(9, 10);
  });

  test("clicking the same slot twice cancels the pending selection", async () => {
    const user = userEvent.setup();
    const actions = renderPanel();
    const slots = slotButtons();

    await user.click(slots[0]);
    await user.click(slots[0]);
    expect(slots[0].className).not.toContain("pending");
    expect(actions.swapSlots).not.toHaveBeenCalled();

    await user.click(slots[1]); // a fresh click starts a new pending selection
    expect(actions.swapSlots).not.toHaveBeenCalled();
  });

  test("clicking an armor item toggles equipment instead of swapping", async () => {
    const user = userEvent.setup();
    const actions = renderPanel();
    const slots = slotButtons();

    await user.click(slots[27 + 2]); // the helmet sits in hotbar slot 2
    expect(actions.toggleEquipArmor).toHaveBeenCalledWith(2);
    expect(actions.swapSlots).not.toHaveBeenCalled();
  });

  test("worn armor is shown in its armor slot with durability and unequips on click", async () => {
    const user = userEvent.setup();
    const actions = renderPanel({ equippedArmor: { ...createEmptyArmorEquipment(), helmet: createSlot("helmet", 1) } });
    const helmetSlot = screen.getByRole("button", { name: "Helmet: Helmet" });
    expect(helmetSlot.className).toContain("filled");
    await user.hover(helmetSlot);
    expect(screen.getByText("Durability 260 / 260")).toBeTruthy(); // surfaced in the hover tooltip
    await user.click(helmetSlot);
    expect(actions.unequipArmor).toHaveBeenCalledWith("helmet");
  });

  test("unequipping clears a pending grid selection (no stale source left active)", async () => {
    const user = userEvent.setup();
    const actions = renderPanel({ equippedArmor: { ...createEmptyArmorEquipment(), helmet: createSlot("helmet", 1) } });
    const slots = slotButtons();
    await user.click(slots[0]); // select a source slot → pending
    expect(slots[0].className).toContain("pending");
    await user.click(screen.getByRole("button", { name: "Helmet: Helmet" })); // unequip
    expect(actions.unequipArmor).toHaveBeenCalledWith("helmet");
    expect(slots[0].className).not.toContain("pending"); // pending was cleared
    expect(actions.swapSlots).not.toHaveBeenCalled();
  });

  test("empty armor slots show a ghost icon and ignore clicks", async () => {
    const user = userEvent.setup();
    const actions = renderPanel();
    const bootsSlot = screen.getByRole("button", { name: "Boots: empty" });
    await user.click(bootsSlot);
    expect(actions.toggleEquipArmor).not.toHaveBeenCalled();
  });

  test("unaffordable recipes are aria-disabled and swallow the craft click; affordable ones fire", async () => {
    const user = userEvent.setup();
    const planks = RECIPES.find((recipe) => recipe.id === "planks")!;
    const actions = renderPanel({ inventory: ingredientsOf(planks) });

    // Not the native `disabled` attribute (it would suppress the hover tooltip);
    // the row stays a live button but the handler no-ops when unaffordable.
    const planksButton = screen.getByRole("button", { name: planks.label }) as HTMLButtonElement;
    const glassButton = screen.getByRole("button", { name: "4 Sand -> 2 Glass" }) as HTMLButtonElement;
    expect(planksButton.disabled).toBe(false);
    expect(planksButton.getAttribute("aria-disabled")).toBe("false");
    expect(glassButton.getAttribute("aria-disabled")).toBe("true");
    expect(glassButton.className).toContain("is-disabled");

    await user.click(planksButton);
    expect(actions.craft).toHaveBeenCalledWith(planks);
    await user.click(glassButton); // unaffordable → guarded
    expect(actions.craft).toHaveBeenCalledTimes(1);
  });

  test("a furnace recipe is locked (aria-disabled) with no station open", async () => {
    const user = userEvent.setup();
    const cook = RECIPES.find((recipe) => recipe.id === "cook_chicken")!;
    const actions = renderPanel({ craftingStation: null, inventory: ingredientsOf(cook) }); // only the furnace is missing
    const button = screen.getByRole("button", { name: cook.label });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await user.click(button);
    expect(actions.craft).not.toHaveBeenCalled();
  });

  test("a furnace recipe unlocks when the furnace is open", async () => {
    const user = userEvent.setup();
    const cook = RECIPES.find((recipe) => recipe.id === "cook_chicken")!;
    const actions = renderPanel({ craftingStation: "furnace", inventory: ingredientsOf(cook) });
    const button = screen.getByRole("button", { name: cook.label });
    expect(button.getAttribute("aria-disabled")).toBe("false");
    await user.click(button);
    expect(actions.craft).toHaveBeenCalledWith(cook);
  });

  test("an open villager shows only its profession's trades", () => {
    renderPanel({ craftingStation: "villager", activeVillagerProfession: "farmer" });
    expect(screen.queryByRole("button", { name: "6 Wheat -> 1 Emerald" })).not.toBeNull(); // a farmer trade
    expect(screen.queryByRole("button", { name: "1 Gold Ore -> 1 Emerald" })).toBeNull(); // a blacksmith trade — hidden
  });

  test("hovering an unaffordable recipe shows missing ingredients and how to obtain them", async () => {
    const user = userEvent.setup();
    const bed = RECIPES.find((recipe) => recipe.id === "bed")!; // 3 wool + 3 planks
    renderPanel({ inventory: makeInventory(["planks", 3]) }); // the planks, but no wool

    await user.hover(screen.getByRole("button", { name: bed.label }));
    expect(screen.getByText(/^Wool\s+0 \/ 3 \(need 3 more\)$/)).toBeTruthy();
    expect(screen.getByText(/^Planks\s+3 \/ 3 ✓$/)).toBeTruthy();
    expect(screen.getByText("→ Wool: Hunt a sheep")).toBeTruthy(); // the obtain hint
  });

  test("hovering a station-locked recipe explains which station it needs", async () => {
    const user = userEvent.setup();
    const cook = RECIPES.find((recipe) => recipe.id === "cook_chicken")!;
    renderPanel({ craftingStation: null });
    await user.hover(screen.getByRole("button", { name: cook.label }));
    expect(screen.getByText("Requires Furnace")).toBeTruthy();
  });

  test("the anvil panel shows a hint when the selected slot isn't gear", () => {
    renderPanel({ craftingStation: "anvil", selectedSlot: 0 }); // dirt selected
    expect(screen.getByText(/Select a tool, weapon, or armor/)).toBeTruthy();
  });

  test("the anvil panel offers repair/combine/rename for the selected gear", () => {
    renderPanel({ craftingStation: "anvil", inventory: makeInventory(["diamond_sword", 1]), selectedSlot: 0 });
    expect(screen.getByText("Anvil")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Combine duplicate/ })).toBeTruthy();
    expect(screen.getByLabelText("Custom item name")).toBeTruthy();
  });

  test("the grindstone panel offers to remove enchantments from enchanted gear", () => {
    const enchanted = { ...createSlot("diamond_sword", 1), enchantments: [{ id: "sharpness" as const, level: 2 }] };
    renderPanel({ craftingStation: "grindstone", inventory: [enchanted], selectedSlot: 0 });
    expect(screen.getByText("Grindstone")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Remove enchantments/ })).toBeTruthy();
  });

  test("an open chest renders its grid as an extra row of slots", () => {
    renderPanel({ container: Array.from({ length: CHEST_SLOTS }, () => createEmptySlot()) });
    expect(screen.getByTestId("chest-grid")).toBeTruthy();
    expect(slotButtons()).toHaveLength(INVENTORY_SLOTS + CHEST_SLOTS);
  });

  test("moving an item from inventory into the chest calls moveStack, not swapSlots", async () => {
    const user = userEvent.setup();
    const actions = renderPanel({ container: Array.from({ length: CHEST_SLOTS }, () => createEmptySlot()) });
    await user.click(screen.getByRole("button", { name: "Slot 1: Dirt" })); // inventory index 0
    await user.click(screen.getByRole("button", { name: "Chest slot 1: empty" })); // chest index 0
    expect(actions.moveStack).toHaveBeenCalledWith(0, CONTAINER_SLOT_BASE);
    expect(actions.swapSlots).not.toHaveBeenCalled();
  });
});
