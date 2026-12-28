import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import {
  chatEndpoints,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolCatalogEntries,
  type Db,
} from "@paperclipai/db";
import {
  GITHUB_REVIEW_EXTENSION_CAPABILITY,
  MAX_GITHUB_REVIEW_EXTENSIONS,
  MAX_GITHUB_REVIEW_EXTENSION_CHARS,
  type GitHubReviewAssessment,
  type GitHubReviewExtensionContext,
  type GitHubReviewExtensionLink,
  type GitHubReviewExtensionRequest,
  type GitHubReviewExtensionResult,
  type GitHubReviewPolicy,
} from "@paperclipai/shared";
import { JsonRpcCallError } from "@paperclipai/plugin-sdk";
import { HttpError, badRequest } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { projectSafeChatPublicationText, sanitizeExternalChatUrl } from "../../chat-publication-projection.js";
import type { PluginWorkerManager } from "../../plugin-worker-manager.js";
import { findPluginWorkerUnavailableError } from "../../plugin-worker-unavailable-error.js";

const PHASE_TIMEOUT_MS = { instructions: 2_000, prepare: 5_000, publish: 10_000 } as const;
const MAX_TEXT_CHARS = 8_000;
const MAX_PATCH_CHARS = 4_000_000;
const WORKER_START_GRACE_ATTEMPTS = 2;

export type GitHubReviewExtensionWorkers = Pick<PluginWorkerManager, "call" | "getWorker" | "isRunning">;
export type GitHubReviewExtensionLinks = Record<string, GitHubReviewExtensionLink>;

type ReviewSource = {
  endpoint: Pick<typeof chatEndpoints.$inferSelect, "id" | "companyId" | "connectionId">;
  repository: string;
  repositoryId: string;
  number: number;
  replyId: string | null;
  policy: Pick<GitHubReviewPolicy, "publishSummary" | "publishInline" | "minimumCommentSeverity">;
};
type Extension = { id: string; pluginKey: string };

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TEXT_CHARS) : undefined;

export function githubReviewExtensionLink(link: unknown): GitHubReviewExtensionLink | null {
  const { label, url } = (link ?? {}) as Partial<GitHubReviewExtensionLink>;
  if (typeof label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 .:-]{0,59}$/.test(label)) return null;
  if (typeof url !== "string" || !/^https:\/\/[A-Za-z0-9.:-]+(?:\/[A-Za-z0-9._~%/-]*)?$/.test(url)) return null;
  const safe = sanitizeExternalChatUrl(url);
  if (!safe) return null;
  const rendered = `[${label}](${safe})`;
  return projectSafeChatPublicationText(rendered) === rendered ? { label, url: safe } : null;
}

function isStorable(value: unknown) {
  try {
    const json = JSON.stringify(value);
    return json.length <= MAX_GITHUB_REVIEW_EXTENSION_CHARS
      && !/(?:^|[^\\])(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/.test(json);
  } catch {
    return false;
  }
}

export function githubReviewExtensionService(db: Db, workers?: GitHubReviewExtensionWorkers) {
  async function enabledFor(companyId: string): Promise<Extension[]> {
    if (!workers) return [];
    const rows = await db
      .select({ id: plugins.id, pluginKey: plugins.pluginKey, manifest: plugins.manifestJson })
      .from(plugins)
      .innerJoin(pluginConfig, and(eq(pluginConfig.pluginId, plugins.id), eq(pluginConfig.companyId, companyId)))
      .leftJoin(pluginCompanySettings, and(
        eq(pluginCompanySettings.pluginId, plugins.id), eq(pluginCompanySettings.companyId, companyId),
      ))
      .where(and(
        eq(plugins.status, "ready"),
        or(isNull(pluginCompanySettings.id), ne(pluginCompanySettings.enabled, false)),
      ))
      .orderBy(asc(plugins.installOrder));
    return rows
      .filter(row => row.manifest.capabilities.includes(GITHUB_REVIEW_EXTENSION_CAPABILITY))
      .slice(0, MAX_GITHUB_REVIEW_EXTENSIONS);
  }

  async function inputAccepted(source: ReviewSource) {
    if (!source.endpoint.connectionId) return false;
    const [entry] = await db.select({ id: toolCatalogEntries.id }).from(toolCatalogEntries).where(and(
      eq(toolCatalogEntries.companyId, source.endpoint.companyId),
      eq(toolCatalogEntries.connectionId, source.endpoint.connectionId),
      eq(toolCatalogEntries.name, "github_bot:submit_review"),
      sql`${toolCatalogEntries.inputSchema}->'properties' ? 'extensions'`,
    )).limit(1);
    return Boolean(entry);
  }

  async function forReview(source: ReviewSource) {
    if (source.replyId || !source.policy.publishSummary) return [];
    const extensions = await enabledFor(source.endpoint.companyId);
    return extensions.length && await inputAccepted(source) ? extensions : [];
  }

  const context = (source: ReviewSource, headSha: string): GitHubReviewExtensionContext => ({
    companyId: source.endpoint.companyId,
    endpointId: source.endpoint.id,
    repository: { id: source.repositoryId, fullName: source.repository },
    pullNumber: source.number,
    headSha,
  });

  function warn(extension: Extension, request: GitHubReviewExtensionRequest, reason: string, rpcErrorCode?: number) {
    logger.warn({ pluginKey: extension.pluginKey, phase: request.phase, endpointId: request.endpointId,
      pullNumber: request.pullNumber, headSha: request.headSha, reason, rpcErrorCode },
    "GitHub review extension failed; continuing without it");
  }

  async function call(
    extension: Extension,
    request: GitHubReviewExtensionRequest,
    onUnavailable?: () => void,
  ): Promise<GitHubReviewExtensionResult> {
    if (!workers) return {};
    if (!workers.isRunning(extension.id)) {
      onUnavailable?.();
      warn(extension, request, "worker_unavailable");
      return {};
    }
    if (!workers.getWorker(extension.id)?.supportedMethods.includes("extendGitHubReview")) return {};
    try {
      const result = await workers.call(extension.id, "extendGitHubReview", request, PHASE_TIMEOUT_MS[request.phase]);
      return result && typeof result === "object" ? result : {};
    } catch (error) {
      if (findPluginWorkerUnavailableError(error)) onUnavailable?.();
      warn(extension, request, error instanceof Error ? error.name : "unknown",
        error instanceof JsonRpcCallError ? error.code : undefined);
      return {};
    }
  }

  async function instructions(source: ReviewSource, headSha: string) {
    const extensions = await forReview(source);
    const entries = await Promise.all(extensions.map(async extension =>
      [extension.pluginKey, text((await call(extension, { ...context(source, headSha), phase: "instructions" })).instructions)] as const));
    const provided = entries.filter(([, value]) => value);
    return provided.length ? { extensionInstructions: Object.fromEntries(provided) as Record<string, string> } : {};
  }

  async function prepare(
    source: ReviewSource,
    assessment: GitHubReviewAssessment,
    patches: ReadonlyMap<string, { patch?: string }>,
  ): Promise<Record<string, unknown> | undefined> {
    const { reviewedPaths } = assessment.coverage;
    if (!assessment.complete || !reviewedPaths.length) return undefined;
    const extensions = await forReview(source);
    if (!extensions.length) return undefined;
    const patchChars = reviewedPaths.reduce((total, path) => total + (patches.get(path)?.patch?.length ?? 0), 0);
    const patchesOmitted = patchChars > MAX_PATCH_CHARS;
    const files = reviewedPaths.map(path => ({ path, patch: patchesOmitted ? undefined : patches.get(path)?.patch }));
    const prepared = await Promise.all(extensions.map(async extension => {
      const request = {
        ...context(source, assessment.reviewedCommit),
        phase: "prepare" as const,
        input: assessment.extensions?.[extension.pluginKey],
        reviewedPaths,
        files,
        patchesOmitted,
      };
      const result = await call(extension, request);
      const rejected = text(result.rejected);
      if (rejected) {
        const guidance = text((await call(extension, { ...context(source, assessment.reviewedCommit), phase: "instructions" })).instructions);
        throw badRequest(
          [`Resubmit this review with a corrected extensions["${extension.pluginKey}"]. ${rejected}`, guidance].filter(Boolean).join("\n\n"),
          { reasonCode: "github_review_extension_rejected" },
        );
      }
      if (result.value === undefined || result.value === null) return null;
      if (!isStorable(result.value)) {
        warn(extension, request, "value_not_storable");
        return null;
      }
      return [extension.pluginKey, result.value] as const;
    }));
    const values = prepared.filter(entry => entry !== null);
    return values.length ? Object.fromEntries(values) : undefined;
  }

  async function publish(
    source: ReviewSource,
    assessment: GitHubReviewAssessment,
    saved: GitHubReviewExtensionLinks,
    previousAttempts: number,
  ): Promise<{ links: GitHubReviewExtensionLinks; retry?: HttpError }> {
    const values = assessment.extensions ?? {};
    if (source.replyId || !source.policy.publishSummary || !assessment.complete || !Object.keys(values).length) return { links: {} };
    const enabled = (await enabledFor(source.endpoint.companyId))
      .filter(({ pluginKey }) => Object.hasOwn(values, pluginKey) && !saved[pluginKey]);
    let retry: HttpError | undefined;
    const levels = { info: 0, warning: 1, error: 2 };
    const findings = source.policy.publishInline
      ? assessment.findings
        .filter(finding => levels[finding.severity] >= levels[source.policy.minimumCommentSeverity])
        .map(({ path, line, side, severity }) => ({ path, line, side, severity }))
      : [];
    const links = await Promise.all(enabled.map(async extension => {
      const { pluginKey } = extension;
      const request = { ...context(source, assessment.reviewedCommit), phase: "publish" as const, value: values[pluginKey], findings };
      const result = await call(extension, request, () => {
        if (previousAttempts < WORKER_START_GRACE_ATTEMPTS)
          retry = new HttpError(503, "A GitHub review extension is still starting", { retryable: true, retryAfterMs: 5_000 });
      });
      if (!result.link) return null;
      const link = githubReviewExtensionLink(result.link);
      if (!link) warn(extension, request, "unsafe_link");
      return link && [pluginKey, link] as const;
    }));
    return { links: { ...saved, ...Object.fromEntries(links.filter(entry => entry !== null)) }, retry };
  }

  return { instructions, prepare, publish };
}
