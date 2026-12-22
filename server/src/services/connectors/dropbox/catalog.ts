import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DROPBOX_API_URL = "https://api.dropboxapi.com/2";
export const DROPBOX_METHOD = "rest-api-key";

const dropboxPath = z.string().max(1024).refine(
  (p) => p === "" || p.startsWith("/"),
  "Dropbox path must be empty string (root) or start with '/'.",
);
const nonRootPath = z.string().min(2).max(1024).refine(
  (p) => p.startsWith("/") && p !== "/",
  "Dropbox path must start with '/' and reference a file or folder.",
);

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `dropbox_${name}`, title, description, risk, schema };
}

export const dropboxOperations = [
  operation(
    "get_current_account",
    "Get current Dropbox account",
    "Return the authenticated Dropbox account's ID, name, email, and account type.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_space_usage",
    "Get Dropbox storage usage",
    "Return used and allocated storage bytes for the connected Dropbox account.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_folder",
    "List files and folders",
    "List files and subfolders inside a Dropbox folder path (use '' for root), or pass cursor from a previous response to fetch the next page.",
    "read",
    z.object({
      path: dropboxPath.default("").describe("Folder path ('' for root, or '/Folder Name'). Ignored when cursor is provided."),
      cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor returned by a previous list_folder call."),
      limit: z.number().int().min(1).max(200).optional().describe("Max entries to return (default 50)."),
      recursive: z.boolean().optional().describe("List subfolders recursively (default false)."),
    }).strict(),
  ),
  operation(
    "search_files",
    "Search Dropbox files and folders",
    "Search file and folder names/contents in Dropbox by query string, or pass cursor from a previous response to fetch the next page.",
    "read",
    z.object({
      query: z.string().min(1).max(256).optional().describe("Search query text (required unless cursor is provided)."),
      cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor returned by a previous search_files call."),
      path: dropboxPath.optional().describe("Optional folder path to restrict search."),
      maxResults: z.number().int().min(1).max(100).optional().describe("Maximum matches to return (default 20)."),
    }).strict(),
  ),
  operation(
    "get_metadata",
    "Get file or folder metadata",
    "Return metadata (name, size, modified time, content hash) for a Dropbox file or folder.",
    "read",
    z.object({
      path: nonRootPath.describe("Full Dropbox path (e.g. '/Paperclip Sandbox')."),
    }).strict(),
  ),
  operation(
    "create_folder",
    "Create Dropbox folder",
    "Create a new folder at the specified Dropbox path.",
    "write",
    z.object({
      path: nonRootPath.describe("Full path of the new folder (e.g. '/Paperclip Sandbox/Notes')."),
      autorename: z.boolean().optional().describe("Auto-rename if a folder already exists (default false)."),
    }).strict(),
  ),
  operation(
    "move_file",
    "Move or rename file or folder",
    "Move or rename a file or folder from one Dropbox path to another.",
    "write",
    z.object({
      fromPath: nonRootPath.describe("Current path."),
      toPath: nonRootPath.describe("Destination path."),
      autorename: z.boolean().optional().describe("Auto-rename on conflict (default false)."),
    }).strict(),
  ),
  operation(
    "create_shared_link",
    "Create shared link",
    "Create a shared link with settings for a Dropbox file or folder.",
    "write",
    z.object({
      path: nonRootPath.describe("File or folder path to share."),
      requestedVisibility: z.enum(["public", "team_only", "password"]).optional().describe("Link visibility (default: public)."),
    }).strict(),
  ),
];

export const DROPBOX_TOOLS = dropboxOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function dropboxRisk(name: string): "read" | "write" | "destructive" {
  return dropboxOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(DROPBOX_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, dropboxRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: dropboxRisk(tool.name),
}]));

export function isCurrentDropboxCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isDropboxConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "dropbox"
    && connection.config.connectionMethodKey === DROPBOX_METHOD
    && (connection.config.url === DROPBOX_API_URL || connection.config.url === `${DROPBOX_API_URL}/`);
}
