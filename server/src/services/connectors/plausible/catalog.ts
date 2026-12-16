import type { ToolRiskLevel } from "@paperclipai/shared";

export interface PlausibleToolDefinition {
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

export interface PlausibleOperation {
  tool: PlausibleToolDefinition;
  risk: ToolRiskLevel;
}

export const PLAUSIBLE_PERIODS = [
  "day",
  "7d",
  "30d",
  "month",
  "6mo",
  "12mo",
  "custom",
] as const;

export const PLAUSIBLE_METRICS = [
  "visitors",
  "visits",
  "pageviews",
  "views_per_visit",
  "bounce_rate",
  "visit_duration",
  "events",
  "conversion_rate",
] as const;

export const PLAUSIBLE_PROPERTIES = [
  "event:page",
  "event:name",
  "visit:entry_page",
  "visit:exit_page",
  "visit:source",
  "visit:referrer",
  "visit:utm_medium",
  "visit:utm_source",
  "visit:utm_campaign",
  "visit:utm_content",
  "visit:utm_term",
  "visit:device",
  "visit:browser",
  "visit:browser_version",
  "visit:os",
  "visit:os_version",
  "visit:country",
  "visit:region",
  "visit:city",
] as const;

export const PLAUSIBLE_OPERATIONS: readonly PlausibleOperation[] = [
  {
    risk: "read",
    tool: {
      name: "plausible_get_realtime_visitors",
      title: "Get Plausible realtime visitors",
      description:
        "Retrieve the current number of active realtime visitors on the configured Plausible site.",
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
    risk: "read",
    tool: {
      name: "plausible_get_aggregate",
      title: "Get Plausible aggregate stats",
      description:
        "Retrieve aggregate traffic metrics (visitors, pageviews, bounce rate, visit duration, etc.) for the configured Plausible site over a time period.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          period: {
            type: "string",
            enum: [...PLAUSIBLE_PERIODS],
            description: "Optional time period (default '30d'). Use 'custom' with a YYYY-MM-DD,YYYY-MM-DD date range.",
          },
          date: {
            type: "string",
            description: "Optional reference date (YYYY-MM-DD) or ordered range (YYYY-MM-DD,YYYY-MM-DD) for custom periods.",
          },
          metrics: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", enum: [...PLAUSIBLE_METRICS] },
            description: "Optional metrics list (default ['visitors', 'pageviews', 'bounce_rate', 'visit_duration']).",
          },
          compare: {
            type: "string",
            enum: ["previous_period"],
            description: "Optional comparison mode ('previous_period').",
          },
          filters: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "Optional Plausible filter expression (e.g. 'event:page==/pricing').",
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
      name: "plausible_get_timeseries",
      title: "Get Plausible timeseries stats",
      description:
        "Retrieve daily or monthly timeseries traffic data for the configured Plausible site.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          period: {
            type: "string",
            enum: [...PLAUSIBLE_PERIODS],
            description: "Optional time period (default '30d').",
          },
          date: {
            type: "string",
            description: "Optional reference date (YYYY-MM-DD) or ordered range (YYYY-MM-DD,YYYY-MM-DD).",
          },
          metrics: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", enum: [...PLAUSIBLE_METRICS] },
            description: "Optional metrics list (default ['visitors', 'pageviews']).",
          },
          interval: {
            type: "string",
            enum: ["date", "month"],
            description: "Optional bucket interval ('date' or 'month').",
          },
          filters: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "Optional Plausible filter expression.",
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
      name: "plausible_get_breakdown",
      title: "Get Plausible property breakdown",
      description:
        "Break down Plausible traffic metrics by a dimension such as page, source, referrer, UTM parameter, device, browser, OS, or country.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["property"],
        properties: {
          property: {
            type: "string",
            enum: [...PLAUSIBLE_PROPERTIES],
            description: "Dimension to break down by (e.g. 'event:page', 'visit:source', 'visit:country').",
          },
          period: {
            type: "string",
            enum: [...PLAUSIBLE_PERIODS],
            description: "Optional time period (default '30d').",
          },
          date: {
            type: "string",
            description: "Optional reference date (YYYY-MM-DD) or ordered range (YYYY-MM-DD,YYYY-MM-DD).",
          },
          metrics: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", enum: [...PLAUSIBLE_METRICS] },
            description: "Optional metrics list (default ['visitors', 'pageviews']).",
          },
          filters: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "Optional Plausible filter expression.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional maximum rows per page (1..1000, default 25).",
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional 1-based page number (1..1000, default 1).",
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
];

export const PLAUSIBLE_TOOLS: PlausibleToolDefinition[] = PLAUSIBLE_OPERATIONS.map(
  (op) => op.tool,
);

const RISK_BY_NAME = new Map<string, ToolRiskLevel>(
  PLAUSIBLE_OPERATIONS.map((op) => [op.tool.name, op.risk]),
);

export function plausibleRisk(name: string): ToolRiskLevel {
  return RISK_BY_NAME.get(name) ?? "write";
}
