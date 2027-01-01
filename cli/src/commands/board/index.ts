import type { Command } from "commander";
import { registerBoardChannelCommands } from "./channels.js";
import { registerBoardEventCommands } from "./events.js";
import { registerBoardInteractionCommands } from "./interactions.js";
import { registerBoardRecordCommands } from "./records.js";
import { registerBoardSchemaCommands } from "./schemas.js";
import { registerBoardTaskCommands } from "./tasks.js";

export function registerBoardCommands(program: Command): void {
  registerBoardChannelCommands(program);
  registerBoardTaskCommands(program);
  registerBoardInteractionCommands(program);
  registerBoardSchemaCommands(program);
  registerBoardRecordCommands(program);
  registerBoardEventCommands(program);
}
