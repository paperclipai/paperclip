import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NPM_REGISTRY_BASE_URL = "https://registry.npmjs.org";
export const NPM_DOWNLOADS_BASE_URL = "https://api.npmjs.org";
export const NPM_REGISTRY_METHOD = "public-api";

export interface NpmRegistryTool {
  name: NpmRegistryToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export type NpmRegistryToolName =
  | "npm_registry_search_packages"
  | "npm_registry_get_package_version"
  | "npm_registry_get_dist_tags"
  | "npm_registry_get_downloads_point"
  | "npm_registry_get_downloads_range";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

const READ_TOOL_NAMES = new Set<NpmRegistryToolName>([
  "npm_registry_search_packages",
  "npm_registry_get_package_version",
  "npm_registry_get_dist_tags",
  "npm_registry_get_downloads_point",
  "npm_registry_get_downloads_range",
]);

export const NPM_REGISTRY_TOOLS: NpmRegistryTool[] = [
  {
    name: "npm_registry_search_packages",
    title: "Search npm packages",
    description: "Search the public npm registry by keyword, scope, or maintainer with bounded pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        text: { type: "string", minLength: 1, maxLength: 200, description: "Search query (supports qualifiers like scope:types or keywords:cli)." },
        size: { type: "integer", minimum: 1, maximum: 50, description: "Results per page (default 20, max 50)." },
        from: { type: "integer", minimum: 0, maximum: 10000, description: "Pagination offset (default 0)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "npm_registry_get_package_version",
    title: "Get npm package version metadata",
    description: "Fetch metadata for a specific npm package version or dist-tag (defaults to latest), including dependencies, license, repository, and dist tarball info.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["package_name"],
      properties: {
        package_name: { type: "string", minLength: 1, maxLength: 214, description: "npm package name (e.g. react or @types/node)." },
        version: { type: "string", minLength: 1, maxLength: 128, description: "Semver version or dist-tag (default latest)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "npm_registry_get_dist_tags",
    title: "Get npm package dist-tags",
    description: "Fetch the dist-tags map (such as latest, next, beta) for an npm package.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["package_name"],
      properties: {
        package_name: { type: "string", minLength: 1, maxLength: 214, description: "npm package name (e.g. react or @types/node)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "npm_registry_get_downloads_point",
    title: "Get npm package download total",
    description: "Fetch aggregate npm download count for a package over a period (last-day, last-week, last-month, or YYYY-MM-DD:YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["package_name"],
      properties: {
        package_name: { type: "string", minLength: 1, maxLength: 214, description: "npm package name (e.g. react or @types/node)." },
        period: { type: "string", minLength: 1, maxLength: 32, description: "Download period: last-day, last-week, last-month, YYYY-MM-DD, or YYYY-MM-DD:YYYY-MM-DD (default last-week)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "npm_registry_get_downloads_range",
    title: "Get npm package daily download range",
    description: "Fetch daily npm download time series for a package over a period (last-day, last-week, last-month, or YYYY-MM-DD:YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["package_name"],
      properties: {
        package_name: { type: "string", minLength: 1, maxLength: 214, description: "npm package name (e.g. react or @types/node)." },
        period: { type: "string", minLength: 1, maxLength: 32, description: "Download period: last-day, last-week, last-month, YYYY-MM-DD, or YYYY-MM-DD:YYYY-MM-DD (default last-week)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
];

const TOOL_BY_NAME = new Map<string, NpmRegistryTool>(NPM_REGISTRY_TOOLS.map(tool => [tool.name, tool]));

export function npmRegistryRisk(name: string): ToolRiskLevel {
  return READ_TOOL_NAMES.has(name as NpmRegistryToolName) ? "read" : "write";
}

export function isNpmRegistryConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "npm-registry" || config.connectionMethodKey !== NPM_REGISTRY_METHOD) {
    return false;
  }
  return config.url === NPM_REGISTRY_BASE_URL || config.url === `${NPM_REGISTRY_BASE_URL}/`;
}

export function isCurrentNpmRegistryCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = npmRegistryRisk(tool.name);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}
