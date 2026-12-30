import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const GREPTILE_API_URL = "https://api.greptile.com/v1";
export const GREPTILE_METHOD = "rest-api-key";

// Greptile documents IDs as opaque strings; constrain them to URL-safe tokens
// so agent arguments can never add path segments or query strings.
const idSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "Expected a Greptile ID (letters, digits, '-' or '_').");
const commitKeySchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{7,40}$/, "Expected a commit SHA (7 to 40 lowercase hex characters).");
const branchSchema = z.string().trim().min(1).max(255);
const mergeRequestKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe("The merge request's identifier on its SCM, for example the pull request number.");
const cursorSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .optional()
  .describe("Cursor returned as nextCursor by a previous call.");
const pageSizeSchema = z.number().int().min(1).max(100).optional().describe("Results per page (1 to 100).");
const tierSchema = z
  .enum(["BASE", "PLUS", "APEX"])
  .optional()
  .describe("Review depth tier. Omit to use the repository's configured tier.");
const instructionsSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .optional()
  .describe("Optional extra review instructions (1 to 2,000 characters).");

export const GREPTILE_MAX_DIFF_BYTES = 3_000_000;

export const REVIEW_FINAL_STATUSES = new Set(["COMPLETED", "FAILED", "SKIPPED"]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `greptile_${name}`, title, description, risk, schema };
}

const createCodeReviewSchema = z
  .object({
    repositoryId: idSchema.describe("Repository id from greptile_list_repositories."),
    changeType: z
      .enum(["DIFF", "COMMITS", "MERGE_REQUEST"])
      .describe(
        "DIFF reviews a unified diff in `diff`; COMMITS reviews the changes between two pushed commits; MERGE_REQUEST reviews an open merge request.",
      ),
    tier: tierSchema,
    instructions: instructionsSchema,
    diff: z
      .string()
      .min(1)
      .optional()
      .describe("DIFF only: unified git diff text (at most 3,000,000 UTF-8 bytes)."),
    commitKeys: z
      .array(commitKeySchema)
      .min(1)
      .max(500)
      .optional()
      .describe("DIFF only: the diff's commit SHAs, oldest first (base commit first, head commit last)."),
    baseCommitKey: commitKeySchema.optional().describe("COMMITS only: pushed base commit SHA."),
    headCommitKey: commitKeySchema.optional().describe("COMMITS only: pushed head commit SHA."),
    sourceBranch: branchSchema.optional().describe("DIFF and COMMITS: branch that contains the changes."),
    targetBranch: branchSchema.optional().describe("DIFF and COMMITS: branch the changes are compared against."),
    mergeRequestKey: mergeRequestKeySchema.optional().describe("MERGE_REQUEST only: the merge request number."),
    post: z
      .boolean()
      .optional()
      .describe(
        "MERGE_REQUEST only: true posts the review onto the merge request using the organization's review settings. Defaults to false (review without posting).",
      ),
  })
  .strict()
  .superRefine((value, ctx) => {
    const allowed: Record<string, string[]> = {
      DIFF: ["diff", "commitKeys", "sourceBranch", "targetBranch"],
      COMMITS: ["baseCommitKey", "headCommitKey", "sourceBranch", "targetBranch"],
      MERGE_REQUEST: ["mergeRequestKey"],
    };
    const optionalByType: Record<string, string[]> = { MERGE_REQUEST: ["post"] };
    const specific = [
      "diff",
      "commitKeys",
      "baseCommitKey",
      "headCommitKey",
      "sourceBranch",
      "targetBranch",
      "mergeRequestKey",
      "post",
    ] as const;
    const required = allowed[value.changeType] ?? [];
    const permitted = new Set([...required, ...(optionalByType[value.changeType] ?? [])]);
    for (const key of required) {
      if ((value as Record<string, unknown>)[key] === undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: `Required when changeType is ${value.changeType}.` });
      }
    }
    for (const key of specific) {
      if ((value as Record<string, unknown>)[key] !== undefined && !permitted.has(key)) {
        ctx.addIssue({ code: "custom", path: [key], message: `Not allowed when changeType is ${value.changeType}.` });
      }
    }
    if (typeof value.diff === "string" && Buffer.byteLength(value.diff, "utf8") > GREPTILE_MAX_DIFF_BYTES) {
      ctx.addIssue({ code: "custom", path: ["diff"], message: "Diff exceeds Greptile's 3,000,000-byte limit." });
    }
  });

export const greptileOperations = [
  operation(
    "whoami",
    "Get Greptile API key details",
    "Return the organization, role, and creator of the connected Greptile API key.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_repositories",
    "List Greptile repositories",
    "List repositories connected to the Greptile organization, sorted by name. Filter by name or remoteUrl (for example github.com/acme/api) to find the repository id that the code review tools take.",
    "read",
    z
      .object({
        name: z.string().trim().min(1).max(2048).optional().describe("Repository name filter, for example acme/api."),
        remoteUrl: z
          .string()
          .trim()
          .min(1)
          .max(2048)
          .optional()
          .describe("Repository remote URL filter, for example github.com/acme/api."),
        pageSize: pageSizeSchema,
        cursor: cursorSchema,
      })
      .strict(),
  ),
  operation(
    "get_repository",
    "Get Greptile repository",
    "Get one Greptile repository by id.",
    "read",
    z.object({ id: idSchema.describe("Repository id from greptile_list_repositories.") }).strict(),
  ),
  operation(
    "create_code_review",
    "Run a Greptile code review",
    "Start a Greptile code review of a unified diff (DIFF), the changes between two pushed commits (COMMITS), or an open merge request (MERGE_REQUEST). Returns the new review with status PENDING. Then call greptile_get_code_review about every 30 seconds until status is COMPLETED, FAILED, or SKIPPED. A new review of the same head commit can cancel a running review, and post: true publishes the review on the merge request.",
    "write",
    createCodeReviewSchema,
  ),
  operation(
    "get_code_review",
    "Get Greptile code review",
    "Get a Greptile code review by id. When status is COMPLETED, result contains the summary, confidence score, and findings. While the review runs, check again after nextCheckAfterSeconds.",
    "read",
    z.object({ id: idSchema.describe("Code review id from greptile_create_code_review or greptile_list_code_reviews.") }).strict(),
  ),
  operation(
    "list_code_reviews",
    "List Greptile code reviews",
    "List code reviews in the Greptile organization, newest first, with optional repository, merge request, and status filters.",
    "read",
    z
      .object({
        repositoryId: idSchema.optional().describe("Only reviews of this repository."),
        remoteUrl: z.string().trim().min(1).max(2048).optional().describe("Only reviews of the repository with this remote URL."),
        mergeRequestKey: mergeRequestKeySchema.optional(),
        status: z
          .enum(["PENDING", "REVIEWING_FILES", "GENERATING_SUMMARY", "COMPLETED", "FAILED", "SKIPPED"])
          .optional()
          .describe("Only reviews with this status."),
        pageSize: pageSizeSchema,
        cursor: cursorSchema,
      })
      .strict(),
  ),
  operation(
    "list_findings",
    "List Greptile findings",
    "List Greptile review findings for one code review (reviewId alone), one merge request (repositoryId with mergeRequestKey), or one custom rule (customRuleId, optionally with repositoryId and mergeRequestKey).",
    "read",
    z
      .object({
        reviewId: idSchema.optional().describe("Return the findings of this code review. Cannot be combined with other filters."),
        customRuleId: idSchema.optional().describe("Return the findings that applied this custom rule."),
        repositoryId: idSchema.optional().describe("Repository id; use with mergeRequestKey."),
        mergeRequestKey: mergeRequestKeySchema.optional(),
        pageSize: pageSizeSchema,
        cursor: cursorSchema,
      })
      .strict()
      .superRefine((value, ctx) => {
        if (value.reviewId && (value.customRuleId || value.repositoryId || value.mergeRequestKey)) {
          ctx.addIssue({ code: "custom", path: ["reviewId"], message: "reviewId cannot be combined with another filter." });
          return;
        }
        if (value.mergeRequestKey && !value.repositoryId) {
          ctx.addIssue({ code: "custom", path: ["repositoryId"], message: "mergeRequestKey requires repositoryId." });
          return;
        }
        if (!value.reviewId && !value.customRuleId && !(value.repositoryId && value.mergeRequestKey)) {
          ctx.addIssue({
            code: "custom",
            path: [],
            message: "Provide reviewId, customRuleId, or repositoryId with mergeRequestKey.",
          });
        }
      }),
  ),
] as const;

export const GREPTILE_TOOLS = greptileOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read",
    openWorldHint: true,
  },
}));

const GREPTILE_RISKS = new Map(greptileOperations.map((op) => [op.name, op.risk]));

export function greptileRisk(name: string): "read" | "write" | "destructive" {
  return GREPTILE_RISKS.get(name) ?? "write";
}

const GREPTILE_HASHES = new Map(
  GREPTILE_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, greptileRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentGreptileCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = GREPTILE_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === greptileRisk(entry.toolName),
  );
}
