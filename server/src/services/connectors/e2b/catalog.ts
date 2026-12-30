import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const E2B_API_URL = "https://api.e2b.dev";
export const E2B_METHOD = "rest-api-key";

export const SANDBOX_STATES = ["running", "paused"] as const;

export interface E2bToolSpec {
  name: string;
  title: string;
  description: string;
  risk: ToolRiskLevel;
  inputSchema: Record<string, unknown>;
}

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

export const E2B_TOOL_SPECS: readonly E2bToolSpec[] = [
  {
    name: "e2b_list_sandboxes",
    title: "List E2B sandboxes",
    description: "List running or paused E2B sandboxes in your team with optional state and pagination filters.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        state: {
          type: "string",
          enum: [...SANDBOX_STATES],
          description: "Optional sandbox state filter (running or paused).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of sandboxes to return (1-100, default 20).",
        },
        nextToken: {
          type: "string",
          description: "Opaque pagination token returned by a previous e2b_list_sandboxes call.",
        },
      },
    },
  },
  {
    name: "e2b_get_sandbox",
    title: "Get E2B sandbox details",
    description: "Fetch live metadata, state, template, CPU/memory allocation, and end time for a single E2B sandbox.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sandboxId"],
      properties: {
        sandboxId: {
          type: "string",
          description: "E2B sandbox ID returned by e2b_list_sandboxes or e2b_create_sandbox.",
        },
      },
    },
  },
  {
    name: "e2b_list_templates",
    title: "List E2B templates",
    description: "List custom E2B sandbox templates configured in your team.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "e2b_create_sandbox",
    title: "Create E2B sandbox",
    description: "Launch a new E2B cloud sandbox from a template ID (defaults to base) with an optional timeout and metadata.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        templateId: {
          type: "string",
          description: "E2B template ID or alias (defaults to 'base').",
        },
        timeout: {
          type: "integer",
          minimum: 15,
          maximum: 3600,
          description: "Sandbox lifetime in seconds (15-3600, default 300).",
        },
        metadata: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional key-value string metadata attached to the sandbox.",
        },
        envVars: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional environment variables injected into the sandbox.",
        },
        allowInternetAccess: {
          type: "boolean",
          description: "Whether outbound internet access is enabled in the sandbox.",
        },
      },
    },
  },
  {
    name: "e2b_set_sandbox_timeout",
    title: "Update E2B sandbox timeout",
    description: "Extend or shorten the remaining timeout (in seconds) of a running E2B sandbox.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sandboxId", "timeout"],
      properties: {
        sandboxId: {
          type: "string",
          description: "Target E2B sandbox ID.",
        },
        timeout: {
          type: "integer",
          minimum: 15,
          maximum: 3600,
          description: "New remaining timeout in seconds (15-3600).",
        },
      },
    },
  },
  {
    name: "e2b_kill_sandbox",
    title: "Kill E2B sandbox",
    description: "Permanently terminate a running or paused E2B sandbox by ID.",
    risk: "destructive",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sandboxId"],
      properties: {
        sandboxId: {
          type: "string",
          description: "E2B sandbox ID to terminate.",
        },
      },
    },
  },
];

export const E2B_TOOLS = E2B_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: spec.inputSchema,
  annotations:
    spec.risk === "read"
      ? READ_ANNOTATIONS
      : spec.risk === "destructive"
        ? DESTRUCTIVE_ANNOTATIONS
        : WRITE_ANNOTATIONS,
}));

const SPEC_BY_NAME = new Map(E2B_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function e2bRisk(toolName: string): ToolRiskLevel {
  return SPEC_BY_NAME.get(toolName)?.risk ?? "write";
}

const TOOL_HASHES = new Map(
  E2B_TOOLS.map((tool) => {
    const riskLevel = e2bRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isE2bConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "e2b") return false;
  const methodKey =
    typeof config.connectionMethodKey === "string"
      ? config.connectionMethodKey
      : typeof config.methodKey === "string"
        ? config.methodKey
        : null;
  if (methodKey !== E2B_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.replace(/\/+$/, "") : null;
  return url === E2B_API_URL;
}

export function isCurrentE2bCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = TOOL_HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
