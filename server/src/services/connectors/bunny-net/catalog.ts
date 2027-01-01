import type { ToolRiskLevel } from "@paperclipai/shared";

export interface BunnyNetToolDefinition {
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

export interface BunnyNetOperation {
  tool: BunnyNetToolDefinition;
  risk: ToolRiskLevel;
}

export const BUNNY_NET_OPERATIONS: readonly BunnyNetOperation[] = [
  {
    risk: "read",
    tool: {
      name: "bunny_net_list_pull_zones",
      title: "List Bunny.net pull zones",
      description:
        "List Bunny.net CDN pull zones with optional pagination and search filter.",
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
          perPage: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional page size (1..1000).",
          },
          search: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional substring filter matching pull zone names or origins.",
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
      name: "bunny_net_list_storage_zones",
      title: "List Bunny.net storage zones",
      description:
        "List Bunny.net Edge Storage zones with region, hostname, and usage metadata (omitting FTP/SFTP passwords).",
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
          perPage: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional page size (1..1000).",
          },
          search: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional substring filter matching storage zone names.",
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
      name: "bunny_net_get_storage_zone",
      title: "Get Bunny.net storage zone",
      description:
        "Fetch metadata, region, hostnames, and file usage for a single Bunny.net storage zone by ID (omitting FTP/SFTP passwords).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["storageZoneId"],
        properties: {
          storageZoneId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Bunny.net storage zone ID.",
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
      name: "bunny_net_list_dns_zones",
      title: "List Bunny.net DNS zones",
      description:
        "List Bunny.net DNS zones with optional pagination and domain search filter.",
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
          perPage: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Optional page size (1..1000).",
          },
          search: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional substring filter matching DNS zone domains.",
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
      name: "bunny_net_list_regions",
      title: "List Bunny.net edge regions",
      description:
        "List available Bunny.net edge and storage regions with region codes, continents, and per-GB pricing.",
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
      name: "bunny_net_purge_pull_zone_cache",
      title: "Purge Bunny.net pull zone cache",
      description:
        "Purge cached assets for a Bunny.net pull zone by ID, optionally restricted to a cache tag.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["pullZoneId"],
        properties: {
          pullZoneId: {
            type: "integer",
            minimum: 1,
            description: "Positive integer Bunny.net pull zone ID.",
          },
          cacheTag: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional cache tag to purge selectively.",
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
      name: "bunny_net_purge_url",
      title: "Purge Bunny.net cached URL",
      description:
        "Purge a specific HTTP(S) asset URL from the Bunny.net CDN cache.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: {
          url: {
            type: "string",
            minLength: 8,
            maxLength: 2048,
            description: "HTTP or HTTPS URL to purge from Bunny.net cache (no embedded credentials).",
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

export const BUNNY_NET_TOOLS: BunnyNetToolDefinition[] = BUNNY_NET_OPERATIONS.map(
  (op) => op.tool,
);

const RISK_BY_NAME = new Map<string, ToolRiskLevel>(
  BUNNY_NET_OPERATIONS.map((op) => [op.tool.name, op.risk]),
);

export function bunnyNetRisk(name: string): ToolRiskLevel {
  return RISK_BY_NAME.get(name) ?? "write";
}
