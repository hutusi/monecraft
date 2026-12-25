import type { AttributedGameEvent, GameEvent, PlayerId } from "./state";

/**
 * Who a gameplay event concerns when several players share a world.
 *
 * - `personal`: something about the acting player's own body, screen or
 *   inventory. The shell presents these on the LOCAL player (it frees the
 *   cursor, shows a toast, swings the arm, plays the sound at their ear), so one
 *   that reaches anyone else happens to the wrong person.
 * - `world`: something others could see or hear happen.
 *
 * The record is exhaustive on purpose: a new event doesn't typecheck until
 * someone decides. When in doubt, ask what it would look like on a friend's
 * screen. A personal event must be emitted with its player (inside their step or
 * dispatch, or with an explicit actor id); without one nobody can be left out.
 * One that is both gets split: a catch is the angler's, its splash is everyone's.
 */
export const EVENT_SCOPE: Record<GameEvent["type"], "personal" | "world"> = {
  died: "personal",
  gameOver: "personal",
  respawned: "personal",
  playerHurt: "personal",
  ateFood: "personal",
  drankPotion: "personal",
  effectExpired: "personal",
  xpGained: "personal",
  jumped: "personal",
  landed: "personal",
  attackSwung: "personal",
  sleepStarted: "personal",
  sleepDenied: "personal",
  portalDenied: "personal",
  dimensionTravel: "personal",
  treasureUnearthed: "personal",
  fortressLooted: "personal",
  summonFailed: "personal",
  raidFailed: "personal",
  vehiclePlaceFailed: "personal",
  breakBlocked: "personal",
  pickedUp: "personal",
  advancementUnlocked: "personal",
  fishingCast: "personal",
  fishingBite: "personal",
  fishingCaught: "personal",
  fishingReeledEmpty: "personal",
  openedStation: "personal",
  openedContainer: "personal",
  crafted: "personal",
  smelted: "personal",
  enchanted: "personal",
  anvilCombined: "personal",
  anvilRepaired: "personal",
  anvilRenamed: "personal",
  grindstoneStripped: "personal",

  blockBroken: "world",
  blockPlaced: "world",
  mobAttacked: "world",
  mobHit: "world",
  mobDied: "world",
  mobSpawned: "world",
  mobFed: "world",
  mobBred: "world",
  mobTamed: "world",
  petSitToggled: "world",
  arrowHit: "world",
  bowFired: "world",
  bossSummoned: "world",
  bossDefeated: "world",
  explosion: "world",
  tntPrimed: "world",
  wokeUp: "world",
  playerJoined: "world",
  playerLeft: "world",
  playerDimension: "world",
  tilledSoil: "world",
  plantedSeed: "world",
  plantedSapling: "world",
  usedBoneMeal: "world",
  bucketFilled: "world",
  bucketEmptied: "world",
  lavaSolidified: "world",
  portalLit: "world",
  vehiclePlaced: "world",
  vehicleBoarded: "world",
  fishingSplash: "world",
  doorToggled: "world",
  leverToggled: "world",
  buttonPressed: "world",
  plateToggled: "world",
  detectorToggled: "world",
  lampToggled: "world",
  raidStarted: "world",
  raidWaveStarted: "world",
  raidWon: "world",
  raidLost: "world"
};

/** The events one player should hear about: everything except other players' personal ones. */
export function eventsFor(playerId: PlayerId, events: AttributedGameEvent[]): AttributedGameEvent[] {
  const isForThem = (event: AttributedGameEvent) => event.playerId === undefined || event.playerId === playerId || EVENT_SCOPE[event.type] === "world";
  return events.every(isForThem) ? events : events.filter(isForThem); // the usual tick has nothing to leave out
}
