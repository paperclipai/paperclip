import type { AdapterConfigSchema } from "@paperclipai/adapter-utils";
import { DEFAULT_MAX_ITERATIONS, DEFAULT_TIMEOUT_SEC } from "./constants.js";

export function getConfigSchema(): AdapterConfigSchema {
  return {
    fields: [
      {
        key: "serverUrl",
        label: "Agent Server URL",
        type: "text",
        required: true,
        hint: "OpenHands Agent Server base URL, such as http://127.0.0.1:8000. Set OPENHANDS_SESSION_API_KEY under environment variables when the server requires a session key.",
      },
      {
        key: "agentProfileId",
        label: "Agent profile id",
        type: "text",
        hint: "Optional Agent Server profile id. When set, the server uses its stored LLM settings and the model field is ignored.",
      },
      {
        key: "workingDir",
        label: "Working directory",
        type: "text",
        hint: "Optional working directory on the Agent Server host. Defaults to the Paperclip workspace directory.",
      },
      {
        key: "paperclipApiUrl",
        label: "Paperclip API URL",
        type: "text",
        hint: "Optional Paperclip API URL reachable from the Agent Server host.",
      },
      {
        key: "maxIterations",
        label: "Max iterations",
        type: "number",
        default: DEFAULT_MAX_ITERATIONS,
        hint: "Agent step limit for each run.",
      },
      {
        key: "maxBudgetUsd",
        label: "Max budget (USD)",
        type: "number",
        hint: "Optional hard cost ceiling for the whole conversation.",
      },
      {
        key: "timeoutSec",
        label: "Timeout seconds",
        type: "number",
        default: DEFAULT_TIMEOUT_SEC,
        hint: "Pause the conversation and end the run after this many seconds. 0 disables the timeout.",
      },
    ],
  };
}
