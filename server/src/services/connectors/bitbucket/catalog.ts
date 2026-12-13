import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BITBUCKET_API_URL = "https://api.bitbucket.org";
export const BITBUCKET_METHOD = "rest-api-key";

const safeSlug = z
  .string()
  .regex(/^[a-zA-Z0-9._-]{1,100}$/)
  .refine((value) => !value.includes(".."), "Path traversal is not allowed.");

const repoSlug = safeSlug.describe("Bitbucket repository slug within the configured workspace (e.g. my-repo).");
const pagelen = z.number().int().min(1).max(100).optional().describe("Maximum results per page (1-100, default 20).");
const page = z.number().int().min(1).max(1000).optional().describe("1-based page number.");
const pullRequestId = z.number().int().min(1).max(1_000_000_000).describe("Numeric Bitbucket pull request ID.");
const branchName = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes("..") && !value.includes("\0") && !value.startsWith("/"), "Invalid branch name.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `bitbucket_${name}`, title, description, risk, schema };
}

export const bitbucketOperations = [
  operation(
    "list_repositories",
    "List Bitbucket repositories",
    "List repositories in the configured Bitbucket workspace with optional search filter and pagination.",
    "read",
    z
      .object({
        q: z.string().min(1).max(256).optional().describe("Optional Bitbucket query filter (e.g. name ~ \"api\")."),
        pagelen,
        page,
      })
      .strict(),
  ),
  operation(
    "get_repository",
    "Get Bitbucket repository",
    "Retrieve details for a single repository in the configured Bitbucket workspace.",
    "read",
    z.object({ repoSlug }).strict(),
  ),
  operation(
    "list_branches",
    "List repository branches",
    "List branches in a Bitbucket repository.",
    "read",
    z
      .object({
        repoSlug,
        q: z.string().min(1).max(256).optional().describe("Optional branch filter expression."),
        pagelen,
        page,
      })
      .strict(),
  ),
  operation(
    "list_commits",
    "List repository commits",
    "List recent commits in a Bitbucket repository, optionally scoped to a branch or revision.",
    "read",
    z
      .object({
        repoSlug,
        include: branchName.optional().describe("Optional branch name or commit hash to list commits from."),
        pagelen,
        page,
      })
      .strict(),
  ),
  operation(
    "list_pull_requests",
    "List pull requests",
    "List pull requests in a Bitbucket repository filtered by state.",
    "read",
    z
      .object({
        repoSlug,
        state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).optional().describe("Pull request state filter (default OPEN)."),
        pagelen,
        page,
      })
      .strict(),
  ),
  operation(
    "get_pull_request",
    "Get pull request",
    "Retrieve full metadata for a single Bitbucket pull request by ID.",
    "read",
    z
      .object({
        repoSlug,
        pullRequestId,
      })
      .strict(),
  ),
  operation(
    "list_issues",
    "List repository issues",
    "List issues in a Bitbucket repository (requires the repository's issue tracker to be enabled).",
    "read",
    z
      .object({
        repoSlug,
        q: z.string().min(1).max(256).optional().describe("Optional Bitbucket issue query filter."),
        pagelen,
        page,
      })
      .strict(),
  ),
  operation(
    "create_pull_request",
    "Create pull request",
    "Create a new pull request in a Bitbucket repository from a source branch.",
    "write",
    z
      .object({
        repoSlug,
        title: z.string().min(1).max(255).describe("Pull request title."),
        sourceBranch: branchName.describe("Source branch name."),
        destinationBranch: branchName.optional().describe("Optional destination branch name (defaults to repository main branch)."),
        description: z.string().max(32_000).optional().describe("Optional pull request description in Markdown."),
        closeSourceBranch: z.boolean().optional().describe("Whether to close the source branch when merged."),
      })
      .strict(),
  ),
  operation(
    "add_pull_request_comment",
    "Add pull request comment",
    "Post a Markdown comment on an existing Bitbucket pull request.",
    "write",
    z
      .object({
        repoSlug,
        pullRequestId,
        content: z.string().min(1).max(32_000).describe("Comment body in Markdown."),
      })
      .strict(),
  ),
  operation(
    "create_issue",
    "Create repository issue",
    "Create a new issue in a Bitbucket repository.",
    "write",
    z
      .object({
        repoSlug,
        title: z.string().min(1).max(255).describe("Issue title."),
        content: z.string().max(32_000).optional().describe("Optional issue description in Markdown."),
        kind: z.enum(["bug", "enhancement", "proposal", "task"]).optional().describe("Issue kind (default bug)."),
        priority: z.enum(["trivial", "minor", "major", "critical", "blocker"]).optional().describe("Issue priority (default major)."),
      })
      .strict(),
  ),
] as const;

export const BITBUCKET_TOOLS = bitbucketOperations.map((item) => ({
  name: item.name,
  title: item.title,
  description: item.description,
  inputSchema: z.toJSONSchema(item.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: item.risk === "read",
    destructiveHint: item.risk === "destructive",
    idempotentHint: item.risk === "read",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, (typeof BITBUCKET_TOOLS)[number]>(BITBUCKET_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(bitbucketOperations.map((item) => [item.name, item.risk]));

export function bitbucketRisk(name: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(name) ?? "write";
}

export function isCurrentBitbucketCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = bitbucketRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}

export function isBitbucketConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const source = connection.config?.sourceTemplateKey;
  const method = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api" && source === "bitbucket" && (method === undefined || method === BITBUCKET_METHOD);
}
