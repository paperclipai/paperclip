import type { ToolRiskLevel } from "@paperclipai/shared";

export interface CronitorToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface CronitorOperation {
  tool: CronitorToolDefinition;
  risk: ToolRiskLevel;
}

const MONITOR_KEY_DESCRIPTION =
  "Monitor unique key or short code (e.g. 'nightly-backup' or '6nl0tG').";

export const CRONITOR_OPERATIONS: readonly CronitorOperation[] = [
  {
    risk: "read",
    tool: {
      name: "cronitor_list_monitors",
      title: "List Cronitor monitors",
      description:
        "List Cronitor job, check, heartbeat, and site monitors with optional pagination and filtering by type, search query, tag, group, or state.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          page: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Optional 1-based page number (1..100).",
          },
          type: {
            type: "string",
            enum: ["job", "check", "heartbeat", "site"],
            description: "Optional monitor type filter.",
          },
          search: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional substring search filter across monitor names and keys.",
          },
          tag: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description: "Optional tag filter.",
          },
          group: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description: "Optional group filter.",
          },
          state: {
            type: "string",
            enum: ["passing", "failing", "paused", "uninitialized"],
            description: "Optional monitor health state filter.",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "cronitor_get_monitor",
      title: "Get Cronitor monitor",
      description:
        "Fetch detailed configuration, schedule, health status, and metadata for a single Cronitor monitor by key or code.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorKey"],
        properties: {
          monitorKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: MONITOR_KEY_DESCRIPTION,
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "cronitor_list_issues",
      title: "List Cronitor issues",
      description:
        "List Cronitor monitoring incidents and alert issues with optional pagination, state, and search filters.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          page: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Optional 1-based page number (1..100).",
          },
          state: {
            type: "string",
            enum: ["unresolved", "investigating", "identified", "update", "resolved"],
            description: "Optional issue workflow state filter.",
          },
          search: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional search query across issue titles and keys.",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "cronitor_list_notification_templates",
      title: "List Cronitor notification templates",
      description:
        "List Cronitor notification templates with channel counts and attached monitor keys (omitting recipient addresses and webhook URLs).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "write",
    tool: {
      name: "cronitor_upsert_monitor",
      title: "Create or update Cronitor monitor",
      description:
        "Create a new Cronitor monitor or update an existing monitor by key via PUT /api/monitors.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["key", "type"],
        properties: {
          key: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Unique monitor key to create or update.",
          },
          type: {
            type: "string",
            enum: ["job", "check", "heartbeat", "site"],
            description: "Monitor type ('job', 'check', 'heartbeat', or 'site').",
          },
          name: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional human-readable monitor name.",
          },
          schedule: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional cron expression or natural schedule (e.g. '*/5 * * * *').",
          },
          note: {
            type: "string",
            maxLength: 1000,
            description: "Optional operational runbook note attached to the monitor.",
          },
          tags: {
            type: "array",
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 64 },
            description: "Optional list of up to 20 tags.",
          },
          notify: {
            type: "array",
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 100 },
            description: "Optional list of notification template keys (e.g. ['default']).",
          },
          graceSeconds: {
            type: "integer",
            minimum: 0,
            maximum: 86400,
            description: "Optional grace period in seconds before alerting (0..86400).",
          },
          realertInterval: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description: "Optional realert interval (e.g. 'every 8 hours').",
          },
          timezone: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description: "Optional IANA timezone name (e.g. 'UTC', 'America/New_York').",
          },
          paused: {
            type: "boolean",
            description: "Optional paused state for the monitor.",
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "write",
    tool: {
      name: "cronitor_pause_monitor",
      title: "Pause or resume Cronitor monitor",
      description:
        "Pause a Cronitor monitor for 1..8760 hours, or pass hours=0 to immediately resume (unpause) alerting.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorKey", "hours"],
        properties: {
          monitorKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: MONITOR_KEY_DESCRIPTION,
          },
          hours: {
            type: "integer",
            minimum: 0,
            maximum: 8760,
            description: "Number of hours to pause (1..8760), or 0 to unpause immediately.",
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "destructive",
    tool: {
      name: "cronitor_delete_monitor",
      title: "Delete Cronitor monitor",
      description:
        "Permanently delete a Cronitor monitor by key or code via DELETE /api/monitors/{monitorKey}.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorKey"],
        properties: {
          monitorKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: MONITOR_KEY_DESCRIPTION,
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
  },
];

export const CRONITOR_TOOLS: CronitorToolDefinition[] = CRONITOR_OPERATIONS.map(
  (op) => op.tool,
);

const RISK_BY_NAME = new Map<string, ToolRiskLevel>(
  CRONITOR_OPERATIONS.map((op) => [op.tool.name, op.risk]),
);

export function cronitorRisk(name: string): ToolRiskLevel {
  return RISK_BY_NAME.get(name) ?? "write";
}
