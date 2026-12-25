import type { Command } from "../commands";
import { inventoryCommands } from "./inventory";
import { sessionCommands } from "./session";
import { stationCommands } from "./stations";
import type { CommandContext, CommandHandlers } from "./types";
import { worldCommands } from "./world";

/** What each command does. Exhaustive, so a new Command fails typecheck until it has a handler. */
const COMMAND_HANDLERS: CommandHandlers = { ...inventoryCommands, ...stationCommands, ...worldCommands, ...sessionCommands };

export function runCommand<T extends Command["type"]>(context: CommandContext, command: Extract<Command, { type: T }>): void {
  const handler = COMMAND_HANDLERS[command.type as T];
  handler(context, command);
}
