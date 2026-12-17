import type { AdapterConfigSchema } from "@paperclipai/adapter-utils";

export function getConfigSchema(): AdapterConfigSchema {
  return {
    fields: [
      {
        key: "url",
        label: "Gateway URL",
        type: "text",
        required: true,
        hint: "OpenClaw gateway WebSocket URL (ws:// or wss://).",
      },
      {
        key: "authToken",
        label: "Auth token",
        type: "text",
        hint: "Shared OpenClaw gateway auth token. Stored as a Paperclip secret reference.",
        meta: { secret: true },
      },
      {
        key: "password",
        label: "Gateway password",
        type: "text",
        hint: "Optional OpenClaw gateway shared password. Stored as a Paperclip secret reference.",
        meta: { secret: true },
      },
      {
        key: "agentId",
        label: "Agent ID",
        type: "text",
        hint: "Optional OpenClaw agent identifier used to prefix gateway session keys.",
      },
      {
        key: "sessionKeyStrategy",
        label: "Session key strategy",
        type: "select",
        default: "issue",
        options: [
          { value: "issue", label: "Issue scoped" },
          { value: "fixed", label: "Fixed" },
          { value: "run", label: "Run scoped" },
        ],
        hint: "Controls how session keys are derived across runs.",
      },
      {
        key: "sessionKey",
        label: "Session key",
        type: "text",
        default: "paperclip",
        hint: "Fixed session key used when sessionKeyStrategy is set to fixed.",
      },
      {
        key: "timeoutSec",
        label: "Timeout seconds",
        type: "number",
        default: 120,
      },
      {
        key: "waitTimeoutMs",
        label: "Wait timeout ms",
        type: "number",
        default: 120000,
      },
      {
        key: "disableDeviceAuth",
        label: "Disable device auth",
        type: "toggle",
        default: false,
      },
      {
        key: "autoPairOnFirstConnect",
        label: "Auto-pair on first connect",
        type: "toggle",
        default: true,
      },
      {
        key: "role",
        label: "Role",
        type: "text",
        default: "operator",
      },
      {
        key: "paperclipApiUrl",
        label: "Paperclip API URL",
        type: "text",
        hint: "Optional absolute Paperclip base URL advertised in wake text.",
      },
    ],
  };
}
