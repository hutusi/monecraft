import { knockbackBonus, lootingLevel, sharpnessBonus } from "@/lib/game/enchantments";
import * as inv from "@/lib/game/inventory";
import { canAct } from "../players";
import { trySummonBoss } from "../systems/boss";
import { isBow, tryAttackMob, tryFireBow, weaponDamage, weaponReach } from "../systems/combat";
import { tryFish } from "../systems/fishing";
import { tryFeedAimedMob, tryInteractBlock, tryTameAimedMob, tryToggleSitPet, tryTradeAimedVillager, tryUseHeldItem } from "../systems/interact";
import { placeSelectedBlock, resetMining } from "../systems/mining";
import { tryIgnitePortal } from "../systems/portal";
import { trySoundHorn } from "../systems/raid";
import { tryThrowSelectedSpear } from "../systems/spears";
import { strengthBonus } from "../systems/statusEffects";
import { tryBoardAimedVehicle, tryPlaceVehicle } from "../systems/vehicles";
import type { CommandContext, CommandHandlers } from "./types";

/**
 * What a right-click (or KeyE) can mean, in order of precedence: the first to
 * claim the click ends it, and only an unclaimed click places a block. The
 * order is the rule. A spear in hand beats everything it could be aimed at;
 * creatures and vehicles beat the block behind them; the aimed block beats the
 * held item. A treat comes before the sit toggle, so a bone tames or feeds.
 */
const RIGHT_CLICKS: ReadonlyArray<(context: CommandContext) => boolean> = [
  ({ state, player, emit, rng }) => tryThrowSelectedSpear(state, player, emit, rng),
  ({ state, player, emit, rng }) => tryTameAimedMob(state, player, emit, rng),
  ({ state, player, emit }) => tryFeedAimedMob(state, player, emit),
  ({ state, player, emit }) => tryToggleSitPet(state, player, emit),
  ({ state, player, emit }) => tryTradeAimedVillager(state, player, emit),
  // Only an authoritative engine gets here: a replica routes the click to the
  // server, which owns a mounted rider's position from then on, so no
  // client-owned pose fights it.
  ({ state, player, emit }) => tryBoardAimedVehicle(state, player, emit),
  ({ state, player, emit }) => tryInteractBlock(state, player, emit),
  ({ state, player, emit, rng, surfaceYAt }) => trySummonBoss(state, player, emit, rng, surfaceYAt),
  ({ state, player, emit }) => trySoundHorn(state, player, emit),
  ({ state, player, emit, rng }) => tryFish(state, player, emit, rng),
  ({ state, player, emit }) => tryPlaceVehicle(state, player, emit),
  ({ state, player, emit, rng, portalsEnabled }) => tryIgnitePortal(state, player, emit, portalsEnabled, rng),
  ({ state, player, emit, rng }) => tryUseHeldItem(state, player, emit, rng)
];

export const worldCommands = {
  placeBlock(context) {
    if (!canAct(context.state, context.player)) return;
    if (RIGHT_CLICKS.some((claim) => claim(context))) return;
    placeSelectedBlock(context.state, context.player, context.emit);
  },

  attack({ state, player, emit, rng, removeMobAt, mobPosOf }) {
    if (!canAct(state, player)) return;
    emit({ type: "attackSwung" });
    // A held bow fires arrows instead of meleeing; tryFireBow no-ops on
    // cooldown or with no arrows, but the swing animation still plays.
    if (isBow(player.inventory[player.selectedSlot])) {
      tryFireBow(state, player, emit, rng);
      return;
    }
    const heldWeapon = player.inventory[player.selectedSlot];
    const hitKind = tryAttackMob(
      state,
      player,
      weaponDamage(player) + strengthBonus(player) + sharpnessBonus(heldWeapon),
      removeMobAt,
      weaponReach(player),
      knockbackBonus(heldWeapon),
      lootingLevel(heldWeapon),
      mobPosOf
    );
    if (hitKind) {
      emit({ type: "mobHit", kind: hitKind });
      player.inventory = inv.consumeToolDurability(player.inventory, player.selectedSlot, 1, rng) ?? player.inventory;
      resetMining(player);
    }
  }
} satisfies Partial<CommandHandlers>;
