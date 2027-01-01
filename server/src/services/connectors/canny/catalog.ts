import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CANNY_API_URL = "https://canny.io/api/v1";
export const CANNY_METHOD = "rest-api-key";

const objectId = z.string().regex(/^[a-fA-F0-9]{24}$/).describe("24-character hexadecimal Canny ID.");
const limit = z.number().int().min(1).max(100).optional().describe("Maximum number of records to return (1–100).");
const skip = z.number().int().min(0).max(10000).optional().describe("Number of records to skip for pagination.");
const postStatus = z.enum(["open", "under review", "planned", "in progress", "complete", "closed"]);

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `canny_${name}`, title, description, risk, schema };
}

export const cannyOperations = [
  operation(
    "list_boards",
    "List Canny boards",
    "List all feedback boards in the Canny workspace with their IDs, names, post counts, and URLs.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_posts",
    "List Canny posts",
    "List feedback posts, optionally filtered by boardID, authorID, status, search query, or sort order.",
    "read",
    z.object({
      boardID: objectId.optional().describe("Filter posts to a specific board ID."),
      authorID: objectId.optional().describe("Filter posts by author user ID."),
      status: postStatus.optional().describe("Filter posts by status."),
      search: z.string().min(1).max(200).optional().describe("Search query matching post titles and details."),
      sort: z.enum(["newest", "oldest", "relevance", "score", "statusChanged", "trending"]).optional().describe("Sort order for returned posts."),
      limit,
      skip,
    }).strict(),
  ),
  operation(
    "get_post",
    "Get Canny post",
    "Retrieve full details for a single Canny feedback post by its 24-character post ID.",
    "read",
    z.object({
      id: objectId.describe("Canny post ID to retrieve."),
    }).strict(),
  ),
  operation(
    "list_comments",
    "List Canny comments",
    "List comments on Canny feedback posts, optionally filtered by boardID, postID, or authorID.",
    "read",
    z.object({
      boardID: objectId.optional().describe("Filter comments to a specific board ID."),
      postID: objectId.optional().describe("Filter comments to a specific post ID."),
      authorID: objectId.optional().describe("Filter comments by author user ID."),
      limit,
      skip,
    }).strict(),
  ),
  operation(
    "list_votes",
    "List Canny votes",
    "List votes on Canny feedback posts, optionally filtered by boardID, postID, or userID.",
    "read",
    z.object({
      boardID: objectId.optional().describe("Filter votes to a specific board ID."),
      postID: objectId.optional().describe("Filter votes to a specific post ID."),
      userID: objectId.optional().describe("Filter votes by voter user ID."),
      limit,
      skip,
    }).strict(),
  ),
  operation(
    "list_status_changes",
    "List Canny status changes",
    "List post status change history entries, optionally filtered by boardID.",
    "read",
    z.object({
      boardID: objectId.optional().describe("Filter status changes to a specific board ID."),
      limit,
      skip,
    }).strict(),
  ),
  operation(
    "list_users",
    "List Canny users",
    "List users in the Canny workspace with their IDs, names, emails, and admin status.",
    "read",
    z.object({
      limit,
      skip,
    }).strict(),
  ),
  operation(
    "create_post",
    "Create Canny post",
    "Create a new feedback post on a Canny board on behalf of an existing Canny user.",
    "write",
    z.object({
      authorID: objectId.describe("Canny user ID of the post author."),
      boardID: objectId.describe("Target Canny board ID."),
      title: z.string().min(1).max(300).describe("Post title."),
      details: z.string().min(1).max(10000).describe("Detailed description of the feedback or feature request."),
    }).strict(),
  ),
  operation(
    "change_post_status",
    "Change Canny post status",
    "Update the status of a Canny feedback post and optionally add a status-change comment.",
    "write",
    z.object({
      changerID: objectId.describe("Canny admin user ID making the status change."),
      postID: objectId.describe("Target Canny post ID."),
      status: postStatus.describe("New status for the post."),
      commentValue: z.string().min(1).max(4000).optional().describe("Optional public comment explaining the status change."),
      shouldNotifyVoters: z.boolean().optional().describe("Whether to email voters about the status change (defaults to false)."),
    }).strict(),
  ),
  operation(
    "create_comment",
    "Create Canny comment",
    "Post a new comment or internal note on a Canny feedback post.",
    "write",
    z.object({
      authorID: objectId.describe("Canny user ID of the comment author."),
      postID: objectId.describe("Target Canny post ID."),
      value: z.string().min(1).max(4000).describe("Comment text."),
      internal: z.boolean().optional().describe("If true, creates an internal team-only comment."),
      parentID: objectId.optional().describe("Optional parent comment ID for threaded replies."),
    }).strict(),
  ),
  operation(
    "create_vote",
    "Create Canny vote",
    "Add a vote on a Canny feedback post on behalf of a Canny user.",
    "write",
    z.object({
      postID: objectId.describe("Target Canny post ID."),
      voterID: objectId.describe("Canny user ID casting the vote."),
    }).strict(),
  ),
];

export const CANNY_TOOLS = cannyOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function cannyRisk(name: string): "read" | "write" | "destructive" {
  return cannyOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(CANNY_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, cannyRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: cannyRisk(tool.name),
}]));

export function isCurrentCannyCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isCannyConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "canny"
    && connection.config.connectionMethodKey === CANNY_METHOD
    && (connection.config.url === CANNY_API_URL || connection.config.url === `${CANNY_API_URL}/`);
}
