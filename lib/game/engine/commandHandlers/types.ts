import type { SurfaceYAtFn } from "@/lib/game/spawn";
import type { Command } from "../commands";
import type { EmitGameEvent, GameState, PlayerState } from "../state";
import type { MobPositionOf } from "../systems/combat";

/** Everything a command may touch. `player` is whoever sent it, never "the" player. */
export type CommandContext = {
  state: GameState;
  player: PlayerState;
  emit: EmitGameEvent;
  rng: () => number;
  surfaceYAt: SurfaceYAtFn;
  removeMobAt: (index: number, lootingLevel?: number, credit?: boolean, creditTo?: PlayerState) => void;
  authority: "local" | "server";
  portalsEnabled: boolean;
  /** Server lag compensation: where this player saw each mob. Absent locally. */
  mobPosOf?: MobPositionOf;
};

/** One handler per command type, each given exactly its own command. */
export type CommandHandlers = {
  [K in Command["type"]]: (context: CommandContext, command: Extract<Command, { type: K }>) => void;
};
