import { assertNotSupportSession } from "../services/cloud-support-session.js";
import { logger } from "../middleware/logger.js";
import { managedSkillContent } from "../services/managed-skill-content.js";
import type { SkillContentPublication } from "../services/managed-skill-content.js";
import { projectSkillSetupIdentity } from "../services/project-skill-source-bindings.js";
import { adoptProjectSkillRepository, projectSkillRepositories, skillSourceSyncService } from "../services/skill-source-sync.js";
import { skillAccessRequestContext, skillAccessService } from "../services/skill-access.js";
import { skillSourceService, type SkillSourceContext } from "../services/skill-sources.js";
import { skillSourceGitHubReader } from "../services/skill-source-github-access.js";
import { diffGitHubSkillUpdate } from "../services/skill-update-diff.js";
import { toolAccessService } from "../services/tool-access.js";
import { skillSourceCreateSchema, skillSourceDiscoverySchema, skillSourcePreviewSchema, skillSourceSelectionSchema, skillSourceSettingsSchema, skillSourceBranchesQuerySchema, projectSkillSourceAdoptSchema, skillSourceDisconnectSchema } from "@paperclipai/shared";
import type { ActivityPublication } from "../services/activity-log.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { once } from "node:events";
import type { SkillSourceDiscoveryEvent, SkillSourceUpdateDiff } from "@paperclipai/shared";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { activityLog, companySkills, companySkillMutationReceipts } from "@paperclipai/db";
import { persistActivity, publishActivity } from "../services/activity-log.js";
import { projectToolContext } from "../services/project-tool-context.js";
import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  catalogSkillListQuerySchema,
  companySkillCommentCreateSchema,
  companySkillCommentUpdateSchema,
  companySkillCreateSchema,
  companySkillFileDeleteSchema,
  companySkillFileUpdateSchema,
  companySkillForkSchema,
  companySkillImportSchema,
  companySkillInstallCatalogSchema,
  companySkillInstallUpdateSchema,
  companySkillListQuerySchema,
  companySkillProjectBrowseRequestSchema,
  companySkillProjectScanRequestSchema,
  companySkillRenameSchema,
  companySkillResetSchema,
  companySkillTestInputCreateSchema,
  companySkillTestInputUpdateSchema,
  companySkillTestRunTemplateCreateSchema,
  companySkillTestRunTemplateUpdateSchema,
  companySkillTestRunCreateSchema,
  companySkillTestRunListQuerySchema,
  companySkillUpdateSchema,
  companySkillVersionCreateSchema,
} from "@paperclipai/shared";
import { trackSkillImported } from "@paperclipai/shared/telemetry";
import { validate } from "../middleware/validate.js";
import { privateJsonEtag } from "../middleware/private-json-etag.js";
import {
  accessService,
  companySkillService,
  heartbeatService,
  issueService,
  logActivity,
} from "../services/index.js";
import {
  isGitRepoSkillImportSource,
  measureCompanySkillListRefresh,
  parseSkillImportSourceInput,
} from "../services/company-skills.js";
import {
  formatSkillDescriptionPreview,
  resolveSkillDescriptionPreviews,
} from "../services/company-skills-list-view.js";
import {
  getCatalogSkillOrThrow,
  listCatalogSkillsOrEmpty,
  readCatalogSkillFile,
} from "../services/skills-catalog.js";
import { badRequest, conflict, forbidden, unauthorized, notFound, HttpError } from "../errors.js";
import { assertAuthenticated, assertCompanyAccess, getActorInfo } from "./authz.js";
import { getTelemetryClient } from "../telemetry.js";
import {
  emitSkillCatalogInstalled,
  emitSkillCatalogViewed,
  emitSkillCreated,
  emitSkillDeleted,
  emitSkillForked,
  emitSkillSearched,
  emitSkillSourceAction,
  emitSkillStudioAction,
  emitSkillUpdated,
} from "../services/skill-telemetry.js";
import {
  companySkillPolicyService,
  normalizeSkillPolicySourceType,
  type SkillPolicyPrincipal,
} from "../services/company-skill-policy.js";
import { authorizationDeniedDetails, type AuthorizationActor } from "../services/authorization.js";
import {
  normalizeSkillPolicySourceLocator,
  type SkillPolicyAction,
  type SkillPolicyDecision,
  type SkillPolicyEvaluationResource,
} from "@paperclipai/shared";

type SkillTelemetryInput = {
  key: string;
  slug: string;
  sourceType: string;
  sourceLocator: string | null;
  metadata: Record<string, unknown> | null;
};

type SkillPolicyDenialResponse = {
  code: "skill_policy_denied";
  reason: SkillPolicyDecision["reason"];
  remediation?: string;
};

type SkillTestRunAssignmentAuthorizationScope = {
  issueId?: string | null;
  projectId?: string | null;
  parentIssueId?: string | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type SkillPolicyResourceInput =
  | SkillPolicyEvaluationResource
  | Promise<SkillPolicyEvaluationResource>
  | (() => SkillPolicyEvaluationResource | Promise<SkillPolicyEvaluationResource>);

const bundledAutocompleteSkillKeysCache = new Map<string, string[]>();
const bundledAutocompleteSkillKeysInFlight = new Map<string, Promise<string[]>>();
export const BUNDLED_AUTOCOMPLETE_REFRESH_COOLDOWN_MS = 5 * 60_000;
const bundledAutocompleteRefreshCooldowns = new WeakMap<
  object,
  Map<string, { missingKeys: Set<string>; attemptedAt: number }>
>();

export function findMissingVersionedBundledKeys(
  rows: ReadonlyArray<{ key: string; currentVersionId: string | null }>,
  expectedBundledKeys: readonly string[],
): string[] {
  if (expectedBundledKeys.length === 0) return [];
  const versionedKeys = new Set(
    rows.filter((row) => Boolean(row.currentVersionId)).map((row) => row.key),
  );
  return expectedBundledKeys.filter((key) => !versionedKeys.has(key));
}

export function isBundledRefreshCooledDown(
  db: object,
  companyId: string,
  missingKeys: readonly string[],
  nowMs: number,
): boolean {
  const companyMap = bundledAutocompleteRefreshCooldowns.get(db);
  const entry = companyMap?.get(companyId);
  if (!entry) return false;
  if (nowMs - entry.attemptedAt >= BUNDLED_AUTOCOMPLETE_REFRESH_COOLDOWN_MS) {
    companyMap?.delete(companyId);
    return false;
  }
  return missingKeys.every((key) => entry.missingKeys.has(key));
}

export function recordBundledRefreshCooldown(
  db: object,
  companyId: string,
  remainingMissingKeys: readonly string[],
  nowMs: number,
): void {
  let companyMap = bundledAutocompleteRefreshCooldowns.get(db);
  if (remainingMissingKeys.length === 0) {
    companyMap?.delete(companyId);
    return;
  }
  if (!companyMap) {
    companyMap = new Map();
    bundledAutocompleteRefreshCooldowns.set(db, companyMap);
  }
  companyMap.set(companyId, {
    missingKeys: new Set(remainingMissingKeys),
    attemptedAt: nowMs,
  });
}

async function readExpectedBundledSkillKeys(): Promise<string[]> {
  const cacheKey = process.cwd();
  const cached = bundledAutocompleteSkillKeysCache.get(cacheKey);
  if (cached) return cached;
  const inFlight = bundledAutocompleteSkillKeysInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const promise = (async () => {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const roots = [
      path.resolve(moduleDir, "../../skills"),
      path.resolve(process.cwd(), "skills"),
      path.resolve(moduleDir, "../../../skills"),
    ];
    let hadTransientError = false;
    for (const root of roots) {
      let entries;
      try {
        entries = await fs.readdir(root, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") hadTransientError = true;
        continue;
      }
      const keys: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          await fs.access(path.join(root, entry.name, "SKILL.md"));
          keys.push(`paperclipai/paperclip/${entry.name.toLowerCase()}`);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") hadTransientError = true;
        }
      }
      if (keys.length > 0) {
        keys.push("paperclipai/paperclip/first-task");
        if (!hadTransientError) {
          bundledAutocompleteSkillKeysCache.set(cacheKey, keys);
        }
        return keys;
      }
    }
    const fallback = ["paperclipai/paperclip/first-task"];
    if (!hadTransientError) {
      bundledAutocompleteSkillKeysCache.set(cacheKey, fallback);
    }
    return fallback;
  })();

  bundledAutocompleteSkillKeysInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    if (bundledAutocompleteSkillKeysInFlight.get(cacheKey) === promise) {
      bundledAutocompleteSkillKeysInFlight.delete(cacheKey);
    }
  }
}

export const SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS = 120;
export const SKILL_AUTOCOMPLETE_DESCRIPTION_SQL_PREFIX_CHARS = 360;

export function formatSkillAutocompleteDescription(
  raw: string | null,
  options?: { boundedPrefix?: boolean },
): { preview: string | null; needsFullFallback: boolean } {
  return formatSkillDescriptionPreview(raw, {
    maxChars: SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS,
    sqlPrefixChars: SKILL_AUTOCOMPLETE_DESCRIPTION_SQL_PREFIX_CHARS,
    boundedPrefix: options?.boundedPrefix,
  });
}

export function companySkillRoutes(db: Db, options: { pluginWorkerManager?: PluginWorkerManager } = {}) {
  const router = Router();
  router.use(skillAccessRequestContext);
  router.param("skillId", async (req, _res, next, id) => {
    try {
      if (req.actor.type === "none") throw unauthorized("Authentication required");
      assertCompanyAccess(req, String(req.params.companyId));
      const skill = await svc.getByRouteRef(String(req.params.companyId), id);
      if (!skill) throw notFound("Skill not found");
      req.params.skillId = skill.id;
      next();
    } catch (error) { next(error); }
  });
  router.param("sourceId", async (req, _res, next, id) => {
    try { assertCompanyAccess(req, String(req.params.companyId)); await skillAccessService(db).assertSource(String(req.params.companyId), id); next(); }
    catch (error) { next(error); }
  });
  const access = accessService(db);
  const svc = companySkillService(db);
  const sourceSvc = skillSourceService(db);
  const sourceSync = skillSourceSyncService(db);
  const issues = issueService(db);
  const heartbeat = heartbeatService(db, { pluginWorkerManager: options.pluginWorkerManager });
  const skillPolicies = companySkillPolicyService(db);

  function asString(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function deriveTrackedSkillRef(skill: SkillTelemetryInput): string | null {
    if (skill.metadata?.skillSourceId) return null;
    if (skill.sourceType === "skills_sh") {
      return skill.key;
    }
    if (skill.sourceType !== "github") {
      return null;
    }
    const hostname = asString(skill.metadata?.hostname);
    if (hostname !== "github.com") {
      return null;
    }
    return skill.key;
  }

  function firstQueryString(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    return undefined;
  }

  function optionalQueryBoolean(value: unknown) {
    const parsed = firstQueryString(value);
    if (parsed === undefined) return undefined;
    if (parsed === "true") return true;
    if (parsed === "false") return false;
    throw badRequest("Boolean query parameters must be true or false");
  }

  function queryStringArray(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
    return [];
  }

  function toSkillPolicyDenialResponse(
    decision: Pick<SkillPolicyDecision, "reason" | "remediation">,
  ): SkillPolicyDenialResponse {
    return {
      code: "skill_policy_denied",
      reason: decision.reason,
      ...(typeof decision.remediation === "string" ? { remediation: decision.remediation } : {}),
    };
  }

  function skillActor(req: Request) {
    if (req.actor.type === "agent") {
      return { type: "agent" as const, agentId: req.actor.agentId ?? null };
    }
    if (req.actor.type === "board") {
      return { type: "user" as const, userId: req.actor.userId ?? null };
    }
    return { type: "system" as const };
  }

  async function loadSkillForTelemetry(companyId: string, skillId: string) {
    try {
      return await svc.getById(companyId, skillId);
    } catch {
      return null;
    }
  }

  async function skillPolicyPrincipal(req: Request, companyId: string, database: Db = db): Promise<SkillPolicyPrincipal> {
    if (req.actor.type === "agent" && req.actor.agentId) {
      return companySkillPolicyService(database).resolveAgentPrincipal(companyId, req.actor.agentId);
    }
    if (req.actor.type === "board") {
      return { type: "board", id: req.actor.userId ?? "board", role: "board" };
    }
    throw unauthorized("Authentication required");
  }

  async function skillPolicyResource(input: {
    companyId: string;
    skillId?: string | null;
    skillKey?: unknown;
    sourceType?: string | null;
    sourceLocator?: unknown;
  }, database: Db = db): Promise<SkillPolicyEvaluationResource> {
    const stored = input.skillId ? await companySkillService(database).getById(input.companyId, input.skillId) : null;
    const sourceLocator = asString(input.sourceLocator) ?? stored?.sourceLocator ?? undefined;
    return {
      ...(input.skillId ? { skillId: input.skillId } : {}),
      ...(asString(input.skillKey) || stored?.key ? { skillKey: asString(input.skillKey) ?? stored?.key } : {}),
      ...((input.sourceType || stored?.sourceType) ? {
        sourceType: normalizeSkillPolicySourceType(input.sourceType ?? stored?.sourceType),
      } : {}),
      ...(sourceLocator ? { sourceLocator: normalizeSkillPolicySourceLocator(sourceLocator) } : {}),
    };
  }

  function skillImportPolicyResource(source: string): SkillPolicyEvaluationResource {
    const parsed = parseSkillImportSourceInput(source);
    const resolvedSource = parsed.resolvedSource;
    return {
      sourceType: normalizeSkillPolicySourceType(
        isGitRepoSkillImportSource(resolvedSource) ? "git" : /^https?:\/\//i.test(resolvedSource) ? "external_package" : "workspace",
      ),
      sourceLocator: normalizeSkillPolicySourceLocator(resolvedSource),
    };
  }

  async function assertCanMutateCompanySkills(
    req: Request,
    companyId: string,
    action: SkillPolicyAction,
    resource: SkillPolicyResourceInput = {},
    database: Db = db,
  ) {
    if (req.actor.type === "none") {
      throw unauthorized("Authentication required");
    }
    if (req.actor.type === "agent" && req.actor.companyId !== companyId) {
      throw forbidden("Agent key cannot access another company", { code: "skill_company_boundary_denied" });
    }
    assertCompanyAccess(req, companyId);
    const platformDecision = await accessService(database).decide({
      actor: req.actor,
      action: "skill_config:update",
      resource: { type: "company", companyId },
    });
    // Legacy missing-grant and suggest-change-consent denials are not platform
    // invariants for skills. The company skill policy is the governance layer;
    // authentication, company boundaries, and safety checks still fail closed.
    if (
      !platformDecision.allowed
      && !["deny_no_grant", "deny_missing_consent", "deny_missing_grant"].includes(platformDecision.reason)
    ) {
      throw forbidden(platformDecision.explanation, {
        code: platformDecision.reason === "deny_company_boundary"
          ? "skill_company_boundary_denied"
          : "skill_actor_restricted",
        reason: "platform_invariant",
      });
    }
    const resolvedResource = typeof resource === "function" ? await resource() : await resource;
    const policyDecision = await companySkillPolicyService(database).evaluate({
      companyId,
      principal: await skillPolicyPrincipal(req, companyId, database),
      action,
      resource: resolvedResource,
    });
    if (!policyDecision.allowed) {
      throw forbidden("Skill action denied by company policy", toSkillPolicyDenialResponse(policyDecision));
    }
  }

  function publishCommittedActivity(publication: ActivityPublication) {
    try { publishActivity(publication); }
    catch { logger.warn({ companyId: publication.companyId }, "Committed skill activity notification failed"); }
  }

  function contentPublication(req: Request, companyId: string, skillId: string, action: SkillPolicyAction,
    event: (skill: Parameters<NonNullable<SkillContentPublication["afterPublish"]>>[1],
      version: Parameters<NonNullable<SkillContentPublication["afterPublish"]>>[2]) => {
        action: string; entityType?: string; entityId?: string; details: Record<string, unknown>;
      }) {
    let publication: ActivityPublication | null = null;
    const hooks: SkillContentPublication = {
      validate: async tx => {
        const database = tx as unknown as Db;
        await assertCanMutateCompanySkills(req, companyId, action,
          () => skillPolicyResource({ companyId, skillId }, database), database);
      },
      afterPublish: async (tx, skill, version) => {
        const actor = getActorInfo(req);
        const activity = event(skill, version);
        publication = (await persistActivity(tx as unknown as Db, {
          companyId, ...actor, entityType: "company_skill", entityId: skill.id, ...activity,
        })).publication;
      },
    };
    return { hooks, publish() {
      if (!publication) return false;
      publishCommittedActivity(publication);
      return true;
    } };
  }

  async function assertCanOrchestrateSkillTestHarness(
    req: Request,
    companyId: string,
    assignmentScope: SkillTestRunAssignmentAuthorizationScope = {},
  ) {
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "tasks:assign",
      resource: {
        type: "issue",
        companyId,
        issueId: assignmentScope.issueId ?? null,
        projectId: assignmentScope.projectId ?? null,
        parentIssueId: assignmentScope.parentIssueId ?? null,
        assigneeAgentId: assignmentScope.assigneeAgentId ?? null,
        assigneeUserId: assignmentScope.assigneeUserId ?? null,
      },
      scope: assignmentScope,
    });
    if (decision.allowed) return;
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  async function loadSkillTestRunAssignmentScope(
    companyId: string,
    skillId: string,
    runId: string,
  ): Promise<SkillTestRunAssignmentAuthorizationScope> {
    const run = await svc.getTestRunDetail(companyId, skillId, runId);
    if (!run?.issueId) return {};
    const issue = await issues.getById(run.issueId);
    if (!issue || issue.companyId !== companyId) {
      return {
        issueId: run.issueId,
        assigneeAgentId: run.agentId ?? null,
      };
    }
    return {
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? run.agentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
    };
  }

  async function sourceOperation<T>(req: Request, companyId: string, operation: (context: SkillSourceContext) => Promise<T>) {
    assertCompanyAccess(req, companyId);
    const actor = getActorInfo(req);
    const publications: ActivityPublication[] = [];
    const setup = await projectSkillSetupIdentity(db, companyId, req.actor);
    try {
      const result = await operation({
        actor: skillActor(req),
        setup: { userId: setup.refreshUserId, agentId: setup.refreshAgentId, localTrusted: setup.refreshLocalTrusted },
        read: connectionId => skillSourceGitHubReader(db, companyId, req.actor, connectionId),
        authorize: (action, resource) => assertCanMutateCompanySkills(req, companyId, action, resource),
        audit: async (tx, sourceId, action, details) => {
          const { publication } = await persistActivity(tx as unknown as Db, { ...actor, companyId, action, entityType: "company_skill_source", entityId: sourceId, details });
          publications.push(publication);
        },
        checkpointActivity: () => { const mark = publications.length; return () => { publications.splice(mark); }; },
      });
      publications.forEach(publishActivity);
      return result;
    } finally {
      svc.invalidateInventoryFreshness?.(companyId);
    }
  }

  router.get("/companies/:companyId/skill-sources/project-repositories", async (req, res) => {
    const companyId = String(req.params.companyId);
    assertCompanyAccess(req, companyId);
    res.json(await projectSkillRepositories(db, companyId, req.actor));
  });
  router.post("/companies/:companyId/skill-sources/adopt-project", validate(projectSkillSourceAdoptSchema), async (req, res) => {
    const companyId = String(req.params.companyId);
    const result = await sourceOperation(req, companyId, context => adoptProjectSkillRepository(db, companyId, req.body.workspaceId, context.authorize));
    publishActivity(result.publication);
    emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_adopted_project" });
    res.status(202).json({ bindingId: result.bindingId });
  });
  router.patch("/companies/:companyId/skill-sources/:sourceId/settings", validate(skillSourceSettingsSchema), async (req, res) => {
    const companyId = String(req.params.companyId);
    const updated = await sourceOperation(req, companyId, context => sourceSvc.settings(companyId, String(req.params.sourceId), req.body, context));
    emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_updated" });
    res.json(updated);
  });
  router.get("/companies/:companyId/skill-sources/:sourceId/branches", async (req, res) => {
    const companyId = String(req.params.companyId);
    const input = skillSourceBranchesQuerySchema.parse({ connectionId: firstQueryString(req.query.connectionId) });
    const controller = new AbortController();
    const stop = () => controller.abort();
    res.once("close", stop);
    try { res.json(await sourceOperation(req, companyId, context => sourceSvc.branches(companyId, String(req.params.sourceId), input, context, controller.signal))); }
    finally { res.off("close", stop); }
  });
  router.get("/companies/:companyId/skill-sources/repositories", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const viewer = req.actor.type === "board"
      ? { userId: req.actor.userId ?? null, localTrusted: req.actor.source === "local_implicit" }
      : await projectToolContext(db, req.actor);
    res.json(await toolAccessService(db).listGitHubRepositories(companyId, viewer.userId, viewer.localTrusted));
  });
  router.get("/companies/:companyId/skill-sources", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await sourceSvc.list(companyId));
  });
  router.post("/companies/:companyId/skill-sources/discover", validate(skillSourceDiscoverySchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    res.vary("Accept");
    if (!req.get("Accept")?.includes("application/x-ndjson")) {
      const discovery = await sourceOperation(req, companyId, context => sourceSvc.discover(req.body, context));
      emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_discovered", skillCount: discovery.candidates.length });
      res.json(discovery);
      return;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    res.on("close", stop);
    const send = async (event: SkillSourceDiscoveryEvent) => {
      controller.signal.throwIfAborted();
      if (!res.headersSent) {
        res.set({ "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
        res.flushHeaders();
      }
      if (!res.write(`${JSON.stringify(event)}\n`)) {
        const stalled = setTimeout(() => {
          controller.abort();
          res.destroy();
        }, 30_000);
        stalled.unref();
        try {
          await once(res, "drain", { signal: controller.signal });
        } finally {
          clearTimeout(stalled);
        }
      }
    };
    try {
      const discovery = await sourceOperation(req, companyId, context => sourceSvc.discover(req.body, context, { signal: controller.signal, onProgress: send }));
      emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_discovered", skillCount: discovery.candidates.length });
      await send({ type: "complete", discovery });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Preserve normal HTTP errors (including session recovery) before streaming starts.
      if (!res.headersSent) throw error;
      await send({ type: "error", status: error instanceof HttpError ? error.status : 500,
        error: error instanceof HttpError ? error.message : "Repository scan interrupted. Try again." });
    } finally {
      res.off("close", stop);
      if (res.headersSent && !res.destroyed) res.end();
    }
  });
  router.post("/companies/:companyId/skill-sources/preview", validate(skillSourcePreviewSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    res.json(await sourceOperation(req, companyId, context => sourceSvc.preview(req.body, context)));
  });
  router.post("/companies/:companyId/skill-sources", validate(skillSourceCreateSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const created = await sourceOperation(req, companyId, context => sourceSvc.create(companyId, req.body, context));
    emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_connected", skillCount: created.imported?.length ?? created.source?.entries?.length });
    res.status(201).json(created);
  });
  router.get("/companies/:companyId/skill-sources/:sourceId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await sourceSvc.detail(companyId, req.params.sourceId as string));
  });
  router.patch("/companies/:companyId/skill-sources/:sourceId", validate(skillSourceSelectionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const updated = await sourceOperation(req, companyId, context => sourceSvc.refresh(companyId, req.params.sourceId as string, context, req.body));
    emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_updated" });
    res.json(updated);
  });
  router.post("/companies/:companyId/skill-sources/:sourceId/refresh", async (req, res) => {
    const companyId = req.params.companyId as string;
    const refreshed = await sourceOperation(req, companyId, context => sourceSync.refreshSource(companyId, req.params.sourceId as string, context));
    emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_refreshed" });
    res.json(refreshed);
  });
  router.delete("/companies/:companyId/skill-sources/:sourceId", (req, _res, next) => {
    assertCompanyAccess(req, req.params.companyId as string);
    next();
  }, validate(skillSourceDisconnectSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const disconnected = await sourceOperation(req, companyId, context => sourceSvc.disconnect(companyId, req.params.sourceId as string, context, req.body));
    emitSkillSourceAction({ companyId, actor: getActorInfo(req), action: "source_disconnected" });
    res.json(disconnected);
  });

  router.get("/skills/catalog", async (req, res) => {
    assertAuthenticated(req);
    const query = catalogSkillListQuerySchema.parse({
      kind: firstQueryString(req.query.kind),
      category: firstQueryString(req.query.category),
      q: firstQueryString(req.query.q),
    });
    const items = listCatalogSkillsOrEmpty(query);
    if (query.q || query.category || query.kind) {
      emitSkillSearched({
        actor: getActorInfo(req),
        surface: "catalog",
        hasQuery: Boolean(query.q),
        hasCategoryFilter: Boolean(query.category || query.kind),
        resultCount: items.length,
      });
    }
    res.json(items);
  });

  router.get("/skills/catalog/:catalogId/files", async (req, res) => {
    assertAuthenticated(req);
    const catalogRef = firstQueryString(req.query.ref) ?? (req.params.catalogId as string);
    const relativePath = firstQueryString(req.query.path) ?? "SKILL.md";
    const file = await readCatalogSkillFile(catalogRef, relativePath);
    const catalogSkill = getCatalogSkillOrThrow(catalogRef);
    emitSkillCatalogViewed({
      actor: getActorInfo(req),
      catalogSkill,
      viewKind: "file",
    });
    res.json(file);
  });

  router.get("/skills/catalog/:catalogId", async (req, res) => {
    assertAuthenticated(req);
    const catalogRef = firstQueryString(req.query.ref) ?? (req.params.catalogId as string);
    const catalogSkill = getCatalogSkillOrThrow(catalogRef);
    emitSkillCatalogViewed({
      actor: getActorInfo(req),
      catalogSkill,
      viewKind: "detail",
    });
    res.json(catalogSkill);
  });

  router.get(
    "/companies/:companyId/skills",
    privateJsonEtag({ cacheControl: "private, no-cache", weak: true }),
    async (req, res) => {
      const start = performance.now();
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const rawView = req.query.view;
      const view = rawView === undefined ? undefined : firstQueryString(rawView);
      if (rawView !== undefined && (Array.isArray(rawView) || (view !== "autocomplete" && view !== "list"))) {
        throw badRequest("Unsupported skills view");
      }
      if (view === "autocomplete") {
        const skillAccess = skillAccessService(db, req.actor);
        if (!skillAccess.canReadCompany(companyId)) {
          res.setHeader(
            "Server-Timing",
            `paperclip_skills;dur=${(performance.now() - start).toFixed(1)}, skills_refresh;dur=0.0`,
          );
          res.json([]);
          return;
        }
        const [visibilityCondition, expectedBundledKeys] = await Promise.all([
          skillAccess.condition(companyId),
          readExpectedBundledSkillKeys(),
        ]);
        const loadAutocompleteSkills = () =>
          db
            .select({
              id: companySkills.id,
              key: companySkills.key,
              name: companySkills.name,
              slug: companySkills.slug,
              description: sql<string | null>`left(${companySkills.description}, ${SKILL_AUTOCOMPLETE_DESCRIPTION_SQL_PREFIX_CHARS + 1})`,
              currentVersionId: companySkills.currentVersionId,
            })
            .from(companySkills)
            .where(and(eq(companySkills.companyId, companyId), visibilityCondition))
            .orderBy(asc(companySkills.name), asc(companySkills.key));
        let rows = await loadAutocompleteSkills();
        let refreshDurationMs = 0;
        const missingFromVisible = findMissingVersionedBundledKeys(rows, expectedBundledKeys);
        if (missingFromVisible.length > 0) {
          const loadCompanyBundledKeys = () =>
            db
              .select({
                key: companySkills.key,
                currentVersionId: companySkills.currentVersionId,
              })
              .from(companySkills)
              .where(
                and(
                  eq(companySkills.companyId, companyId),
                  inArray(companySkills.key, expectedBundledKeys),
                ),
              );
          const unfilteredBundledRows = await loadCompanyBundledKeys();
          const missingFromCompany = findMissingVersionedBundledKeys(
            unfilteredBundledRows,
            expectedBundledKeys,
          );
          if (
            missingFromCompany.length > 0
            && !isBundledRefreshCooledDown(db, companyId, missingFromCompany, Date.now())
          ) {
            const refreshStart = performance.now();
            await svc.refreshInventory(companyId);
            refreshDurationMs = performance.now() - refreshStart;
            rows = await loadAutocompleteSkills();
            const remainingVisibleMissing = findMissingVersionedBundledKeys(
              rows,
              expectedBundledKeys,
            );
            const remainingCompanyMissing =
              remainingVisibleMissing.length === 0
                ? []
                : findMissingVersionedBundledKeys(
                    await loadCompanyBundledKeys(),
                    expectedBundledKeys,
                  );
            recordBundledRefreshCooldown(db, companyId, remainingCompanyMissing, Date.now());
          }
        }
        const descriptionsById = await resolveSkillDescriptionPreviews(db, companyId, rows, {
          maxChars: SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS,
          sqlPrefixChars: SKILL_AUTOCOMPLETE_DESCRIPTION_SQL_PREFIX_CHARS,
          boundedPrefix: true,
        });
        res.setHeader(
          "Server-Timing",
          `paperclip_skills;dur=${(performance.now() - start).toFixed(1)}, skills_refresh;dur=${refreshDurationMs.toFixed(1)}`,
        );
        res.json(
          rows.map(({ id, key, name, slug }) => ({
            id,
            key,
            name,
            slug,
            description: descriptionsById.get(id) ?? null,
          })),
        );
        return;
      }
      const parsedQuery = companySkillListQuerySchema.parse({
        q: firstQueryString(req.query.q),
        sort: firstQueryString(req.query.sort),
        categories: [
          ...queryStringArray(req.query.category),
          ...queryStringArray(req.query.categories),
          ...queryStringArray(req.query["categories[]"]),
          ...queryStringArray(req.query.tag),
          ...queryStringArray(req.query.tags),
          ...queryStringArray(req.query["tags[]"]),
        ],
        scope: firstQueryString(req.query.scope),
        include: [
          ...queryStringArray(req.query.include),
          ...queryStringArray(req.query["include[]"]),
        ],
        folderId: firstQueryString(req.query.folderId),
        includeSubtree: optionalQueryBoolean(req.query.includeSubtree),
      });
      const { result, refreshDurationMs } = await measureCompanySkillListRefresh(() =>
        view === "list"
          ? svc.list(companyId, parsedQuery, { slim: true })
          : svc.list(companyId, parsedQuery),
      );
      if (parsedQuery.q || (parsedQuery.categories?.length ?? 0) > 0 || parsedQuery.folderId || parsedQuery.scope) {
        emitSkillSearched({
          companyId,
          actor: getActorInfo(req),
          surface: "library",
          hasQuery: Boolean(parsedQuery.q),
          hasCategoryFilter: Boolean((parsedQuery.categories?.length ?? 0) > 0 || parsedQuery.folderId || parsedQuery.scope),
          resultCount: result.length,
        });
      }
      res.setHeader(
        "Server-Timing",
        `paperclip_skills;dur=${(performance.now() - start).toFixed(1)}, skills_refresh;dur=${refreshDurationMs.toFixed(1)}`,
      );
      res.json(result);
    },
  );

  router.get("/companies/:companyId/skills/categories", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.categoryCounts(companyId));
  });

  router.get("/companies/:companyId/skills/:skillId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.detail(companyId, skillId, skillActor(req));
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json(result);
  });

  router.get("/companies/:companyId/skills/:skillId/fork-precheck", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.forkPrecheck(companyId, skillId, skillActor(req));
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json(result);
  });

  router.get("/companies/:companyId/skills/:skillId/versions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listVersions(companyId, skillId));
  });

  router.get("/companies/:companyId/skills/:skillId/versions/:versionId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const versionId = req.params.versionId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.getVersion(companyId, skillId, versionId);
    if (!result) {
      res.status(404).json({ error: "Skill version not found" });
      return;
    }
    res.json(result);
  });

  router.get("/companies/:companyId/skills/:skillId/test-inputs", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listTestInputs(companyId, skillId));
  });

  router.post(
    "/companies/:companyId/skills/:skillId/test-inputs",
    validate(companySkillTestInputCreateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }));
      const result = await svc.createTestInput(companyId, skillId, req.body, skillActor(req));
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_test_input_created",
        entityType: "company_skill_test_input",
        entityId: result.id,
        details: { skillId, name: result.name },
      });
      emitSkillStudioAction({ companyId, actor, action: "test_input_created" });
      res.status(201).json(result);
    },
  );

  router.patch(
    "/companies/:companyId/skills/:skillId/test-inputs/:inputId",
    validate(companySkillTestInputUpdateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      const inputId = req.params.inputId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }));
      const result = await svc.updateTestInput(companyId, skillId, inputId, req.body);
      if (!result) {
        res.status(404).json({ error: "Test input not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_test_input_updated",
        entityType: "company_skill_test_input",
        entityId: result.id,
        details: { skillId, changedKeys: Object.keys(req.body).sort() },
      });
      emitSkillStudioAction({ companyId, actor, action: "test_input_updated" });
      res.json(result);
    },
  );

  router.delete("/companies/:companyId/skills/:skillId/test-inputs/:inputId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const inputId = req.params.inputId as string;
    await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }));
    const result = await svc.deleteTestInput(companyId, skillId, inputId);
    if (!result) {
      res.status(404).json({ error: "Test input not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_test_input_deleted",
      entityType: "company_skill_test_input",
      entityId: result.id,
      details: { skillId, name: result.name },
    });
    emitSkillStudioAction({ companyId, actor, action: "test_input_deleted" });
    res.json(result);
  });

  router.get("/companies/:companyId/skill-test-run-templates", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listTestRunTemplates(companyId));
  });

  router.post(
    "/companies/:companyId/skill-test-run-templates",
    validate(companySkillTestRunTemplateCreateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit");
      const result = await svc.createTestRunTemplate(companyId, req.body, skillActor(req));
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_test_run_template_created",
        entityType: "company_skill_test_run_template",
        entityId: result.id,
        details: { name: result.name },
      });
      emitSkillStudioAction({ companyId, actor, action: "template_created" });
      res.status(201).json(result);
    },
  );

  router.patch(
    "/companies/:companyId/skill-test-run-templates/:templateId",
    validate(companySkillTestRunTemplateUpdateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const templateId = req.params.templateId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit");
      const result = await svc.updateTestRunTemplate(companyId, templateId, req.body, skillActor(req));
      if (!result) {
        res.status(404).json({ error: "Test run template not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_test_run_template_updated",
        entityType: "company_skill_test_run_template",
        entityId: result.id,
        details: { changedKeys: Object.keys(req.body).sort() },
      });
      emitSkillStudioAction({ companyId, actor, action: "template_updated" });
      res.json(result);
    },
  );

  router.delete("/companies/:companyId/skill-test-run-templates/:templateId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const templateId = req.params.templateId as string;
    await assertCanMutateCompanySkills(req, companyId, "skills.edit");
    const result = await svc.deleteTestRunTemplate(companyId, templateId);
    if (!result) {
      res.status(404).json({ error: "Test run template not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_test_run_template_deleted",
      entityType: "company_skill_test_run_template",
      entityId: result.id,
      details: { name: result.name },
    });
    emitSkillStudioAction({ companyId, actor, action: "template_deleted" });
    res.json(result);
  });

  router.get("/companies/:companyId/skills/:skillId/test-runs", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    assertNotSupportSession(req.actor);
    const query = companySkillTestRunListQuerySchema.parse({
      inputId: firstQueryString(req.query.inputId),
    });
    res.json(await svc.listTestRuns(companyId, skillId, query));
  });

  router.get("/companies/:companyId/skills/:skillId/test-runs/:runId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const runId = req.params.runId as string;
    assertCompanyAccess(req, companyId);
    assertNotSupportSession(req.actor);
    const result = await svc.getTestRunDetail(companyId, skillId, runId);
    if (!result) {
      res.status(404).json({ error: "Test run not found" });
      return;
    }
    res.json(result);
  });

  router.post(
    "/companies/:companyId/skills/:skillId/test-runs",
    validate(companySkillTestRunCreateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.test", () => skillPolicyResource({ companyId, skillId }));
      await assertCanOrchestrateSkillTestHarness(req, companyId, {
        assigneeAgentId: req.body.agentId,
      });
      const actor = getActorInfo(req);
      const skill = await svc.getById(companyId, skillId);
      let skillProjectId: string | undefined;
      if (skill?.accessSourceId) {
        const bindings = await skillAccessService(db).projectIds(companyId, skill.accessSourceId);
        const testActor: AuthorizationActor = { type: "agent", agentId: req.body.agentId, companyId, source: "agent_key",
          onBehalfOfUserId: req.actor.source === "local_implicit" ? null : req.actor.userId ?? req.actor.onBehalfOfUserId };
        for (const binding of bindings) {
          if ((await access.decide({ actor: testActor, action: "project:read", resource: { type: "project", companyId, projectId: binding.projectId } })).allowed) { skillProjectId = binding.projectId; break; }
        }
        if (!skillProjectId) throw forbidden("Choose an agent with access to this skill's project.");
      }
      const result = await svc.createTestRun(companyId, skillId, req.body, skillActor(req), {
        createHarnessIssue: async (harnessIssue) => {
          const created = await issues.create(companyId, {
            ...harnessIssue,
            ...(skillProjectId ? { projectId: skillProjectId, visibility: "private" as const } : {}),
            priority: "medium",
            createdByAgentId: actor.agentId,
            createdByUserId: actor.actorType === "user" ? actor.actorId : null,
            actorRunId: actor.runId,
          });
          await logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.created",
            entityType: "issue",
            entityId: created.id,
            details: {
              title: created.title,
              identifier: created.identifier,
              harnessKind: "skill_test",
              source: "company_skill_test_run",
              skillId,
            },
          });
          return { id: created.id };
        },
        wakeHarnessIssue: async (issueId, agentId) => heartbeat.wakeup(agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "skill_test_run_created",
          payload: { issueId, skillId },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: { issueId, source: "company.skill_test_run" },
        }),
        cleanupHarnessIssue: async (issueId) => {
          const issue = await issues.getById(issueId);
          if (!issue || issue.companyId !== companyId) return;
          await issues.update(issueId, {
            status: "cancelled",
            hiddenAt: new Date(),
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.actorType === "user" ? actor.actorId : null,
          });
          await logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "company.skill_test_harness_issue_cleaned_up",
            entityType: "issue",
            entityId: issueId,
            details: { skillId },
          });
        },
      });
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_test_run_created",
        entityType: "company_skill_test_run",
        entityId: result.id,
        issueId: result.issueId,
        details: {
          skillId,
          inputId: result.inputId,
          skillVersionId: result.skillVersionId,
          agentId: result.agentId,
          issueId: result.issueId,
        },
      });
      emitSkillStudioAction({ companyId, actor, action: "test_run_created", skill });
      res.status(201).json(result);
    },
  );

  router.post("/companies/:companyId/skills/:skillId/test-runs/:runId/cancel", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const runId = req.params.runId as string;
    await assertCanMutateCompanySkills(req, companyId, "skills.test", () => skillPolicyResource({ companyId, skillId }));
    await assertCanOrchestrateSkillTestHarness(req, companyId, await loadSkillTestRunAssignmentScope(companyId, skillId, runId));
    const actor = getActorInfo(req);
    const result = await svc.cancelTestRun(companyId, skillId, runId, {
      cancelHarnessIssue: async (issueId) => {
        const issue = await issues.getById(issueId);
        if (!issue || issue.companyId !== companyId) return;
        if (issue.executionRunId) {
          await heartbeat.cancelRun(issue.executionRunId, "Cancelled by skill test run request");
        }
        if (issue.status !== "done" && issue.status !== "cancelled") {
          await issues.update(issueId, {
            status: "cancelled",
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.actorType === "user" ? actor.actorId : null,
          });
        }
      },
    });
    if (!result) {
      res.status(404).json({ error: "Test run not found" });
      return;
    }
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_test_run_cancelled",
      entityType: "company_skill_test_run",
      entityId: result.id,
      issueId: result.issueId,
      details: { skillId, issueId: result.issueId },
    });
    emitSkillStudioAction({ companyId, actor, action: "test_run_cancelled" });
    res.json(result);
  });

  router.delete("/companies/:companyId/skills/:skillId/test-runs/:runId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const runId = req.params.runId as string;
    await assertCanMutateCompanySkills(req, companyId, "skills.test", () => skillPolicyResource({ companyId, skillId }));
    await assertCanOrchestrateSkillTestHarness(req, companyId, await loadSkillTestRunAssignmentScope(companyId, skillId, runId));
    const actor = getActorInfo(req);
    const result = await svc.deleteTestRun(companyId, skillId, runId, {
      hideHarnessIssue: async (issueId) => {
        const issue = await issues.getById(issueId);
        if (!issue || issue.companyId !== companyId) return;
        await issues.update(issueId, {
          hiddenAt: new Date(),
          actorAgentId: actor.agentId ?? null,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
        });
      },
    });
    if (!result) {
      res.status(404).json({ error: "Test run not found" });
      return;
    }
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_test_run_deleted",
      entityType: "company_skill_test_run",
      entityId: result.id,
      issueId: result.issueId,
      details: { skillId, issueId: result.issueId },
    });
    emitSkillStudioAction({ companyId, actor, action: "test_run_deleted" });
    res.json(result);
  });

  router.post(
    "/companies/:companyId/skills/:skillId/versions",
    validate(companySkillVersionCreateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.create", () => skillPolicyResource({ companyId, skillId }));
      const publication = contentPublication(req, companyId, skillId, "skills.create", (_skill, version) => ({
        action: "company.skill_version_created", entityType: "company_skill_version", entityId: version.id,
        details: { skillId, revisionNumber: version.revisionNumber, label: version.label },
      }));
      const result = await svc.createVersion(companyId, skillId, req.body, skillActor(req), { publication: publication.hooks });
      const actor = getActorInfo(req);
      if (!publication.publish()) await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_version_created",
        entityType: "company_skill_version",
        entityId: result.id,
        details: {
          skillId,
          revisionNumber: result.revisionNumber,
          label: result.label,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "version_published", skill: await loadSkillForTelemetry(companyId, skillId) });
      res.status(201).json(result);
    },
  );

  router.post("/companies/:companyId/skills/:skillId/star", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.starSkill(companyId, skillId, skillActor(req));
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_starred",
      entityType: "company_skill",
      entityId: skillId,
      details: { starCount: result.starCount },
    });
    emitSkillUpdated({ companyId, actor, changeKind: "starred", skill: await loadSkillForTelemetry(companyId, skillId) });
    res.json(result);
  });

  router.delete("/companies/:companyId/skills/:skillId/star", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.unstarSkill(companyId, skillId, skillActor(req));
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_unstarred",
      entityType: "company_skill",
      entityId: skillId,
      details: { starCount: result.starCount },
    });
    emitSkillUpdated({ companyId, actor, changeKind: "unstarred", skill: await loadSkillForTelemetry(companyId, skillId) });
    res.json(result);
  });

  router.post(
    "/companies/:companyId/skills/:skillId/fork",
    validate(companySkillForkSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(
        req,
        companyId,
        "skills.create",
        () => skillPolicyResource({ companyId, skillId }),
      );
      const sourceSkill = await svc.getById(companyId, skillId);
      const publication = contentPublication(req, companyId, skillId, "skills.create", skill => ({
        action: "company.skill_forked", details: { sourceSkillId: skillId, slug: skill.slug, name: skill.name,
          reassignedAgentIds: req.body.reassignAgentIds ?? [] },
      }));
      const result = await svc.forkSkill(companyId, skillId, req.body, skillActor(req), publication.hooks);
      const actor = getActorInfo(req);
      if (!publication.publish()) await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_forked",
        entityType: "company_skill",
        entityId: result.skill.id,
        details: {
          sourceSkillId: skillId,
          slug: result.skill.slug,
          name: result.skill.name,
          reassignedAgentIds: result.reassignments.map((entry: { agentId: string }) => entry.agentId),
        },
      });
      emitSkillForked({ companyId, actor, sourceSkill });
      res.status(201).json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/:skillId/rename",
    validate(companySkillRenameSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(
        req,
        companyId,
        "skills.edit",
        () => skillPolicyResource({ companyId, skillId }),
      );
      const before = (await svc.getById(companyId, skillId))!;
      const publication = contentPublication(req, companyId, skillId, "skills.edit", skill => ({
        action: "company.skill_renamed", details: { previousName: before.name, previousSlug: before.slug,
          previousKey: before.key, name: skill.name, slug: skill.slug, key: skill.key },
      }));
      const result = await svc.renameSkill(companyId, skillId, req.body, publication.hooks);
      const published = publication.publish();
      const changed = result.previousName !== result.skill.name
        || result.previousSlug !== result.skill.slug
        || result.previousKey !== result.skill.key;
      if (changed && !published) {
        const actor = getActorInfo(req);
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "company.skill_renamed",
          entityType: "company_skill",
          entityId: result.skill.id,
          details: {
            previousName: result.previousName,
            previousSlug: result.previousSlug,
            previousKey: result.previousKey,
            name: result.skill.name,
            slug: result.skill.slug,
            key: result.skill.key,
            reassignedAgentIds: result.reassignments.map((entry: { agentId: string }) => entry.agentId),
          },
        });
      }
      if (changed) {
        emitSkillUpdated({ companyId, actor: getActorInfo(req), changeKind: "renamed", skill: result.skill });
      }
      res.json(result);
    },
  );

  router.get("/companies/:companyId/skills/:skillId/comments", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listComments(companyId, skillId));
  });

  router.post(
    "/companies/:companyId/skills/:skillId/comments",
    validate(companySkillCommentCreateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      assertCompanyAccess(req, companyId);
      const result = await svc.createComment(companyId, skillId, req.body, skillActor(req));
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_comment_created",
        entityType: "company_skill_comment",
        entityId: result.id,
        details: { skillId, parentCommentId: result.parentCommentId },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "comment_created", skill: await loadSkillForTelemetry(companyId, skillId) });
      res.status(201).json(result);
    },
  );

  router.patch(
    "/companies/:companyId/skills/:skillId/comments/:commentId",
    validate(companySkillCommentUpdateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      const commentId = req.params.commentId as string;
      assertCompanyAccess(req, companyId);
      const result = await svc.updateComment(companyId, skillId, commentId, req.body, skillActor(req));
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_comment_updated",
        entityType: "company_skill_comment",
        entityId: result.id,
        details: { skillId },
      });
      res.json(result);
    },
  );

  router.delete("/companies/:companyId/skills/:skillId/comments/:commentId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const commentId = req.params.commentId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.deleteComment(companyId, skillId, commentId, skillActor(req));
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_comment_deleted",
      entityType: "company_skill_comment",
      entityId: result.id,
      details: { skillId },
    });
    emitSkillUpdated({ companyId, actor, changeKind: "comment_deleted", skill: await loadSkillForTelemetry(companyId, skillId) });
    res.json(result);
  });

  router.get("/companies/:companyId/skills/:skillId/update-status", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    assertCompanyAccess(req, companyId);
    const managed = await sourceSvc.sourceForSkill(companyId, skillId);
    if (managed) {
      const skill = await svc.getById(companyId, skillId);
      if (!managed.enabled || managed.entries.find(entry => entry.skillId === skillId)?.selection !== "selected") { res.json({ supported: false, reason: "Source is disconnected. Reconnect it in Skills → Sources.", trackingRef: managed.trackingRef, currentRef: skill?.sourceRef, latestRef: null, hasUpdate: false }); return; }
      const read = skillSourceGitHubReader(db, companyId, req.actor, managed.connectionId);
      const latest = await read(`/repos/${managed.fullName}/commits/${encodeURIComponent(managed.trackingRef)}`) as { sha: string };
      res.json({ supported: true, reason: null, trackingRef: managed.trackingRef, currentRef: skill?.sourceRef, latestRef: latest.sha, hasUpdate: latest.sha !== managed.lastScanCommit });
      return;
    }
    const result = await svc.updateStatus(companyId, skillId);
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json(result);
  });

  // Shows exactly what a pending tracked-source update would change, so a
  // reviewer never has to compare two full snapshots by eye.
  router.get("/companies/:companyId/skills/:skillId/update-diff", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    // The skillId parameter handler has already checked company access and that this actor can read the skill.
    assertCompanyAccess(req, companyId);
    const unsupported = (reason: string, currentRef: string | null = null, latestRef: string | null = null): SkillSourceUpdateDiff =>
      ({ supported: false, reason, currentRef, latestRef, hasUpdate: false, files: [], truncated: false });
    const skill = await svc.getById(companyId, skillId);
    if (!skill) { res.status(404).json({ error: "Skill not found" }); return; }
    const managed = await sourceSvc.sourceForSkill(companyId, skillId);
    const entry = managed?.entries.find(row => row.skillId === skillId);
    if (!managed || !entry) { res.json(unsupported("Only skills installed from a tracked GitHub source have an update diff.", skill.sourceRef ?? null)); return; }
    if (!managed.enabled || entry.selection !== "selected") { res.json(unsupported("Source is disconnected. Reconnect it in Skills → Sources.", skill.sourceRef ?? null)); return; }
    const currentRef = skill.sourceRef ?? null;
    if (!currentRef || !/^[a-f0-9]{40}$/i.test(currentRef)) { res.json(unsupported("The installed source revision is unknown.", currentRef)); return; }
    // Stop the GitHub reads and both scans when the caller goes away; they hold shared scan and download slots.
    const controller = new AbortController();
    const stop = () => { if (!res.writableEnded) controller.abort(); };
    res.once("close", stop);
    try {
      const read = skillSourceGitHubReader(db, companyId, req.actor, managed.connectionId);
      const latest = await read(`/repos/${managed.fullName}/commits/${encodeURIComponent(managed.trackingRef)}`, controller.signal) as { sha: string };
      if (latest.sha.toLowerCase() === currentRef.toLowerCase()) {
        res.json({ supported: true, reason: null, currentRef, latestRef: latest.sha, hasUpdate: false, files: [], truncated: false } satisfies SkillSourceUpdateDiff);
        return;
      }
      const diff = await diffGitHubSkillUpdate({
        repositoryUrl: managed.repositoryUrl, packageMode: managed.packageMode, skillPath: entry.path, installedCommitSha: currentRef, latestCommitSha: latest.sha,
      }, read, controller.signal);
      const result: SkillSourceUpdateDiff = diff.supported
        ? { supported: true, reason: null, currentRef, latestRef: latest.sha, hasUpdate: true, files: diff.files, truncated: diff.truncated }
        : { ...unsupported(diff.reason, currentRef, latest.sha), hasUpdate: true };
      res.json(result);
    } finally { res.off("close", stop); }
  });

  router.get("/companies/:companyId/skills/:skillId/files", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    const relativePath = String(req.query.path ?? "SKILL.md");
    assertCompanyAccess(req, companyId);
    const result = await svc.readFile(companyId, skillId, relativePath);
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json(result);
  });

  router.post(
    "/companies/:companyId/skills",
    validate(companySkillCreateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.create", {
        sourceType: "generated",
      });
      const { idempotencyKey, ...input } = req.body;
      const actor = getActorInfo(req);
      const runContext = req.actor.type === "agent" && req.actor.source === "agent_jwt" && req.actor.runId
        ? await projectToolContext(db, req.actor, true, "Skill") : null;
      const event = (skill: Awaited<ReturnType<typeof svc.createLocalSkill>>) => ({
        companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
        runId: actor.runId, agentApiKeyId: actor.agentApiKeyId, issueId: runContext?.issue.id,
        action: "company.skill_created", entityType: "company_skill", entityId: skill.id,
        details: { slug: skill.slug, name: skill.name, description: skill.description,
          sourceIssueId: runContext?.issue.id ?? null, versionId: skill.currentVersionId },
      });
      const receiptKey = idempotencyKey
        ? `skill:${companyId}:${actor.actorId}:${runContext?.issue.id ?? "board"}:${idempotencyKey}` : null;
      const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      let publication: ActivityPublication | null = null;
      const replay = async (database: Db) => {
        if (!receiptKey) return null;
        const [receipt] = await database.select().from(companySkillMutationReceipts).where(and(
          eq(companySkillMutationReceipts.companyId, companyId), eq(companySkillMutationReceipts.key, receiptKey)));
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) throw conflict("Skill idempotency key was used with different inputs");
          if (!await companySkillService(database).getById(companyId, receipt.skillId)) {
            throw conflict("Previously created skill is no longer available");
          }
          const { files } = await managedSkillContent(database).read(companyId, receipt.skillId, receipt.versionId);
          return { ...receipt.response, markdown: files.find(file => file.path === "SKILL.md")!.content };
        }
        const [prior] = await database.select().from(activityLog).where(and(
          eq(activityLog.companyId, companyId), eq(activityLog.action, "company.skill_created"),
          sql`${activityLog.details}->>'idempotencyKey' = ${receiptKey}`,
        ));
        if (!prior) return null;
        if (prior.details?.fingerprint !== fingerprint) throw conflict("Skill idempotency key was used with different inputs");
        const service = companySkillService(database);
        const skill = await service.getById(companyId, prior.entityId);
        if (!skill) throw conflict("Previously created skill is no longer available");
        return skill;
      };
      const prior = await replay(db);
      if (prior) { res.status(200).json(prior); return; }
      const replayed = new Error("Skill publication already committed");
      const hooks: SkillContentPublication = {
        beforeLock: async tx => {
          if (!receiptKey) return;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptKey}, 0))`);
          const [receipt] = await tx.select({ key: companySkillMutationReceipts.key }).from(companySkillMutationReceipts)
            .where(and(eq(companySkillMutationReceipts.companyId, companyId), eq(companySkillMutationReceipts.key, receiptKey)));
          if (receipt) throw replayed;
        },
        validate: async tx => {
          await assertCanMutateCompanySkills(req, companyId, "skills.create", { sourceType: "generated" }, tx as unknown as Db);
          if (runContext) await projectToolContext(tx as unknown as Db, req.actor, true, "Skill");
        },
        afterPublish: async (tx, row) => {
          const skill = (await companySkillService(tx as unknown as Db).getById(companyId, row.id))!;
          if (receiptKey) {
            const { markdown: _markdown, folderPath: _folderPath, ...response } = skill;
            await tx.insert(companySkillMutationReceipts).values({ companyId, key: receiptKey, fingerprint,
              skillId: skill.id, versionId: skill.currentVersionId!, response });
          }
          const activity = await persistActivity(tx as unknown as Db, {
            ...event(skill), details: { ...event(skill).details,
              ...(receiptKey ? { idempotencyKey: receiptKey, fingerprint } : {}) },
          });
          publication = activity.publication;
        },
      };
      try {
        const skill = await svc.createLocalSkill(companyId, input, skillActor(req), hooks);
        if (publication) publishCommittedActivity(publication);
        emitSkillCreated({
          companyId,
          actor,
          sourceType: skill.sourceType,
          fileCount: skill.fileInventory?.length,
        });
        res.status(201).json(skill);
      } catch (error) {
        if (error !== replayed) throw error;
        res.status(200).json(await replay(db));
      }
    },
  );

  router.patch(
    "/companies/:companyId/skills/:skillId",
    validate(companySkillUpdateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }));
      const result = await svc.updateSkill(companyId, skillId, req.body);

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_updated",
        entityType: "company_skill",
        entityId: result.id,
        details: {
          slug: result.slug,
          categories: result.categories,
          sharingScope: result.sharingScope,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "metadata", skill: result });

      res.json(result);
    },
  );

  router.patch(
    "/companies/:companyId/skills/:skillId/files",
    validate(companySkillFileUpdateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }));
      const { idempotencyKey, expectedVersionId, ...input } = req.body;
      const installed = await svc.getById(companyId, skillId);
      if (installed?.sourceType === "managed") {
        const actor = getActorInfo(req);
        const runContext = req.actor.type === "agent" && req.actor.source === "agent_jwt" && req.actor.runId
          ? await projectToolContext(db, req.actor, true, "Skill") : null;
        const receiptKey = idempotencyKey
          ? `skill-file:${companyId}:${actor.actorId}:${runContext?.issue.id ?? "board"}:${skillId}:${idempotencyKey}` : null;
        const fingerprint = createHash("sha256").update(JSON.stringify({ ...input, expectedVersionId })).digest("hex");
        const replay = async (database: Db) => {
          if (!receiptKey) return null;
          const [prior] = await database.select({ details: activityLog.details }).from(activityLog).where(and(
            eq(activityLog.companyId, companyId), eq(activityLog.action, "company.skill_file_updated"),
            sql`${activityLog.details}->>'idempotencyKey' = ${receiptKey}`,
          ));
          if (!prior) return null;
          if (prior.details?.fingerprint !== fingerprint) throw conflict("Skill file idempotency key was used with different inputs");
          return prior.details?.receipt;
        };
        const prior = await replay(db);
        if (prior) { res.json(prior); return; }
        let receipt: unknown;
        let publication: ActivityPublication | null = null;
        const replayed = new Error("Skill publication already committed");
        try {
          const result = await svc.updateFile(companyId, skillId, input.path, input.content, skillActor(req), {
            encoding: input.encoding, executable: input.executable, expectedVersionId,
            publication: {
              beforeLock: async tx => {
                if (!receiptKey) return;
                await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptKey}, 0))`);
                receipt = await replay(tx as unknown as Db);
                if (receipt) throw replayed;
              },
              validate: async tx => {
                await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }, tx as unknown as Db), tx as unknown as Db);
                if (runContext) await projectToolContext(tx as unknown as Db, req.actor, true, "Skill");
              },
              afterPublish: async (tx, _skill, version) => {
                receipt = { skillId, path: input.path, versionId: version.id, studioPath: `/skills/studio/${encodeURIComponent(skillId)}` };
                const activity = await persistActivity(tx as unknown as Db, {
                  companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
                  runId: actor.runId, agentApiKeyId: actor.agentApiKeyId, issueId: runContext?.issue.id,
                  action: "company.skill_file_updated", entityType: "company_skill", entityId: skillId,
                  details: { path: input.path, markdown: input.path === "SKILL.md", versionId: version.id,
                    sourceIssueId: runContext?.issue.id ?? null,
                    ...(receiptKey ? { idempotencyKey: receiptKey, fingerprint, receipt } : {}) },
                });
                publication = activity.publication;
              },
            },
          });
          if (publication) publishCommittedActivity(publication);
          emitSkillUpdated({ companyId, actor, changeKind: "file_saved", skill: installed });
          res.json(idempotencyKey ? receipt : result);
        } catch (error) {
          if (error !== replayed) {
            if (!receiptKey) throw error;
            receipt = await db.transaction(async tx => {
              await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptKey}, 0))`);
              return replay(tx as unknown as Db);
            });
            if (!receipt) throw error;
          }
          res.json(receipt);
        }
        return;
      }
      if (idempotencyKey) {
        const actor = getActorInfo(req);
        const runContext = req.actor.type === "agent" && req.actor.source === "agent_jwt" && req.actor.runId
          ? await projectToolContext(db, req.actor, true, "Skill") : null;
        const receiptKey = `skill-file:${companyId}:${actor.actorId}:${runContext?.issue.id ?? "board"}:${skillId}:${idempotencyKey}`;
        const fingerprint = createHash("sha256").update(JSON.stringify({ ...input, expectedVersionId })).digest("hex");
        const rollbackState: { current: { restore: () => Promise<void>; versionId: string | null } | null } = { current: null };
        const outcome = await db.transaction(async tx => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptKey}, 0))`);
          if (runContext) await projectToolContext(tx as unknown as Db, req.actor, true, "Skill");
          const [prior] = await tx.select().from(activityLog).where(and(
            eq(activityLog.companyId, companyId), eq(activityLog.action, "company.skill_file_updated"),
            sql`${activityLog.details}->>'idempotencyKey' = ${receiptKey}`,
          ));
          if (prior) {
            if (prior.details?.fingerprint !== fingerprint) throw conflict("Skill file idempotency key was used with different inputs");
            return { receipt: prior.details?.receipt, publication: null };
          }
          let publication: ActivityPublication | null = null;
          let receipt: { skillId: string; path: string; versionId: string | null; studioPath: string } | null = null;
          await companySkillService(tx as unknown as Db, { packageDb: db }).updateFile(companyId, skillId, input.path, input.content, skillActor(req), {
            encoding: input.encoding, executable: input.executable, expectedVersionId,
            onRollback: (restore, versionId) => { rollbackState.current = { restore, versionId }; },
            afterUpdate: async (versionId) => {
              receipt = { skillId, path: input.path, versionId, studioPath: `/skills/studio/${encodeURIComponent(skillId)}` };
              const activity = await persistActivity(tx as unknown as Db, {
                companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
                runId: actor.runId, agentApiKeyId: actor.agentApiKeyId, issueId: runContext?.issue.id,
                action: "company.skill_file_updated", entityType: "company_skill", entityId: skillId,
                details: { path: input.path, markdown: input.path === "SKILL.md", versionId,
                  sourceIssueId: runContext?.issue.id ?? null, idempotencyKey: receiptKey, fingerprint, receipt },
              });
              publication = activity.publication;
            },
          });
          return { receipt, publication };
        }).catch(async (error) => {
          if (rollbackState.current) {
            const { restore, versionId } = rollbackState.current;
            await db.transaction(async tx => {
              await tx.execute(sql`select ${companySkills.id} from ${companySkills} where ${companySkills.id} = ${skillId} and ${companySkills.companyId} = ${companyId} for update`);
              const [current] = await tx.select({ versionId: companySkills.currentVersionId }).from(companySkills)
                .where(and(eq(companySkills.id, skillId), eq(companySkills.companyId, companyId)));
              if (current && current.versionId === versionId) await restore();
            });
          }
          throw error;
        });
        if (outcome.publication) {
          publishActivity(outcome.publication);
          emitSkillUpdated({ companyId, actor, changeKind: "file_saved", skill: installed });
        }
        res.json(outcome.receipt);
        return;
      }
      const result = await svc.updateFile(
        companyId,
        skillId,
        String(req.body.path ?? ""),
        String(req.body.content ?? ""),
        skillActor(req),
        { encoding: req.body.encoding, executable: req.body.executable, expectedVersionId },
      );

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_file_updated",
        entityType: "company_skill",
        entityId: skillId,
        details: {
          path: result.path,
          markdown: result.markdown,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "file_saved", skill: installed });

      res.json(result);
    },
  );

  router.delete(
    "/companies/:companyId/skills/:skillId/files",
    validate(companySkillFileDeleteSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.edit", () => skillPolicyResource({ companyId, skillId }));
      const before = (await svc.getById(companyId, skillId))!;
      const publication = contentPublication(req, companyId, skillId, "skills.edit", (_skill, version) => ({
        action: "company.skill_file_deleted", details: { path: req.body.path, target: req.body.target,
          deletedPaths: before.fileInventory.map(file => file.path).filter(file => req.body.target === "folder"
            ? file.startsWith(`${req.body.path}/`) : file === req.body.path), versionId: version.id },
      }));
      const result = await svc.deleteFile(companyId, skillId, req.body, skillActor(req), publication.hooks);

      const actor = getActorInfo(req);
      if (!publication.publish()) await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_file_deleted",
        entityType: "company_skill",
        entityId: skillId,
        details: {
          path: result.path,
          target: result.target,
          deletedPaths: result.deletedPaths,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "file_deleted", skill: before });

      res.json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/import",
    validate(companySkillImportSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const source = String(req.body.source ?? "");
      await assertCanMutateCompanySkills(req, companyId, "skills.import", () => skillImportPolicyResource(source));
      const parsed = parseSkillImportSourceInput(source);
      const managedGitHub = !parsed.originalSkillsShUrl && /^https:\/\/github\.com\//.test(parsed.resolvedSource);
      const result = managedGitHub
        ? await sourceOperation(req, companyId, context => sourceSvc.importFromUrl(companyId, source, context))
        : await svc.importFromSource(companyId, source);

      const actor = getActorInfo(req);
      if (!managedGitHub) await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skills_imported",
        entityType: "company",
        entityId: companyId,
        details: {
          source,
          importedCount: result.imported.length,
          importedSlugs: result.imported.map((skill) => skill.slug),
          warningCount: result.warnings.length,
        },
      });
      const telemetryClient = getTelemetryClient();
      if (telemetryClient) {
        for (const skill of result.imported) {
          trackSkillImported(telemetryClient, {
            sourceType: skill.sourceType,
            skillRef: deriveTrackedSkillRef(skill),
          });
        }
      }

      res.status(201).json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/install-catalog",
    validate(companySkillInstallCatalogSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.install", {
        sourceType: "catalog",
        sourceLocator: req.body.catalogSkillId,
      });
      let committed: ActivityPublication | null = null;
      const result = await svc.installFromCatalog(companyId, req.body, action => ({
        validate: async tx => assertCanMutateCompanySkills(req, companyId, "skills.install", {
          sourceType: "catalog", sourceLocator: req.body.catalogSkillId,
        }, tx as unknown as Db),
        afterPublish: async (tx, skill) => {
          committed = (await persistActivity(tx as unknown as Db, {
            companyId, ...getActorInfo(req),
            action: action === "created" ? "company.skill_catalog_installed" : "company.skill_catalog_updated",
            entityType: "company_skill", entityId: skill.id,
            details: { action, catalogId: req.body.catalogSkillId, catalogKey: skill.key,
              slug: skill.slug, originHash: skill.sourceRef },
          })).publication;
        },
      }));

      const actor = getActorInfo(req);
      if (committed) publishCommittedActivity(committed);
      else await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: result.action === "created" ? "company.skill_catalog_installed" : "company.skill_catalog_updated",
        entityType: "company_skill",
        entityId: result.skill.id,
        details: {
          action: result.action,
          catalogId: result.catalogSkill.id,
          catalogKey: result.catalogSkill.key,
          slug: result.skill.slug,
          originHash: result.catalogSkill.contentHash,
          warningCount: result.warnings.length,
        },
      });
      if (result.action !== "unchanged") {
        emitSkillCatalogInstalled({
          companyId,
          actor,
          catalogSkill: result.catalogSkill,
          isUpdate: result.action === "updated",
        });
      }

      res.status(result.action === "created" ? 201 : 200).json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/browse-project",
    validate(companySkillProjectBrowseRequestSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.import", { sourceType: "workspace" });
      const result = await svc.browseProjectWorkspace(companyId, req.body);
      res.json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/scan-projects",
    validate(companySkillProjectScanRequestSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.import", { sourceType: "workspace" });
      const result = await svc.scanProjectWorkspaces(companyId, req.body);

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skills_scanned",
        entityType: "company",
        entityId: companyId,
        details: {
          mode: req.body.mode ?? "import",
          scannedProjects: result.scannedProjects,
          scannedWorkspaces: result.scannedWorkspaces,
          discovered: result.discovered,
          candidateCount: result.candidates.length,
          importedCount: result.imported.length,
          updatedCount: result.updated.length,
          conflictCount: result.conflicts.length,
          warningCount: result.warnings.length,
        },
      });
      const telemetryClient = getTelemetryClient();
      if (telemetryClient) {
        for (const _imported of result.imported) {
          trackSkillImported(telemetryClient, { sourceType: "local_path" });
        }
      }

      res.json(result);
    },
  );

  router.delete("/companies/:companyId/skills/:skillId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const skillId = req.params.skillId as string;
    await assertCanMutateCompanySkills(req, companyId, "skills.remove", () => skillPolicyResource({ companyId, skillId }));
    let committed: ActivityPublication | null = null;
    const result = await svc.deleteSkill(companyId, skillId, async (tx, deleted) => {
      for (const skill of deleted) committed = (await persistActivity(tx as unknown as Db, {
        companyId, ...getActorInfo(req), action: "company.skill_deleted", entityType: "company_skill",
        entityId: skill.id, details: { slug: skill.slug, name: skill.name },
      })).publication;
    }, async tx => {
      const database = tx as unknown as Db;
      await assertCanMutateCompanySkills(req, companyId, "skills.remove",
        () => skillPolicyResource({ companyId, skillId }, database), database);
    });
    if (!result) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }

    const actor = getActorInfo(req);
    if (committed) publishCommittedActivity(committed);
    else await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.skill_deleted",
      entityType: "company_skill",
      entityId: result.id,
      details: {
        slug: result.slug,
        name: result.name,
      },
    });
    emitSkillDeleted({ companyId, actor, skill: result });

    res.json(result);
  });

  router.post(
    "/companies/:companyId/skills/:skillId/audit",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.test", () => skillPolicyResource({ companyId, skillId }));
      const result = await svc.auditSkill(companyId, skillId);
      if (!result) {
        res.status(404).json({ error: "Skill not found" });
        return;
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_audited",
        entityType: "company_skill",
        entityId: skillId,
        details: {
          verdict: result.verdict,
          codes: result.codes,
          installedHash: result.installedHash,
          originHash: result.originHash,
          scanVersion: result.scanVersion,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "audited", skill: await loadSkillForTelemetry(companyId, skillId) });

      res.json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/:skillId/install-update",
    validate(companySkillInstallUpdateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.update", () => skillPolicyResource({ companyId, skillId }));
      const before = await svc.getById(companyId, skillId);
      const managed = await sourceSvc.sourceForSkill(companyId, skillId);
      if (managed) {
        if (managed.entries.find(entry => entry.skillId === skillId)?.selection !== "selected") throw conflict("This skill is no longer selected. Manage its source to resume syncing.");
        const result = await sourceOperation(req, companyId, context => sourceSvc.refresh(companyId, managed.id, context));
        const entry = result.source.entries.find(entry => entry.skillId === skillId);
        if (entry?.error || !entry?.present) throw conflict(entry?.error ?? "This skill was removed from its source. Its installed copy was kept.");
        const updatedSkill = await svc.getById(companyId, skillId);
        emitSkillUpdated({ companyId, actor: getActorInfo(req), changeKind: "upstream_updated", skill: updatedSkill ?? before });
        res.json(updatedSkill);
        return;
      }
      const publication = contentPublication(req, companyId, skillId, "skills.update", skill => ({
        action: "company.skill_update_installed", details: {
          slug: skill.slug, previousOriginHash: before?.metadata?.originHash ?? before?.sourceRef ?? null,
          previousOriginVersion: before?.metadata?.originVersion ?? null,
          newOriginHash: skill.metadata?.originHash ?? skill.sourceRef,
          newOriginVersion: skill.metadata?.originVersion ?? null,
          driftDetected: Boolean(before?.metadata?.userModifiedAt), force: Boolean(req.body.force),
          auditVerdict: skill.metadata?.auditVerdict ?? null,
        },
      }));
      const result = await svc.installUpdate(companyId, skillId, req.body, publication.hooks);
      if (!result) {
        res.status(404).json({ error: "Skill not found" });
        return;
      }

      const actor = getActorInfo(req);
      if (!publication.publish()) await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_update_installed",
        entityType: "company_skill",
        entityId: result.id,
        details: {
          slug: result.slug,
          previousOriginHash: before?.metadata?.originHash ?? before?.sourceRef ?? null,
          previousOriginVersion: before?.metadata?.originVersion ?? null,
          newOriginHash: result.metadata?.originHash ?? result.sourceRef,
          newOriginVersion: result.metadata?.originVersion ?? null,
          driftDetected: Boolean(before?.metadata?.userModifiedAt),
          force: Boolean(req.body.force),
          auditVerdict: result.metadata?.auditVerdict ?? null,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "upstream_updated", skill: result });

      res.json(result);
    },
  );

  router.post(
    "/companies/:companyId/skills/:skillId/reset",
    validate(companySkillResetSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const skillId = req.params.skillId as string;
      await assertCanMutateCompanySkills(req, companyId, "skills.reset", () => skillPolicyResource({ companyId, skillId }));
      const before = await svc.getById(companyId, skillId);
      const publication = contentPublication(req, companyId, skillId, "skills.reset", skill => ({
        action: "company.skill_reset", details: {
          slug: skill.slug, previousOriginHash: before?.metadata?.originHash ?? before?.sourceRef ?? null,
          previousOriginVersion: before?.metadata?.originVersion ?? null,
          newOriginHash: skill.metadata?.originHash ?? skill.sourceRef,
          newOriginVersion: skill.metadata?.originVersion ?? null,
          driftDetected: Boolean(before?.metadata?.userModifiedAt), force: Boolean(req.body.force),
          auditVerdict: skill.metadata?.auditVerdict ?? null,
        },
      }));
      const result = await svc.resetSkill(companyId, skillId, req.body, publication.hooks);
      if (!result) {
        res.status(404).json({ error: "Skill not found" });
        return;
      }

      const actor = getActorInfo(req);
      if (!publication.publish()) await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.skill_reset",
        entityType: "company_skill",
        entityId: result.id,
        details: {
          slug: result.slug,
          previousOriginHash: before?.metadata?.originHash ?? before?.sourceRef ?? null,
          previousOriginVersion: before?.metadata?.originVersion ?? null,
          newOriginHash: result.metadata?.originHash ?? result.sourceRef,
          newOriginVersion: result.metadata?.originVersion ?? null,
          driftDetected: Boolean(before?.metadata?.userModifiedAt),
          force: Boolean(req.body.force),
          auditVerdict: result.metadata?.auditVerdict ?? null,
        },
      });
      emitSkillUpdated({ companyId, actor, changeKind: "reset", skill: result });

      res.json(result);
    },
  );

  return router;
}
