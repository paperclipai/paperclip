import type { ToolRiskLevel } from "@paperclipai/shared";

export interface OhDearToolDefinition {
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

export interface OhDearOperation {
  tool: OhDearToolDefinition;
  risk: ToolRiskLevel;
}

const TIMESTAMP_DESCRIPTION =
  "UTC timestamp formatted as YYYYMMDDHHmmss (e.g. '20261201000000').";

export const OH_DEAR_OPERATIONS: readonly OhDearOperation[] = [
  {
    risk: "read",
    tool: {
      name: "oh_dear_list_monitors",
      title: "List Oh Dear monitors",
      description:
        "List Oh Dear website and service monitors with optional pagination, team ID, and group name filters.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          page: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional 1-based page number (1..1000).",
          },
          teamId: {
            type: "integer",
            minimum: 1,
            description: "Optional Oh Dear team ID filter.",
          },
          groupName: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "Optional monitor group name filter.",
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
      name: "oh_dear_get_monitor",
      title: "Get Oh Dear monitor",
      description:
        "Fetch detailed configuration, summarized health status, and check statuses for a single Oh Dear monitor by ID.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorId"],
        properties: {
          monitorId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear monitor ID.",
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
      name: "oh_dear_get_uptime",
      title: "Get Oh Dear monitor uptime",
      description:
        "Retrieve uptime percentages for an Oh Dear monitor over a UTC time window, grouped by hour, day, or month.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorId", "startedAt", "endedAt"],
        properties: {
          monitorId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear monitor ID.",
          },
          startedAt: {
            type: "string",
            description: `Window start — ${TIMESTAMP_DESCRIPTION}`,
          },
          endedAt: {
            type: "string",
            description: `Window end — ${TIMESTAMP_DESCRIPTION}`,
          },
          split: {
            type: "string",
            enum: ["hour", "day", "month"],
            description: "Optional grouping interval ('hour', 'day', or 'month'; default 'day').",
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
      name: "oh_dear_get_downtime",
      title: "Get Oh Dear monitor downtime",
      description:
        "Retrieve recorded downtime periods for an Oh Dear monitor over a UTC time window.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorId", "startedAt", "endedAt"],
        properties: {
          monitorId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear monitor ID.",
          },
          startedAt: {
            type: "string",
            description: `Window start — ${TIMESTAMP_DESCRIPTION}`,
          },
          endedAt: {
            type: "string",
            description: `Window end — ${TIMESTAMP_DESCRIPTION}`,
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional 1-based page number (1..1000).",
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
      name: "oh_dear_list_broken_links",
      title: "List Oh Dear broken links",
      description:
        "List broken links discovered by Oh Dear's crawler for a given monitor ID.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorId"],
        properties: {
          monitorId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear monitor ID.",
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional 1-based page number (1..1000).",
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
      name: "oh_dear_get_certificate_health",
      title: "Get Oh Dear SSL certificate health",
      description:
        "Inspect TLS/SSL certificate issuer, validity dates, and certificate health checks for an Oh Dear monitor.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["monitorId"],
        properties: {
          monitorId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear monitor ID.",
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
      name: "oh_dear_list_status_pages",
      title: "List Oh Dear status pages",
      description:
        "List Oh Dear public and private status pages configured in the workspace.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          page: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional 1-based page number (1..1000).",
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
    risk: "write",
    tool: {
      name: "oh_dear_request_check_run",
      title: "Request Oh Dear check run",
      description:
        "Trigger an immediate on-demand run for a specific Oh Dear check by check ID.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["checkId"],
        properties: {
          checkId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear check ID.",
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "write",
    tool: {
      name: "oh_dear_snooze_check",
      title: "Snooze Oh Dear check alerts",
      description:
        "Snooze notifications for a specific Oh Dear check for 1..43200 minutes.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["checkId", "minutes"],
        properties: {
          checkId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Oh Dear check ID.",
          },
          minutes: {
            type: "integer",
            minimum: 1,
            maximum: 43200,
            description: "Number of minutes to snooze check alerts (1..43200).",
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
];

export const OH_DEAR_TOOLS: OhDearToolDefinition[] = OH_DEAR_OPERATIONS.map(
  (op) => op.tool,
);

const RISK_BY_NAME = new Map<string, ToolRiskLevel>(
  OH_DEAR_OPERATIONS.map((op) => [op.tool.name, op.risk]),
);

export function ohDearRisk(name: string): ToolRiskLevel {
  return RISK_BY_NAME.get(name) ?? "write";
}
