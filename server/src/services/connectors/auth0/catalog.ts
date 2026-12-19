import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const AUTH0_DEFAULT_URL = "https://auth0.com/api/v2";
export const AUTH0_METHOD = "api-key";

export type Auth0ToolName =
  | "auth0_list_users"
  | "auth0_get_user"
  | "auth0_list_roles"
  | "auth0_list_clients"
  | "auth0_list_logs"
  | "auth0_update_user"
  | "auth0_create_role";

export interface Auth0ToolDescriptor {
  name: Auth0ToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export const AUTH0_TOOLS: Auth0ToolDescriptor[] = [
  {
    name: "auth0_list_users",
    title: "List Auth0 users",
    description: "Search and list users in the Auth0 tenant with optional Lucene query and pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: {
          type: "string",
          maxLength: 500,
          description: "Optional Lucene search query (for example: email:\"alice@example.com\").",
        },
        page: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "0-based page index (default 0).",
        },
        per_page: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Results per page (1-100, default 20).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth0_get_user",
    title: "Get Auth0 user",
    description: "Retrieve an Auth0 user profile by user_id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["user_id"],
      properties: {
        user_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Auth0 user_id (for example: auth0|6b1ecae4501bd21db8029cd2).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth0_list_roles",
    title: "List Auth0 RBAC roles",
    description: "List RBAC roles configured in the Auth0 tenant with optional name filter and pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name_filter: {
          type: "string",
          maxLength: 128,
          description: "Optional substring filter on role names.",
        },
        page: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "0-based page index (default 0).",
        },
        per_page: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Results per page (1-100, default 20).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth0_list_clients",
    title: "List Auth0 applications",
    description: "List Auth0 applications/clients (safe public metadata only; client secrets are never returned).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "0-based page index (default 0).",
        },
        per_page: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Results per page (1-100, default 20).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth0_list_logs",
    title: "List Auth0 tenant logs",
    description: "Query recent Auth0 authentication and management audit logs with optional Lucene query and pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: {
          type: "string",
          maxLength: 500,
          description: "Optional Lucene query filter on log events.",
        },
        page: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "0-based page index (default 0).",
        },
        per_page: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Results per page (1-100, default 20).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth0_update_user",
    title: "Update Auth0 user",
    description: "Update profile, blocked status, or metadata fields on an existing Auth0 user.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["user_id"],
      properties: {
        user_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Auth0 user_id to update.",
        },
        blocked: {
          type: "boolean",
          description: "Block or unblock the user account.",
        },
        name: {
          type: "string",
          maxLength: 256,
          description: "Full display name.",
        },
        nickname: {
          type: "string",
          maxLength: 128,
          description: "User nickname.",
        },
        email_verified: {
          type: "boolean",
          description: "Mark the user's email address as verified or unverified.",
        },
        app_metadata: {
          type: "object",
          description: "Application-controlled metadata object to merge.",
        },
        user_metadata: {
          type: "object",
          description: "User-editable metadata object to merge.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth0_create_role",
    title: "Create Auth0 RBAC role",
    description: "Create a new RBAC role in the Auth0 tenant.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 50,
          description: "Unique role name (1-50 characters).",
        },
        description: {
          type: "string",
          maxLength: 256,
          description: "Optional human-readable description of the role.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

const READ_TOOLS = new Set<string>([
  "auth0_list_users",
  "auth0_get_user",
  "auth0_list_roles",
  "auth0_list_clients",
  "auth0_list_logs",
]);

export function auth0Risk(name: string): ToolRiskLevel {
  return READ_TOOLS.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  AUTH0_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, auth0Risk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: auth0Risk(tool.name),
    },
  ]),
);

export function isCurrentAuth0CatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isAuth0Connection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "auth0" &&
    connection.config.connectionMethodKey === AUTH0_METHOD &&
    (connection.config.url === AUTH0_DEFAULT_URL ||
      connection.config.url === `${AUTH0_DEFAULT_URL}/`)
  );
}
