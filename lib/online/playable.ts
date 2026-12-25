import { DEFAULT_SKIN_ID, isSkinId } from "@/lib/game/playerSkins";
import type { Profile } from "@/lib/game/profiles";
import type { WorldMeta } from "@/lib/game/worlds";
import type { OnlineWorld } from "@/lib/online/onlineClient";
import type { OnlineProfile } from "@/lib/online/profilesClient";

// The game plays a local profile in a local world. These present an account's
// profile and worlds as such.

export function profileFromOnline(profile: OnlineProfile): Profile {
  return { id: profile.id, name: profile.name, skinId: isSkinId(profile.skinId) ? profile.skinId : DEFAULT_SKIN_ID, createdAt: 0 };
}

export function onlineWorldMeta(world: OnlineWorld, profileId: string): WorldMeta {
  const { name, seed, worldType, gameMode, difficulty, hardcore, worldgenVersion } = world;
  return { id: `online:${world.id}`, profileId, name, seed, worldType, gameMode, difficulty, hardcore, worldgenVersion, createdAt: 0, lastPlayedAt: 0 };
}

/** The key of this device's cached save of an account singleplayer world. */
export const cloudCacheKey = (world: OnlineWorld) => `cloud:${world.id}`;

/** An account singleplayer world. Its `cloudId` is what makes every save go up to the account. */
export function cloudWorldMeta(world: OnlineWorld, profileId: string): WorldMeta {
  return { ...onlineWorldMeta(world, profileId), id: cloudCacheKey(world), cloudId: world.id };
}
