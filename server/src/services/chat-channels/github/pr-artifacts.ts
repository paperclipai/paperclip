import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { assets, issueAttachments, type Db } from "@paperclipai/db";
import { githubCommitSchema } from "@paperclipai/shared";
import { HttpError, forbidden, unprocessable } from "../../../errors.js";
import { getStorageService } from "../../../storage/index.js";
import {
  MAX_CHAT_PUBLICATION_TEXT_INPUT_LENGTH,
  MAX_HTML_ARTIFACT_INPUT_LENGTH,
  projectSafeChatPublicationText,
  projectSafeHtmlArtifactPublication,
} from "../../chat-publication-projection.js";

export const GITHUB_PR_ARTIFACT_NAME_MAX_LENGTH = 128;
export const GITHUB_PR_ARTIFACT_MARKDOWN_MAX_LENGTH =
  MAX_CHAT_PUBLICATION_TEXT_INPUT_LENGTH;
export const GITHUB_PR_ARTIFACT_BODY_MAX_LENGTH =
  MAX_HTML_ARTIFACT_INPUT_LENGTH;

export const GITHUB_PR_ARTIFACT_FORMAT_TO_PROVIDER = {
  markdown: "generic",
  html: "embedded_html",
} as const;

export type GitHubPullRequestArtifactFormat =
  keyof typeof GITHUB_PR_ARTIFACT_FORMAT_TO_PROVIDER;
export type GitHubPullRequestArtifactProviderType =
  (typeof GITHUB_PR_ARTIFACT_FORMAT_TO_PROVIDER)[GitHubPullRequestArtifactFormat];

const SAFE_ARTIFACT_NAME_RE = /^[^\x00-\x1f\x7f/\\]+$/;

export const readGitHubArtifactsInputSchema = z
  .object({
    number: z.number().int().min(1).optional(),
    commitOid: z
      .union([
        z.literal("current"),
        z.literal("all"),
        githubCommitSchema,
      ])
      .optional(),
    page: z.number().int().min(1).max(100).default(1),
  })
  .strict();

export const publishGitHubArtifactInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(GITHUB_PR_ARTIFACT_NAME_MAX_LENGTH)
      .refine(
        (value) =>
          SAFE_ARTIFACT_NAME_RE.test(value) &&
          value !== "." &&
          value !== ".." &&
          !value.includes(".."),
        "Artifact name must not contain path separators, '..', or control characters",
      ),
    format: z.enum(["markdown", "html"]),
    body: z
      .string()
      .min(1)
      .max(GITHUB_PR_ARTIFACT_BODY_MAX_LENGTH)
      .refine(
        (value) => value.trim().length > 0 && !value.includes("\u0000"),
        "Artifact body must be non-empty UTF-8 text without NUL bytes",
      )
      .optional(),
    attachmentId: z.string().uuid().optional(),
    reviewedCommit: githubCommitSchema,
    idempotencyKey: z.string().min(1).max(160),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasBody = value.body !== undefined;
    const hasAttachment = value.attachmentId !== undefined;
    if (hasBody === hasAttachment) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["body"],
        message: "Provide exactly one of body or attachmentId",
      });
      return;
    }
    if (
      value.body !== undefined &&
      value.format === "markdown" &&
      value.body.length > GITHUB_PR_ARTIFACT_MARKDOWN_MAX_LENGTH
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.too_big,
        maximum: GITHUB_PR_ARTIFACT_MARKDOWN_MAX_LENGTH,
        origin: "string",
        inclusive: true,
        path: ["body"],
        message: `Markdown artifact body must be at most ${GITHUB_PR_ARTIFACT_MARKDOWN_MAX_LENGTH} characters`,
      });
    }
  });

export type ReadGitHubArtifactsInput = z.infer<
  typeof readGitHubArtifactsInputSchema
>;
export type PublishGitHubArtifactInput = z.infer<
  typeof publishGitHubArtifactInputSchema
>;

export interface RawGitHubArtifactActor {
  id?: number;
  login?: string;
}

export interface RawGitHubPullRequestArtifact {
  id: number;
  number: number;
  type?: string | null;
  name: string;
  body?: string | null;
  commit_oid?: string | null;
  creator?: RawGitHubArtifactActor | null;
  updated_by_actor?: RawGitHubArtifactActor | null;
  created_at?: string | null;
  updated_at?: string | null;
  html_url?: string | null;
}

export interface RawGitHubPullRequestArtifactVersion {
  version: number;
  name: string;
  body?: string | null;
  commit_oid?: string | null;
  created_at?: string | null;
  actor?: RawGitHubArtifactActor | null;
}

export interface NormalizedGitHubPullRequestArtifact {
  id: string;
  number: number;
  name: string;
  format: GitHubPullRequestArtifactFormat;
  providerType: GitHubPullRequestArtifactProviderType;
  body: string;
  commitOid: string | null;
  url: string;
  creator: string | null;
  updatedBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface NormalizedGitHubPullRequestArtifactVersion {
  version: number;
  name: string;
  body: string;
  commitOid: string | null;
  createdAt: string | null;
  actor: string | null;
}

export interface GitHubArtifactApiClient {
  request<T>(
    path: string,
    options?: { method?: string; body?: unknown; accept?: string },
  ): Promise<T>;
}

export function githubPullRequestArtifactUrl(
  repository: string,
  pullNumber: number,
  artifactNumber: number,
): string {
  return `https://github.com/${repository}/pull/${pullNumber}/artifacts/${artifactNumber}`;
}

export function normalizeProviderArtifactType(
  rawType: string | null | undefined,
): {
  format: GitHubPullRequestArtifactFormat;
  providerType: GitHubPullRequestArtifactProviderType;
} {
  if (rawType === "embedded_html" || rawType === "html") {
    return { format: "html", providerType: "embedded_html" };
  }
  return { format: "markdown", providerType: "generic" };
}

export function normalizeGitHubPullRequestArtifact(
  raw: RawGitHubPullRequestArtifact,
  repository: string,
  pullNumber: number,
): NormalizedGitHubPullRequestArtifact {
  const { format, providerType } = normalizeProviderArtifactType(raw.type);
  const url =
    typeof raw.html_url === "string" && raw.html_url.trim().length > 0
      ? raw.html_url
      : githubPullRequestArtifactUrl(repository, pullNumber, raw.number);
  return {
    id: String(raw.id),
    number: raw.number,
    name: raw.name,
    format,
    providerType,
    body: typeof raw.body === "string" ? raw.body : "",
    commitOid:
      typeof raw.commit_oid === "string" && raw.commit_oid.length > 0
        ? raw.commit_oid
        : null,
    url,
    creator: raw.creator?.login ?? null,
    updatedBy: raw.updated_by_actor?.login ?? null,
    createdAt: raw.created_at ?? null,
    updatedAt: raw.updated_at ?? null,
  };
}

/**
 * Sanitize artifact content before publishing to GitHub.
 * Markdown uses full external chat projection; HTML preserves markup and
 * embedded data:image/* assets while still redacting credentials and secrets.
 */
export function sanitizeGitHubPullRequestArtifactBody(
  format: GitHubPullRequestArtifactFormat,
  body: string,
): string {
  if (format === "markdown") {
    return projectSafeChatPublicationText(body);
  }
  return projectSafeHtmlArtifactPublication(body);
}

export function parseReadGitHubArtifactsInput(
  input: unknown,
): ReadGitHubArtifactsInput {
  const parsed = readGitHubArtifactsInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new HttpError(
      400,
      parsed.error.issues[0]?.message ?? "Invalid read_artifacts parameters",
    );
  }
  return parsed.data;
}

export function parsePublishGitHubArtifactInput(
  input: unknown,
): PublishGitHubArtifactInput {
  const parsed = publishGitHubArtifactInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new HttpError(
      400,
      parsed.error.issues[0]?.message ?? "Invalid publish_artifact parameters",
    );
  }
  return parsed.data;
}

export async function readGitHubPullRequestArtifacts(
  api: GitHubArtifactApiClient,
  params: {
    repository: string;
    pullNumber: number;
    headSha: string;
    input: ReadGitHubArtifactsInput;
  },
) {
  const { repository, pullNumber, headSha, input } = params;
  if (input.number !== undefined) {
    const response = await api.request<{
      artifact: RawGitHubPullRequestArtifact;
      versions?: RawGitHubPullRequestArtifactVersion[];
      has_next_page?: boolean;
    }>(
      `/pulls/${pullNumber}/artifacts/${input.number}?per_page=100&page=${input.page}`,
    );
    const artifact = normalizeGitHubPullRequestArtifact(
      response.artifact,
      repository,
      pullNumber,
    );
    const versions: NormalizedGitHubPullRequestArtifactVersion[] = (
      response.versions ?? []
    ).map((version) => ({
      version: version.version,
      name: version.name,
      body: typeof version.body === "string" ? version.body : "",
      commitOid:
        typeof version.commit_oid === "string" && version.commit_oid.length > 0
          ? version.commit_oid
          : null,
      createdAt: version.created_at ?? null,
      actor: version.actor?.login ?? null,
    }));
    return {
      untrusted: true,
      reviewedCommit: headSha,
      artifact,
      versions,
      hasMoreVersions: Boolean(response.has_next_page),
      page: input.page,
    };
  }

  const query = new URLSearchParams({
    per_page: "100",
    page: String(input.page),
  });
  if (input.commitOid) {
    query.set("commit_oid", input.commitOid);
  }
  const rows = await api.request<RawGitHubPullRequestArtifact[]>(
    `/pulls/${pullNumber}/artifacts?${query.toString()}`,
  );
  const items = rows.map((row) =>
    normalizeGitHubPullRequestArtifact(row, repository, pullNumber),
  );
  return {
    untrusted: true,
    reviewedCommit: headSha,
    items,
    hasMore: rows.length === 100,
    page: input.page,
  };
}

export const GITHUB_PR_ARTIFACT_ATTACHMENT_READ_TIMEOUT_MS = 15_000;

export async function resolveGitHubArtifactBodyFromAttachment(
  db: Db,
  params: {
    companyId: string;
    issueId: string;
    attachmentId: string;
    format: GitHubPullRequestArtifactFormat;
    timeoutMs?: number;
  },
  storage = getStorageService(),
): Promise<string> {
  const maxLength =
    params.format === "markdown"
      ? GITHUB_PR_ARTIFACT_MARKDOWN_MAX_LENGTH
      : GITHUB_PR_ARTIFACT_BODY_MAX_LENGTH;
  const maxBytes = maxLength * 4;
  const timeoutMs =
    params.timeoutMs ?? GITHUB_PR_ARTIFACT_ATTACHMENT_READ_TIMEOUT_MS;
  const [attachment] = await db
    .select({ asset: assets })
    .from(issueAttachments)
    .innerJoin(
      assets,
      and(
        eq(assets.id, issueAttachments.assetId),
        eq(assets.companyId, params.companyId),
      ),
    )
    .where(
      and(
        eq(issueAttachments.id, params.attachmentId),
        eq(issueAttachments.companyId, params.companyId),
        eq(issueAttachments.issueId, params.issueId),
      ),
    );
  if (!attachment) {
    throw forbidden("Artifact attachment must belong to this task");
  }
  if (attachment.asset.byteSize > maxBytes) {
    throw new HttpError(
      400,
      `Artifact attachment exceeds the ${params.format} size limit`,
    );
  }
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let storedStream: { destroy: (err?: Error) => void } | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = unprocessable(
        "Artifact attachment read timed out. Retry this operation.",
        { code: "github_bot_temporarily_unavailable", retryable: true },
      );
      storedStream?.destroy(err);
      reject(err);
    }, timeoutMs);
  });

  const readBytes = async (): Promise<Buffer> => {
    const stored = await storage.getObject(
      params.companyId,
      attachment.asset.objectKey,
    );
    storedStream = stored.stream;
    if (timedOut) {
      stored.stream.destroy();
      throw unprocessable(
        "Artifact attachment read timed out. Retry this operation.",
        { code: "github_bot_temporarily_unavailable", retryable: true },
      );
    }
    const chunks: Buffer[] = [];
    let count = 0;
    try {
      for await (const chunk of stored.stream) {
        const buf = Buffer.from(chunk);
        count += buf.length;
        if (count > maxBytes) {
          throw new HttpError(
            400,
            `Artifact attachment exceeds the ${params.format} size limit`,
          );
        }
        chunks.push(buf);
      }
    } finally {
      stored.stream.destroy();
    }
    return Buffer.concat(chunks);
  };

  let bytes: Buffer;
  try {
    bytes = await Promise.race([readBytes(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (
    createHash("sha256").update(bytes).digest("hex") !==
    attachment.asset.sha256
  ) {
    throw forbidden("Artifact attachment changed before publication");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "Artifact attachment must be valid UTF-8 text");
  }
  if (text.trim().length === 0 || text.includes("\u0000")) {
    throw new HttpError(
      400,
      "Artifact attachment must be non-empty UTF-8 text without NUL bytes",
    );
  }
  if (text.length > maxLength) {
    throw new HttpError(
      400,
      `${params.format === "markdown" ? "Markdown" : "HTML"} artifact body must be at most ${maxLength} characters`,
    );
  }
  return text;
}

export async function publishGitHubPullRequestArtifact(
  api: GitHubArtifactApiClient,
  params: {
    repository: string;
    pullNumber: number;
    input: PublishGitHubArtifactInput;
    resolvedBody?: string;
  },
) {
  const { repository, pullNumber, input, resolvedBody } = params;
  const rawBody = resolvedBody ?? input.body;
  if (rawBody === undefined) {
    throw new HttpError(400, "Artifact body is missing");
  }
  const providerType = GITHUB_PR_ARTIFACT_FORMAT_TO_PROVIDER[input.format];
  const safeBody = sanitizeGitHubPullRequestArtifactBody(
    input.format,
    rawBody,
  );
  const published = await api.request<RawGitHubPullRequestArtifact>(
    `/pulls/${pullNumber}/artifacts/${encodeURIComponent(input.name)}`,
    {
      method: "PUT",
      body: {
        type: providerType,
        body: safeBody,
        commit_oid: input.reviewedCommit,
      },
    },
  );
  const normalized = normalizeGitHubPullRequestArtifact(
    published,
    repository,
    pullNumber,
  );
  return {
    id: normalized.id,
    number: normalized.number,
    name: normalized.name,
    format: normalized.format,
    commitOid: normalized.commitOid ?? input.reviewedCommit,
    url: normalized.url,
  };
}
