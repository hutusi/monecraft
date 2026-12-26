import { MAX_OXYGEN } from "@/lib/game/config";
import { closePanels, hasWorldPanel } from "@/lib/game/engine/players";
import type { PlayerState } from "@/lib/game/engine/state";
import { isGameMode } from "@/lib/game/gameModes";
import {
  inventorySlotsSnapshot,
  restoreEffects,
  restoreEquippedArmor,
  restoreInventorySlots,
  restoreSelectedSlot,
  serializeEffects,
  serializeEquippedArmor,
  serializeStats
} from "@/lib/game/save";
import type { SavedStat } from "@/lib/game/types";
import { qPos } from "./codec";
import type { OpenPanel, SelfDelta } from "./protocol";

/**
 * Both ends of the SelfDelta: what the server tells a player about themselves,
 * and how their client takes it in. One entry per field, so neither end can
 * learn a field the other doesn't know.
 */

type SelfField<V> = {
  /** The value as it travels. */
  read(player: PlayerState): V;
  /** What to compare instead, when the value is costly to build or is a new object every time. */
  stamp?(player: PlayerState): unknown;
  /** Whether a change is worth sending yet. Any change is, by default. */
  worthSending?(sent: unknown, now: unknown): boolean;
  apply(self: PlayerState, value: V): void;
};

/** A mounted rider's position rides along with the mount; see buildSelfDelta. */
type PositionKey = "x" | "y" | "z";
type SelfKey = Exclude<keyof SelfDelta, PositionKey>;

/**
 * Stats the client accrues on its own (recordTick runs on the replica), so only
 * the event-driven counters it can't derive (kills, blocks mined, crafts) travel.
 */
const CLIENT_LOCAL_STATS = new Set(["play_time", "distance_walked"]);
const eventStats = (player: PlayerState): SavedStat[] => serializeStats(player.stats).filter((stat) => !CLIENT_LOCAL_STATS.has(stat.id));

/** What this player has open in the world, or null. */
function openPanelOf(player: PlayerState): OpenPanel | null {
  if (!hasWorldPanel(player)) return null;
  return { station: player.craftingStation, profession: player.activeVillagerProfession, container: player.openContainerIndex };
}

/** Exhaustive, so a new SelfDelta field fails typecheck until both ends handle it. Applied in this order. */
const SELF_FIELDS: { [K in SelfKey]-?: SelfField<Exclude<SelfDelta[K], undefined>> } = {
  inventorySlots: {
    stamp: (player) => player.inventory, // replaced on every change, never edited in place
    read: (player) => inventorySlotsSnapshot(player.inventory),
    apply: (self, inventorySlots) => {
      self.inventory = restoreInventorySlots({ id: self.id, inventorySlots }) ?? self.inventory;
    }
  },
  equippedArmor: {
    stamp: (player) => player.equippedArmor, // likewise
    read: (player) => serializeEquippedArmor(player.equippedArmor),
    apply: (self, equippedArmor) => {
      self.equippedArmor = restoreEquippedArmor({ id: self.id, equippedArmor }) ?? self.equippedArmor;
    }
  },
  selectedSlot: {
    read: (player) => player.selectedSlot,
    apply: (self, selectedSlot) => {
      self.selectedSlot = restoreSelectedSlot({ id: self.id, selectedSlot }) ?? self.selectedSlot;
    }
  },
  hearts: {
    read: (player) => player.hearts,
    apply: (self, hearts) => {
      self.hearts = hearts;
    }
  },
  hunger: {
    read: (player) => player.hunger,
    apply: (self, hunger) => {
      self.hunger = hunger;
    }
  },
  oxygen: {
    read: (player) => player.oxygen,
    // Breath drains a little every tick. Send it in steps the bar can show, but
    // always send empty and full: the bar hides only at exactly full.
    worthSending: (sent, now) => Math.abs(Number(sent) - Number(now)) > 0.24 || now === 0 || now === MAX_OXYGEN,
    apply: (self, oxygen) => {
      self.oxygen = oxygen;
    }
  },
  xp: {
    read: (player) => player.xp,
    apply: (self, xp) => {
      self.xp = xp;
    }
  },
  isDead: {
    read: (player) => player.isDead,
    apply: (self, isDead) => {
      if (isDead && !self.isDead) closePanels(self); // as the server did; it doesn't know about their own inventory screen
      self.isDead = isDead;
    }
  },
  gameOver: {
    read: (player) => player.gameOver,
    apply: (self, gameOver) => {
      if (gameOver && !self.gameOver) closePanels(self);
      self.gameOver = gameOver;
    }
  },
  respawnSeconds: {
    read: (player) => Math.ceil(player.respawnTimer),
    apply: (self, seconds) => {
      self.respawnTimer = seconds;
    }
  },
  gameMode: {
    read: (player) => player.gameMode,
    apply: (self, mode) => {
      if (isGameMode(mode)) self.gameMode = mode;
    }
  },
  sleeping: {
    read: (player) => player.sleeping,
    apply: (self, sleeping) => {
      self.sleeping = sleeping;
    }
  },
  effects: {
    stamp: (player) => JSON.stringify(serializeEffects(player.effects)),
    read: (player) => serializeEffects(player.effects),
    apply: (self, effects) => {
      self.effects.clear();
      for (const { id, remaining } of restoreEffects({ id: self.id, effects })) self.effects.set(id, remaining);
    }
  },
  // Progression is server-owned. Advancements only ever grow, so their count is
  // enough to compare, and the full set travels.
  advancements: {
    stamp: (player) => player.advancements.size,
    read: (player) => [...player.advancements],
    apply: (self, advancements) => {
      self.advancements = new Set(advancements);
    }
  },
  stats: {
    stamp: (player) => JSON.stringify(eventStats(player)),
    read: eventStats,
    apply: (self, stats) => {
      for (const { id, value } of stats) self.stats.set(id, value); // the ones the client accrues itself stay
    }
  },
  panel: {
    stamp: (player) => JSON.stringify(openPanelOf(player)),
    read: openPanelOf,
    apply: (self, panel) => {
      if (panel) {
        self.inventoryOpen = true;
        self.advancementsOpen = false;
        self.craftingStation = panel.station;
        self.activeVillagerProfession = panel.profession;
        self.openContainerIndex = panel.container;
      } else if (hasWorldPanel(self)) {
        closePanels(self); // only what the server opened: their own inventory stays up
      }
    }
  },
  mountedVehicleId: {
    read: (player) => player.mountedVehicleId,
    apply: (self, vehicleId) => {
      self.mountedVehicleId = vehicleId;
    }
  }
};

const ENTRIES = Object.entries(SELF_FIELDS) as Array<[SelfKey, SelfField<unknown>]>;

/**
 * What one client was last told, by field. A missing field is one they may not
 * know, so the next delta carries it: clear it to resend everything, or delete
 * one key to restate that field.
 */
export type SentSelf = Map<SelfKey, unknown>;

/** The fields that changed since they were last sent, or null when none did. Records in `sent` what it returns. */
export function buildSelfDelta(player: PlayerState, sent: SentSelf): SelfDelta | null {
  const delta: Record<string, unknown> = {};
  for (const [key, field] of ENTRIES) {
    const now = field.stamp ? field.stamp(player) : field.read(player);
    if (sent.has(key)) {
      const before = sent.get(key);
      if (before === now || (field.worthSending && !field.worthSending(before, now))) continue;
    }
    // Only what is sent is recorded, so a slow drift adds up until it is worth sending.
    sent.set(key, now);
    delta[key] = field.read(player);
  }
  // While mounted the server owns the rider's position, so it travels every tick,
  // and once more on the tick they get off: the client snaps to it instead of
  // predicting.
  if (player.mountedVehicleId !== null || "mountedVehicleId" in delta) {
    delta.x = qPos(player.position.x);
    delta.y = qPos(player.position.y);
    delta.z = qPos(player.position.z);
  }
  return Object.keys(delta).length > 0 ? (delta as SelfDelta) : null;
}

/** Takes a delta into the client's own copy of its player. */
export function applySelfDelta(self: PlayerState, delta: SelfDelta): void {
  const wasRiding = self.mountedVehicleId !== null;
  for (const [key, field] of ENTRIES) {
    if (delta[key] !== undefined) field.apply(self, delta[key]);
  }
  // The replica skips its own motion while mounted, so the vehicle, not
  // prediction, drives the camera, up to and including the tick they get off.
  // A full restatement carries a position too, but on foot it is only where the
  // server last heard they were: taking it would stop a jump in mid-air.
  const riding = wasRiding || self.mountedVehicleId !== null;
  if (riding && delta.x !== undefined && delta.y !== undefined && delta.z !== undefined) {
    self.position.set(delta.x, delta.y, delta.z);
    self.velocity.set(0, 0, 0);
  }
}
