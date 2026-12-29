import { dotDirectReadySql } from "./dot-direct-readiness.js";
import type { DirectTaskPolicy } from "./direct-task-tools.js";

export const dotDirectTaskPolicy = {
  provider: "openai_dot",
  prefix: "paperclip_dot",
  label: "Dot",
  createKey: "dot-mcp",
  ready: ({ id, generation }, grantId) => dotDirectReadySql(id, grantId, generation),
  recheckReadiness: true,
} satisfies DirectTaskPolicy;
