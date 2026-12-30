import {
  extractTagLabelsFromKvLabels,
  mergeLegacyLabelsIntoKvLabels,
} from "../unified-labels.js";
import {
  applyKvLabelMutation,
  BUILT_IN_COMPANY_SCHEMAS,
  canonicalizeJsonSchema,
  CHANNEL_VISIBILITIES,
  channelPostInputSchema,
  createChannelInputSchema,
  createCompanySchemaInputSchema,
  formatEventCursor,
  KvLabelMutationSchema,
  matchesLabelFilter,
  normalizeChannelPath,
  OneLineAskSchema,
  OneLineConfirmSchema,
  parseDurationMs,
  parseEventCursor,
  parseSchemaRef,
  SchedulePostSchema,
  SCHEMA_REF_REGEX,
  splitMessageIntoTitleAndDescription,
  TaskClaimRequestSchema,
  TaskCompleteSchema,
  TaskFailSchema,
  TaskReleaseSchema,
  TaskRenewSchema,
  validateAgainstJsonSchema,
  validateAndSortBatchPlan,
  type AgentIdentityPolicy,
  type BatchCreatedTaskItem,
  type BatchCreateIssuesResult,
  type BoardEventActor,
  type BoardEventType,
  type BoardEventView,
  type ChannelPage,
  type ChannelView,
  type ClientScopes,
  type CommentView,
  type CompanyResolutionView,
  type CompanySchemaView,
  type HeadlessIssueView,
  type InteractionView,
  type IssueScope,
  type SchemaBlock,
  type ScheduleView,
  type TaskClaimView,
  type ThreadDetailView,
  type WhoAmIView,
} from "../headless/index.js";
import type { IssuePriority, IssueStatus } from "../constants.js";
import { createInMemoryRecordsStore } from "./memory-records.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InMemoryBackendOptions {
  companyId?: string;
  companyName?: string;
  companyPrefix?: string;
  agentIdentityPolicy?: AgentIdentityPolicy;
  initialTimeMs?: number;
}

interface StoredAgent {
  id: string;
  name: string;
  role: string;
  apiKey: string;
}

interface StoredBoardToken {
  token: string;
  userId: string;
  lockedProfile?: string;
  scopes?: ClientScopes;
}

interface StoredProject {
  id: string;
  slug: string;
  name: string;
}

interface StoredIssue extends HeadlessIssueView {
  claimToken: string | null;
  sourceTrust: string;
}

interface StoredBatchIdempotency {
  payloadHash: string;
  result: BatchCreateIssuesResult;
}

interface StoredChannel extends ChannelView {
  members: Set<string>;
}

interface ResolvedActor {
  principalType: "local_trusted" | "user" | "agent";
  userId: string | null;
  agentId: string | null;
  agentName: string | null;
  actorProfile: string | null;
  scopes: ClientScopes | null;
}

const PRIORITY_RANK: Record<IssuePriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export interface InMemoryPaperclipBackend {
  fetch: typeof globalThis.fetch;
  companyId: string;
  companyPrefix: string;
  advanceTime(ms: number): number;
  nowMs(): number;
  expireLeases(): BoardEventView[];
  setPolicy(policy: AgentIdentityPolicy): void;
  seedAgent(input: {
    id?: string;
    name: string;
    role?: string;
    apiKey: string;
  }): StoredAgent;
  seedBoardToken(input: StoredBoardToken): void;
  seedProject(input: { id?: string; slug: string; name?: string }): StoredProject;
  getState(): {
    channels: ChannelView[];
    issues: HeadlessIssueView[];
    events: BoardEventView[];
  };
}

function makeUuid(counter: number): string {
  const hex = counter.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

function jsonResponse(
  body: unknown,
  status = 200,
): Response {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(
  status: number,
  error: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return jsonResponse({ error, message, ...(extra ?? {}) }, status);
}

function channelMatchesPattern(channelPath: string, pattern: string): boolean {
  if (pattern === "*" || pattern === channelPath) return true;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    return channelPath === prefix || channelPath.startsWith(`${prefix}/`);
  }
  if (pattern.endsWith("/")) {
    const prefix = pattern.slice(0, -1);
    return channelPath === prefix || channelPath.startsWith(`${prefix}/`);
  }
  return false;
}

export function createInMemoryPaperclipBackend(
  opts: InMemoryBackendOptions = {},
): InMemoryPaperclipBackend {
  let uuidSeq = 1;
  let issueNumSeq = 0;
  let eventSeq = 0;
  let currentNowMs = opts.initialTimeMs ?? 1_770_000_000_000;

  const companyId = opts.companyId ?? makeUuid(uuidSeq++);
  const companyName = opts.companyName ?? "Default";
  const companyPrefix = (opts.companyPrefix ?? "PAP").toUpperCase();
  let agentIdentityPolicy: AgentIdentityPolicy =
    opts.agentIdentityPolicy ?? "open_local_profiles";

  const agents = new Map<string, StoredAgent>();
  const boardTokens = new Map<string, StoredBoardToken>();
  const projects = new Map<string, StoredProject>();
  const channels = new Map<string, StoredChannel>();
  const issues = new Map<string, StoredIssue>();
  const issueByIdentifier = new Map<string, string>();
  const commentsByIssue = new Map<string, CommentView[]>();
  const interactionsByIssue = new Map<string, InteractionView[]>();
  const schemasByRef = new Map<string, CompanySchemaView>();
  const schedules = new Map<string, ScheduleView>();
  const batchIdempotency = new Map<string, StoredBatchIdempotency>();
  const postIdempotency = new Map<string, string>();
  const commentIdempotency = new Map<string, CommentView>();
  const events: BoardEventView[] = [];
  const listeners = new Set<(event: BoardEventView) => void>();

  const nowIso = () => new Date(currentNowMs).toISOString();

  for (const builtIn of BUILT_IN_COMPANY_SCHEMAS) {
    schemasByRef.set(builtIn.ref, {
      id: makeUuid(uuidSeq++),
      companyId: null,
      name: builtIn.name,
      version: builtIn.version,
      ref: builtIn.ref,
      description: builtIn.description,
      jsonSchema: builtIn.jsonSchema,
      builtIn: true,
      createdAt: nowIso(),
    });
  }

  const publicIssueView = (issue: StoredIssue): HeadlessIssueView => {
    const { claimToken: _hidden, sourceTrust: _trust, ...view } = issue;
    return {
      ...view,
      kvLabels: { ...view.kvLabels },
      tagLabels: extractTagLabelsFromKvLabels(view.kvLabels, view.tagLabels),
      blocks: [...view.blocks],
      blockedByIssueIds: [...view.blockedByIssueIds],
    };
  };

  const emitEvent = (
    type: BoardEventType,
    actor: ResolvedActor,
    data: {
      channel?: string | null;
      issueId?: string | null;
      identifier?: string | null;
      payload?: Record<string, unknown>;
    },
  ): BoardEventView => {
    eventSeq += 1;
    const evt: BoardEventView = {
      cursor: formatEventCursor(eventSeq),
      seq: eventSeq,
      type,
      companyId,
      channel: data.channel ?? null,
      issueId: data.issueId ?? null,
      identifier: data.identifier ?? null,
      actor: {
        type: actor.agentId ? "agent" : actor.userId ? "user" : "system",
        id: actor.agentId ?? actor.userId,
        name: actor.agentName,
        profile: actor.actorProfile,
      },
      payload: data.payload ?? {},
      createdAt: nowIso(),
    };
    events.push(evt);
    for (const listener of [...listeners]) {
      listener(evt);
    }
    return evt;
  };

  const findIssue = (idOrIdentifier: string): StoredIssue | null => {
    const trimmed = idOrIdentifier.trim();
    if (issues.has(trimmed)) return issues.get(trimmed)!;
    const byId = issueByIdentifier.get(trimmed.toUpperCase());
    if (byId && issues.has(byId)) return issues.get(byId)!;
    return null;
  };

  const findProject = (idOrSlug: string): StoredProject | null => {
    const trimmed = idOrSlug.trim();
    for (const proj of projects.values()) {
      if (proj.id === trimmed || proj.slug === trimmed) {
        return proj;
      }
    }
    return null;
  };

  const recordsStore = createInMemoryRecordsStore({
    companyId,
    nextUuid: () => makeUuid(uuidSeq++),
    nowIso,
    findIssue: (idOrIdentifier) => {
      const found = findIssue(idOrIdentifier);
      return found ? publicIssueView(found) : null;
    },
    findAgentRole: (agentId) => agents.get(agentId)?.role ?? null,
  });

  const authenticate = (
    headers: Headers,
  ): { ok: true; actor: ResolvedActor } | { ok: false; response: Response } => {
    const authHeader = headers.get("authorization");
    const bearer = authHeader?.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : null;
    const requestedProfile = headers.get("x-paperclip-actor-profile")?.trim() || null;
    const rawScopes = headers.get("x-paperclip-actor-scopes");
    let headerScopes: ClientScopes | null = null;
    if (rawScopes) {
      try {
        headerScopes = JSON.parse(rawScopes) as ClientScopes;
      } catch {
        return {
          ok: false,
          response: errorResponse(400, "invalid_scopes", "Malformed X-Paperclip-Actor-Scopes header"),
        };
      }
    }

    if (bearer) {
      for (const agent of agents.values()) {
        if (agent.apiKey === bearer) {
          return {
            ok: true,
            actor: {
              principalType: "agent",
              userId: null,
              agentId: agent.id,
              agentName: agent.name,
              actorProfile: requestedProfile ?? agent.name,
              scopes: headerScopes,
            },
          };
        }
      }

      const boardToken = boardTokens.get(bearer);
      if (!boardToken) {
        return {
          ok: false,
          response: errorResponse(401, "unauthorized", "Invalid bearer token"),
        };
      }

      const effectiveProfile = boardToken.lockedProfile ?? requestedProfile;
      if (effectiveProfile) {
        const lower = effectiveProfile.toLowerCase();
        for (const agent of agents.values()) {
          if (agent.name.toLowerCase() === lower) {
            return {
              ok: false,
              response: errorResponse(
                409,
                "profile_matches_registered_agent",
                `Profile "${effectiveProfile}" matches registered agent @${agent.name}`,
                {
                  next: [
                    `pc agent connect ${agent.name}`,
                    `Pick a distinct profile name with --as`,
                  ],
                },
              ),
            };
          }
        }
        if (agentIdentityPolicy === "strict_agent_keys") {
          return {
            ok: false,
            response: errorResponse(
              403,
              "agent_key_required",
              `Company policy strict_agent_keys requires a dedicated agent API key for profile "${effectiveProfile}"`,
              { next: [`pc agent connect ${effectiveProfile}`] },
            ),
          };
        }
      }

      return {
        ok: true,
        actor: {
          principalType: "user",
          userId: boardToken.userId,
          agentId: null,
          agentName: null,
          actorProfile: effectiveProfile,
          scopes: boardToken.scopes ?? headerScopes,
        },
      };
    }

    // No bearer token
    if (agentIdentityPolicy !== "open_local_profiles") {
      return {
        ok: false,
        response: errorResponse(
          401,
          "unauthorized",
          `Policy ${agentIdentityPolicy} rejects unauthenticated requests`,
          { next: ["pc auth login"] },
        ),
      };
    }

    if (requestedProfile) {
      const lower = requestedProfile.toLowerCase();
      for (const agent of agents.values()) {
        if (agent.name.toLowerCase() === lower) {
          return {
            ok: false,
            response: errorResponse(
              409,
              "profile_matches_registered_agent",
              `Profile "${requestedProfile}" matches registered agent @${agent.name}`,
            ),
          };
        }
      }
    }

    return {
      ok: true,
      actor: {
        principalType: "local_trusted",
        userId: "local-board",
        agentId: null,
        agentName: null,
        actorProfile: requestedProfile,
        scopes: headerScopes,
      },
    };
  };

  const checkScopes = (
    actor: ResolvedActor,
    action: string,
    channelPath?: string | null,
  ): Response | null => {
    const scopes = actor.scopes;
    if (!scopes) return null;
    if (Array.isArray(scopes.actions) && !scopes.actions.includes(action)) {
      return errorResponse(
        403,
        "scope_denied",
        `Token scopes do not allow action "${action}"`,
      );
    }
    if (
      channelPath &&
      Array.isArray(scopes.channels) &&
      !scopes.channels.some((pat) => channelMatchesPattern(channelPath, pat))
    ) {
      return errorResponse(
        403,
        "scope_denied",
        `Token scopes do not allow channel "${channelPath}"`,
      );
    }
    return null;
  };

  const ensureChannel = (
    rawPath: string,
    actor: ResolvedActor,
    optsArg?: {
      description?: string | null;
      visibility?: "open" | "private";
      defaultProjectId?: string | null;
      queueConfig?: ChannelView["queueConfig"];
    },
  ): StoredChannel => {
    const { path } = normalizeChannelPath(rawPath, { allowSubtreePrefix: false });
    const existing = channels.get(path);
    if (existing) {
      existing.lastActivityAt = nowIso();
      existing.updatedAt = nowIso();
      if (optsArg?.description !== undefined) existing.description = optsArg.description;
      if (optsArg?.visibility !== undefined) existing.visibility = optsArg.visibility;
      if (optsArg?.defaultProjectId !== undefined) {
        existing.defaultProjectId = optsArg.defaultProjectId;
      }
      if (optsArg?.queueConfig !== undefined) existing.queueConfig = optsArg.queueConfig;
      return existing;
    }

    // Inherit private visibility if any ancestor path is private
    let inheritedPrivate = false;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const parentPath = parts.slice(0, i).join("/");
      const parent = channels.get(parentPath);
      if (parent?.visibility === "private") {
        inheritedPrivate = true;
        break;
      }
    }

    const visibility =
      optsArg?.visibility ?? (inheritedPrivate ? "private" : "open");
    const ts = nowIso();
    const created: StoredChannel = {
      id: makeUuid(uuidSeq++),
      companyId,
      path,
      description: optsArg?.description ?? null,
      visibility: CHANNEL_VISIBILITIES.includes(visibility) ? visibility : "open",
      defaultProjectId: optsArg?.defaultProjectId ?? null,
      queueConfig: optsArg?.queueConfig ?? {},
      threadCount: 0,
      openTaskCount: 0,
      readyTaskCount: 0,
      lastActivityAt: ts,
      createdAt: ts,
      updatedAt: ts,
      members: new Set(
        [actor.userId, actor.agentId].filter((v): v is string => Boolean(v)),
      ),
    };
    channels.set(path, created);
    return created;
  };

  const validateBlocks = (blocks: SchemaBlock[] | undefined): Response | null => {
    if (!blocks || blocks.length === 0) return null;
    for (const block of blocks) {
      const ref = `${block.schema}@${block.version}`;
      const schemaEntry = schemasByRef.get(ref);
      if (!schemaEntry) {
        return errorResponse(
          404,
          "schema_not_found",
          `Schema "${ref}" is not registered`,
        );
      }
      const check = validateAgainstJsonSchema(schemaEntry.jsonSchema, block.data);
      if (!check.valid) {
        return errorResponse(
          400,
          "invalid_schema_block",
          `Block ${ref} failed schema validation: ${check.errors.join("; ")}`,
          { errors: check.errors, schema: ref },
        );
      }
    }
    return null;
  };

  const isTaskBlocked = (issue: StoredIssue): boolean => {
    if (issue.blockedByIssueIds.length === 0) return false;
    return issue.blockedByIssueIds.some((blockerId) => {
      const blocker = issues.get(blockerId);
      return blocker ? blocker.status !== "done" : true;
    });
  };

  const isTaskReadyInPool = (issue: StoredIssue): boolean => {
    if (issue.scope === "chat") return false;
    if (issue.status !== "todo") return false;
    if (issue.assigneeAgentId !== null || issue.assigneeUserId !== null) {
      return false;
    }
    if (issue.claimToken !== null || issue.claimLeaseExpiresAt !== null) {
      return false;
    }
    if (isTaskBlocked(issue)) return false;
    return true;
  };

  const refreshChannelCounts = (ch: StoredChannel): void => {
    let threads = 0;
    let openTasks = 0;
    let readyTasks = 0;
    for (const issue of issues.values()) {
      if (issue.channelId !== ch.id) continue;
      threads += 1;
      if (issue.status !== "done" && issue.status !== "cancelled") {
        openTasks += 1;
      }
      if (isTaskReadyInPool(issue)) {
        readyTasks += 1;
      }
    }
    ch.threadCount = threads;
    ch.openTaskCount = openTasks;
    ch.readyTaskCount = readyTasks;
  };

  const unblockDependents = (completedIssue: StoredIssue, actor: ResolvedActor): void => {
    for (const candidate of issues.values()) {
      if (!candidate.blockedByIssueIds.includes(completedIssue.id)) continue;
      if (!isTaskBlocked(candidate) && candidate.status === "todo") {
        candidate.cursor = formatEventCursor(eventSeq + 1);
        emitEvent("task.unblocked", actor, {
          channel: candidate.channel,
          issueId: candidate.id,
          identifier: candidate.identifier,
          payload: { unblockedBy: completedIssue.identifier },
        });
        if (isTaskReadyInPool(candidate)) {
          candidate.cursor = formatEventCursor(eventSeq + 1);
          emitEvent("task.ready", actor, {
            channel: candidate.channel,
            issueId: candidate.id,
            identifier: candidate.identifier,
            payload: {},
          });
        }
      }
    }
  };

  const expireLeases = (): BoardEventView[] => {
    const emitted: BoardEventView[] = [];
    const sysActor: ResolvedActor = {
      principalType: "local_trusted",
      userId: null,
      agentId: null,
      agentName: "lease-reconciler",
      actorProfile: null,
      scopes: null,
    };

    for (const issue of issues.values()) {
      if (issue.status !== "in_progress" || !issue.claimLeaseExpiresAt) continue;
      const expMs = Date.parse(issue.claimLeaseExpiresAt);
      if (Number.isFinite(expMs) && expMs <= currentNowMs) {
        const ch = issue.channel ? channels.get(issue.channel) : undefined;
        const maxAttempts = ch?.queueConfig.maxClaimAttempts ?? 3;
        issue.claimEpoch += 1;
        issue.claimToken = null;
        issue.claimHolderAgentId = null;
        issue.claimHolderUserId = null;
        issue.claimHolderProfile = null;
        issue.claimLeaseExpiresAt = null;
        issue.updatedAt = nowIso();

        if (issue.claimAttemptCount >= maxAttempts) {
          issue.status = "blocked";
          const evt = emitEvent("task.lease_poison_blocked", sysActor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { attemptCount: issue.claimAttemptCount, maxAttempts },
          });
          issue.cursor = evt.cursor;
          emitted.push(evt);
        } else {
          issue.status = "todo";
          const evtExpired = emitEvent("task.lease_expired_requeued", sysActor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { attemptCount: issue.claimAttemptCount },
          });
          const evtReady = emitEvent("task.ready", sysActor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { requeued: true },
          });
          issue.cursor = evtReady.cursor;
          emitted.push(evtExpired, evtReady);
        }
      }
    }
    return emitted;
  };

  const matchesEventFilters = (
    evt: BoardEventView,
    params: URLSearchParams,
  ): boolean => {
    const issueIdParam = params.get("issueId");
    if (issueIdParam) {
      const target = findIssue(issueIdParam);
      if (target) {
        if (evt.issueId !== target.id) return false;
      } else if (evt.issueId !== issueIdParam && evt.identifier !== issueIdParam.toUpperCase()) {
        return false;
      }
    }

    const channelParam = params.get("channel");
    if (channelParam) {
      const norm = normalizeChannelPath(channelParam, { allowSubtreePrefix: true });
      if (!evt.channel) return false;
      if (norm.isSubtreePrefix) {
        if (evt.channel !== norm.path && !evt.channel.startsWith(`${norm.path}/`)) {
          return false;
        }
      } else if (evt.channel !== norm.path) {
        return false;
      }
    }

    const eventTypes = params.getAll("event");
    if (eventTypes.length > 0 && !eventTypes.includes(evt.type)) {
      return false;
    }

    const labelFilters = params.getAll("label");
    if (labelFilters.length > 0) {
      const issue = evt.issueId ? issues.get(evt.issueId) : undefined;
      if (!issue) return false;
      if (
        !labelFilters.every((expr) =>
          matchesLabelFilter(issue.kvLabels, issue.tagLabels, expr),
        )
      ) {
        return false;
      }
    }

    const schemaParam = params.get("schema");
    if (schemaParam) {
      const issue = evt.issueId ? issues.get(evt.issueId) : undefined;
      const issueMatch = issue?.blocks.some(
        (b) => `${b.schema}@${b.version}` === schemaParam,
      );
      const payloadBlocks = Array.isArray(evt.payload?.blocks)
        ? (evt.payload.blocks as SchemaBlock[])
        : [];
      const payloadMatch = payloadBlocks.some(
        (b) => `${b.schema}@${b.version}` === schemaParam,
      );
      if (!issueMatch && !payloadMatch) return false;
    }

    return true;
  };

  const checkClaimMutationAuth = (
    issue: StoredIssue,
    actor: ResolvedActor,
    claimTokenHeader: string | null,
    bodyToken: string | undefined,
    bodyEpoch: number | undefined,
  ): Response | null => {
    expireLeases();
    if (issue.status !== "in_progress") {
      return errorResponse(
        409,
        "claim_lost",
        "Task is no longer in progress",
        { claimEpoch: issue.claimEpoch, status: issue.status },
      );
    }
    const token = claimTokenHeader ?? bodyToken ?? null;
    if (!token || !issue.claimToken || token !== issue.claimToken) {
      return errorResponse(
        409,
        "claim_lost",
        "Task claim token is invalid, expired, or superseded",
        { claimEpoch: issue.claimEpoch },
      );
    }
    if (bodyEpoch !== undefined && bodyEpoch !== issue.claimEpoch) {
      return errorResponse(
        409,
        "claim_lost",
        "Task claim epoch has changed",
        { claimEpoch: issue.claimEpoch },
      );
    }
    if (
      agentIdentityPolicy === "delegated_profiles" &&
      actor.actorProfile &&
      issue.claimHolderProfile &&
      actor.actorProfile !== issue.claimHolderProfile
    ) {
      return errorResponse(
        403,
        "profile_mismatch",
        `Claim is held by profile "${issue.claimHolderProfile}", not "${actor.actorProfile}"`,
      );
    }
    return null;
  };

  const fetchHandler: typeof globalThis.fetch = async (input, init) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(reqUrl, "http://127.0.0.1:3100");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const pathname = url.pathname;

    let bodyJson: unknown = undefined;
    if (typeof FormData !== "undefined" && init?.body instanceof FormData) {
      bodyJson = init.body;
    } else if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        bodyJson = JSON.parse(init.body);
      } catch {
        return errorResponse(400, "invalid_json", "Invalid JSON request body");
      }
    }

    const auth = authenticate(headers);
    if (!auth.ok) return auth.response;
    const actor = auth.actor;

    // 1. Resolve default company
    if (method === "GET" && pathname === "/api/companies/resolve-default") {
      const requested = url.searchParams.get("company")?.trim();
      if (requested) {
        if (
          requested.toLowerCase() !== companyId &&
          requested.toUpperCase() !== companyPrefix
        ) {
          return errorResponse(
            404,
            "company_not_found",
            `Company "${requested}" not found`,
          );
        }
      }
      const res: CompanyResolutionView = {
        id: companyId,
        name: companyName,
        issuePrefix: companyPrefix,
        agentIdentityPolicy,
      };
      return jsonResponse(res);
    }

    // 2. WhoAmI
    if (method === "GET" && pathname === "/api/whoami") {
      const res: WhoAmIView = {
        apiBase: url.origin,
        companyId,
        companyPrefix,
        companyName,
        principalType: actor.principalType,
        userId: actor.userId,
        agentId: actor.agentId,
        agentName: actor.agentName,
        actorProfile: actor.actorProfile,
        agentIdentityPolicy,
        scopes: actor.scopes,
      };
      return jsonResponse(res);
    }

    // 3. Channels list & create
    const channelsMatch = /^\/api\/companies\/([^/]+)\/channels$/.exec(pathname);
    if (channelsMatch) {
      if (channelsMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      if (method === "GET") {
        const scopeErr = checkScopes(actor, "read");
        if (scopeErr) return scopeErr;
        const prefixParam = url.searchParams.get("prefix");
        const prefixNorm = prefixParam
          ? normalizeChannelPath(prefixParam, { allowSubtreePrefix: true })
          : null;
        const items: ChannelView[] = [];
        for (const ch of channels.values()) {
          if (prefixNorm) {
            if (
              ch.path !== prefixNorm.path &&
              !ch.path.startsWith(`${prefixNorm.path}/`)
            ) {
              continue;
            }
          }
          refreshChannelCounts(ch);
          const { members: _m, ...view } = ch;
          items.push(view);
        }
        items.sort((a, b) => a.path.localeCompare(b.path));
        return jsonResponse({ items });
      }
      if (method === "POST") {
        const parsed = createChannelInputSchema.safeParse(bodyJson);
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const scopeErr = checkScopes(actor, "post", parsed.data.path);
        if (scopeErr) return scopeErr;
        const ch = ensureChannel(parsed.data.path, actor, parsed.data);
        refreshChannelCounts(ch);
        const { members: _m, ...view } = ch;
        return jsonResponse(view, 201);
      }
    }

    // 4. Channel threads list
    const threadsMatch = /^\/api\/companies\/([^/]+)\/channels\/threads$/.exec(pathname);
    if (threadsMatch && method === "GET") {
      if (threadsMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const rawChannel = url.searchParams.get("channel") ?? "general";
      const norm = normalizeChannelPath(rawChannel, { allowSubtreePrefix: true });
      const scopeErr = checkScopes(actor, "read", norm.path);
      if (scopeErr) return scopeErr;

      const labelFilters = url.searchParams.getAll("label");
      const statusFilters = url.searchParams.getAll("status");
      const afterCursor = url.searchParams.get("after");
      const afterSeq = afterCursor ? parseEventCursor(afterCursor) : null;
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);

      const matchedIssues: ChannelPage["items"] = [];
      for (const issue of issues.values()) {
        if (!issue.channel) continue;
        if (norm.isSubtreePrefix) {
          if (
            issue.channel !== norm.path &&
            !issue.channel.startsWith(`${norm.path}/`)
          ) {
            continue;
          }
        } else if (issue.channel !== norm.path) {
          continue;
        }
        if (statusFilters.length > 0 && !statusFilters.includes(issue.status)) {
          continue;
        }
        if (
          labelFilters.length > 0 &&
          !labelFilters.every((expr) =>
            matchesLabelFilter(issue.kvLabels, issue.tagLabels, expr),
          )
        ) {
          continue;
        }
        if (afterSeq !== null) {
          const issueSeq = parseEventCursor(issue.cursor) ?? 0;
          if (issueSeq <= afterSeq) continue;
        }
        const comments = commentsByIssue.get(issue.id) ?? [];
        matchedIssues.push({
          ...publicIssueView(issue),
          replyCount: comments.length,
          latestReply: comments.length > 0 ? comments[comments.length - 1]! : null,
        });
      }

      const sliced = matchedIssues.slice(0, Math.max(1, limit));
      const page: ChannelPage = {
        kind: "channel",
        channel: norm.isSubtreePrefix ? `${norm.path}/` : norm.path,
        items: sliced,
        cursor: formatEventCursor(eventSeq),
      };
      return jsonResponse(page);
    }

    // 5. Channel posts (and tasks.create in channel)
    const postsMatch = /^\/api\/companies\/([^/]+)\/channels\/posts$/.exec(pathname);
    if (postsMatch && method === "POST") {
      if (postsMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const rawBody = (bodyJson ?? {}) as Record<string, unknown>;
      const requestedStatus: IssueStatus =
        rawBody.status === "todo" ? "todo" : "backlog";
      const resultSchemaRef =
        typeof rawBody.resultSchema === "string" ? rawBody.resultSchema : undefined;
      if (resultSchemaRef && !SCHEMA_REF_REGEX.test(resultSchemaRef.trim())) {
        return errorResponse(400, "invalid_schema_ref", `Invalid resultSchema "${resultSchemaRef}"`);
      }

      const {
        status: _s,
        resultSchema: _rs,
        for: _for,
        assigneeAgentId: rawAssigneeAgentId,
        ...restForPostSchema
      } = rawBody;
      const parsed = channelPostInputSchema.safeParse(restForPostSchema);
      if (!parsed.success) {
        return errorResponse(400, "validation_error", parsed.error.message);
      }

      const scopeErr = checkScopes(
        actor,
        requestedStatus === "todo" ? "create_task" : "post",
        parsed.data.channel,
      );
      if (scopeErr) return scopeErr;

      if (parsed.data.idempotencyKey && postIdempotency.has(parsed.data.idempotencyKey)) {
        const existingId = postIdempotency.get(parsed.data.idempotencyKey)!;
        const existingIssue = issues.get(existingId)!;
        return jsonResponse(publicIssueView(existingIssue), 200);
      }

      const combinedBlocks: SchemaBlock[] = [...(parsed.data.blocks ?? [])];
      if (parsed.data.schema) {
        const sRef = parseSchemaRef(parsed.data.schema.ref);
        combinedBlocks.push({
          schema: sRef.name,
          version: sRef.version,
          data: parsed.data.schema.data,
        });
      }
      const blockErr = validateBlocks(combinedBlocks);
      if (blockErr) return blockErr;

      const ch = ensureChannel(parsed.data.channel, actor);
      const rawText = parsed.data.text ?? parsed.data.description ?? "";
      let title: string;
      let description: string | null;
      if (parsed.data.title && parsed.data.title.trim()) {
        title = parsed.data.title.trim();
        description = rawText.trim() ? rawText : null;
      } else {
        const fallback = combinedBlocks[0]
          ? `[${combinedBlocks[0].schema}@${combinedBlocks[0].version}]`
          : "Untitled post";
        const split = splitMessageIntoTitleAndDescription(rawText, fallback);
        title = split.title;
        description = split.description;
      }

      let resolvedProjectId: string | null = ch.defaultProjectId;
      if (parsed.data.projectId !== undefined) {
        if (parsed.data.projectId === null) {
          resolvedProjectId = null;
        } else {
          const proj = findProject(parsed.data.projectId);
          resolvedProjectId = proj ? proj.id : parsed.data.projectId;
        }
      }

      issueNumSeq += 1;
      const id = makeUuid(uuidSeq++);
      const identifier = `${companyPrefix}-${issueNumSeq}`;
      const ts = nowIso();
      const scope: IssueScope = parsed.data.board ? "board" : "channel";
      const assigneeAgentId =
        typeof rawAssigneeAgentId === "string" ? rawAssigneeAgentId : null;

      const unifiedPostKvLabels = mergeLegacyLabelsIntoKvLabels(
        parsed.data.labels ?? {},
        (parsed.data.tagLabels ?? []).map((name) => ({ name })),
      );
      const stored: StoredIssue = {
        id,
        companyId,
        identifier,
        title,
        description,
        status: requestedStatus,
        scope,
        priority: parsed.data.priority ?? "medium",
        channelId: ch.id,
        channel: ch.path,
        projectId: resolvedProjectId,
        assigneeAgentId,
        assigneeUserId: null,
        actorProfile: actor.actorProfile,
        kvLabels: unifiedPostKvLabels,
        tagLabels: extractTagLabelsFromKvLabels(unifiedPostKvLabels),
        blocks: combinedBlocks,
        resultSchemaRef: resultSchemaRef ?? null,
        blockedByIssueIds: [],
        isPassivePost: requestedStatus === "backlog" && assigneeAgentId === null,
        claimEpoch: 0,
        claimHolderProfile: null,
        claimHolderAgentId: null,
        claimHolderUserId: null,
        claimLeaseExpiresAt: null,
        claimAttemptCount: 0,
        cursor: "evt_0",
        createdAt: ts,
        updatedAt: ts,
        claimToken: null,
        sourceTrust: parsed.data.sourceTrust ?? "trusted",
      };

      issues.set(id, stored);
      issueByIdentifier.set(identifier, id);
      if (parsed.data.idempotencyKey) {
        postIdempotency.set(parsed.data.idempotencyKey, id);
      }

      const primaryEvent = emitEvent(
        requestedStatus === "todo" ? "task.created" : "thread.posted",
        actor,
        {
          channel: ch.path,
          issueId: id,
          identifier,
          payload: {
            blocks: combinedBlocks,
            labels: stored.kvLabels,
          },
        },
      );
      stored.cursor = primaryEvent.cursor;
      if (requestedStatus === "todo" && isTaskReadyInPool(stored)) {
        const readyEvt = emitEvent("task.ready", actor, {
          channel: ch.path,
          issueId: id,
          identifier,
          payload: {},
        });
        stored.cursor = readyEvt.cursor;
      }

      return jsonResponse(publicIssueView(stored), 201);
    }

    // 6. Batch task DAG plan
    const batchMatch = /^\/api\/companies\/([^/]+)\/issues\/batch$/.exec(pathname);
    if (batchMatch && method === "POST") {
      if (batchMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }

      const sortedResult = validateAndSortBatchPlan(bodyJson);
      if (!sortedResult.ok) {
        return errorResponse(400, sortedResult.code, sortedResult.message, {
          duplicateKeys: sortedResult.duplicateKeys,
          unknownDependencies: sortedResult.unknownDependencies,
          cycleKeys: sortedResult.cycleKeys,
        });
      }

      const scopeErr = checkScopes(
        actor,
        "create_task",
        sortedResult.channel ?? null,
      );
      if (scopeErr) return scopeErr;

      if (sortedResult.idempotencyKey) {
        const payloadHash = JSON.stringify(bodyJson);
        const existing = batchIdempotency.get(sortedResult.idempotencyKey);
        if (existing) {
          if (existing.payloadHash !== payloadHash) {
            return errorResponse(
              409,
              "duplicate_idempotency_key",
              `Idempotency key "${sortedResult.idempotencyKey}" already used with a different payload`,
            );
          }
          return jsonResponse({ ...existing.result, idempotentReplay: true }, 200);
        }
      }

      // Resolve projectIds upfront before mutating
      const resolvedTaskProjectIds = new Map<number, string | null>();
      const ch = sortedResult.channel
        ? ensureChannel(sortedResult.channel, actor)
        : null;

      for (const task of sortedResult.tasks) {
        if (task.projectId === null) {
          resolvedTaskProjectIds.set(task.index, null);
        } else if (task.projectId !== undefined) {
          const proj = findProject(task.projectId);
          if (!proj && projects.size > 0 && !UUID_RE.test(task.projectId)) {
            return errorResponse(
              404,
              "project_not_found",
              `Project "${task.projectId}" not found`,
            );
          }
          resolvedTaskProjectIds.set(task.index, proj ? proj.id : task.projectId);
        } else {
          resolvedTaskProjectIds.set(task.index, ch?.defaultProjectId ?? null);
        }
      }

      const createdByKey = new Map<string, StoredIssue>();
      const createdItems: BatchCreatedTaskItem[] = [];

      for (const task of sortedResult.tasks) {
        const blockErr = validateBlocks(task.blocks);
        if (blockErr) return blockErr;

        const blockedByIssueIds: string[] = [];
        for (const depKey of task.localNeeds) {
          const depIssue = createdByKey.get(depKey);
          if (depIssue) blockedByIssueIds.push(depIssue.id);
        }
        for (const extRef of task.externalNeeds) {
          const extIssue = findIssue(extRef);
          if (!extIssue) {
            return errorResponse(
              404,
              "issue_not_found",
              `External dependency "${extRef}" not found`,
            );
          }
          blockedByIssueIds.push(extIssue.id);
        }

        issueNumSeq += 1;
        const id = makeUuid(uuidSeq++);
        const identifier = `${companyPrefix}-${issueNumSeq}`;
        const ts = nowIso();
        const scope: IssueScope = task.board ? "board" : ch ? "channel" : "board";

        const unifiedTaskKvLabels = mergeLegacyLabelsIntoKvLabels(
          task.labels,
          task.tagLabels.map((name) => ({ name })),
        );
        const stored: StoredIssue = {
          id,
          companyId,
          identifier,
          title: task.title,
          description: task.description,
          status: "todo",
          scope,
          priority: task.priority,
          channelId: ch?.id ?? null,
          channel: ch?.path ?? null,
          projectId: resolvedTaskProjectIds.get(task.index) ?? null,
          assigneeAgentId: task.assigneeAgentId ?? null,
          assigneeUserId: null,
          actorProfile: actor.actorProfile,
          kvLabels: unifiedTaskKvLabels,
          tagLabels: extractTagLabelsFromKvLabels(unifiedTaskKvLabels),
          blocks: [...task.blocks],
          resultSchemaRef: task.resultSchema ?? null,
          blockedByIssueIds,
          isPassivePost: false,
          claimEpoch: 0,
          claimHolderProfile: null,
          claimHolderAgentId: null,
          claimHolderUserId: null,
          claimLeaseExpiresAt: null,
          claimAttemptCount: 0,
          cursor: "evt_0",
          createdAt: ts,
          updatedAt: ts,
          claimToken: null,
          sourceTrust: "trusted",
        };

        issues.set(id, stored);
        issueByIdentifier.set(identifier, id);
        if (task.key) createdByKey.set(task.key, stored);

        const evt = emitEvent("task.created", actor, {
          channel: stored.channel,
          issueId: id,
          identifier,
          payload: { key: task.key, blockedByIssueIds },
        });
        stored.cursor = evt.cursor;
        if (isTaskReadyInPool(stored)) {
          const readyEvt = emitEvent("task.ready", actor, {
            channel: stored.channel,
            issueId: id,
            identifier,
            payload: {},
          });
          stored.cursor = readyEvt.cursor;
        }

        createdItems.push({
          key: task.key,
          id,
          identifier,
          cursor: stored.cursor,
          issue: publicIssueView(stored),
        });
      }

      const result: BatchCreateIssuesResult = {
        tasks: createdItems,
        cursor: formatEventCursor(eventSeq),
        idempotentReplay: false,
      };
      if (sortedResult.idempotencyKey) {
        batchIdempotency.set(sortedResult.idempotencyKey, {
          payloadHash: JSON.stringify(bodyJson),
          result,
        });
      }
      return jsonResponse(result, 201);
    }

    // 7. Issues list
    const issuesListMatch = /^\/api\/companies\/([^/]+)\/issues$/.exec(pathname);
    if (issuesListMatch && method === "GET") {
      if (issuesListMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const scopeErr = checkScopes(actor, "read");
      if (scopeErr) return scopeErr;

      const channelParam = url.searchParams.get("channel");
      const channelNorm = channelParam
        ? normalizeChannelPath(channelParam, { allowSubtreePrefix: true })
        : null;
      const statusFilters = url.searchParams.getAll("status");
      const labelFilters = url.searchParams.getAll("label");
      const projectFilter = url.searchParams.get("project");
      const readyFilter = url.searchParams.get("ready") === "true";

      const items: HeadlessIssueView[] = [];
      for (const issue of issues.values()) {
        if (channelNorm) {
          if (!issue.channel) continue;
          if (channelNorm.isSubtreePrefix) {
            if (
              issue.channel !== channelNorm.path &&
              !issue.channel.startsWith(`${channelNorm.path}/`)
            ) {
              continue;
            }
          } else if (issue.channel !== channelNorm.path) {
            continue;
          }
        }
        if (statusFilters.length > 0 && !statusFilters.includes(issue.status)) {
          continue;
        }
        if (
          labelFilters.length > 0 &&
          !labelFilters.every((expr) =>
            matchesLabelFilter(issue.kvLabels, issue.tagLabels, expr),
          )
        ) {
          continue;
        }
        if (projectFilter) {
          const proj = findProject(projectFilter);
          const expectedId = proj ? proj.id : projectFilter;
          if (issue.projectId !== expectedId) continue;
        }
        if (readyFilter && !isTaskReadyInPool(issue)) {
          continue;
        }
        items.push(publicIssueView(issue));
      }
      return jsonResponse({ items, cursor: formatEventCursor(eventSeq) });
    }

    // 8. Issue detail / patch
    const singleIssueMatch = /^\/api\/issues\/([^/]+)$/.exec(pathname);
    if (singleIssueMatch) {
      const issue = findIssue(decodeURIComponent(singleIssueMatch[1]!));
      if (!issue) {
        return errorResponse(404, "issue_not_found", "Issue not found");
      }
      if (method === "GET") {
        const scopeErr = checkScopes(actor, "read", issue.channel);
        if (scopeErr) return scopeErr;
        const detail: ThreadDetailView = {
          kind: "thread",
          issue: publicIssueView(issue),
          comments: [...(commentsByIssue.get(issue.id) ?? [])],
          interactions: [...(interactionsByIssue.get(issue.id) ?? [])],
          cursor: formatEventCursor(eventSeq),
        };
        return jsonResponse(detail);
      }
      if (method === "PATCH") {
        const scopeErr = checkScopes(actor, "create_task", issue.channel);
        if (scopeErr) return scopeErr;
        const patch = (bodyJson ?? {}) as Record<string, unknown>;
        const prevStatus = issue.status;
        if (typeof patch.status === "string") {
          issue.status = patch.status as IssueStatus;
          if (issue.status !== "in_progress" && issue.claimToken !== null) {
            issue.claimToken = null;
            issue.claimHolderAgentId = null;
            issue.claimHolderUserId = null;
            issue.claimHolderProfile = null;
            issue.claimLeaseExpiresAt = null;
          }
        }
        if (typeof patch.priority === "string") {
          issue.priority = patch.priority as IssuePriority;
        }
        if (typeof patch.scope === "string") {
          issue.scope = patch.scope as IssueScope;
        }
        if (patch.projectId !== undefined) {
          if (patch.projectId === null) {
            issue.projectId = null;
          } else if (typeof patch.projectId === "string") {
            const proj = findProject(patch.projectId);
            issue.projectId = proj ? proj.id : patch.projectId;
          }
        }
        if (patch.labels && typeof patch.labels === "object") {
          Object.assign(issue.kvLabels, patch.labels);
        }
        if (typeof patch.resultSchema === "string") {
          issue.resultSchemaRef = patch.resultSchema;
        }
        if (patch.assigneeAgentId !== undefined) {
          issue.assigneeAgentId =
            typeof patch.assigneeAgentId === "string" ? patch.assigneeAgentId : null;
        }
        issue.isPassivePost =
          issue.status === "backlog" &&
          issue.assigneeAgentId === null &&
          issue.assigneeUserId === null;
        issue.updatedAt = nowIso();
        if (prevStatus === "backlog" && issue.status === "todo" && isTaskReadyInPool(issue)) {
          const evt = emitEvent("task.ready", actor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { promotedFromBacklog: true },
          });
          issue.cursor = evt.cursor;
        }
        return jsonResponse(publicIssueView(issue));
      }
    }

    // 9. Comments (reply)
    const commentsMatch = /^\/api\/issues\/([^/]+)\/comments$/.exec(pathname);
    if (commentsMatch) {
      const issue = findIssue(decodeURIComponent(commentsMatch[1]!));
      if (!issue) {
        return errorResponse(404, "issue_not_found", "Issue not found");
      }
      if (method === "GET") {
        return jsonResponse({ items: commentsByIssue.get(issue.id) ?? [] });
      }
      if (method === "POST") {
        const scopeErr = checkScopes(actor, "post", issue.channel);
        if (scopeErr) return scopeErr;
        const body = (bodyJson ?? {}) as Record<string, unknown>;
        const idempKey =
          typeof body.idempotencyKey === "string"
            ? body.idempotencyKey
            : typeof body.clientRequestId === "string"
              ? body.clientRequestId
              : undefined;
        if (idempKey && commentIdempotency.has(idempKey)) {
          return jsonResponse(commentIdempotency.get(idempKey)!, 200);
        }

        const existingComments = commentsByIssue.get(issue.id) ?? [];
        const afterId =
          typeof body.afterCommentId === "string"
            ? body.afterCommentId
            : typeof body.after === "string"
              ? body.after
              : undefined;
        if (afterId) {
          const latest =
            existingComments.length > 0
              ? existingComments[existingComments.length - 1]!.id
              : null;
          if (latest !== afterId) {
            return errorResponse(
              409,
              "newer_message",
              "Newer comments have been posted since the provided cursor",
              { latestCommentId: latest },
            );
          }
        }

        const blocks = Array.isArray(body.blocks)
          ? (body.blocks as SchemaBlock[])
          : undefined;
        const blockErr = validateBlocks(blocks);
        if (blockErr) return blockErr;

        const kvLabels =
          body.kvLabels && typeof body.kvLabels === "object"
            ? (body.kvLabels as Record<string, string>)
            : {};

        const comment: CommentView = {
          id: makeUuid(uuidSeq++),
          issueId: issue.id,
          identifier: issue.identifier,
          body: typeof body.body === "string" ? body.body : "",
          authorType: actor.agentId ? "agent" : "user",
          authorUserId: actor.userId,
          authorAgentId: actor.agentId,
          actorProfile: actor.actorProfile,
          kvLabels,
          blocks: blocks ?? [],
          internal: Boolean(body.internal),
          cursor: "evt_0",
          createdAt: nowIso(),
        };
        existingComments.push(comment);
        commentsByIssue.set(issue.id, existingComments);

        const evt = emitEvent("comment.posted", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { commentId: comment.id, blocks: comment.blocks },
        });
        comment.cursor = evt.cursor;
        issue.cursor = evt.cursor;
        issue.updatedAt = nowIso();
        if (idempKey) {
          commentIdempotency.set(idempKey, comment);
        }
        return jsonResponse(comment, 201);
      }
    }

    // 10. CAS kv-labels
    const kvLabelsMatch = /^\/api\/issues\/([^/]+)\/kv-labels$/.exec(pathname);
    if (kvLabelsMatch && method === "PATCH") {
      const issue = findIssue(decodeURIComponent(kvLabelsMatch[1]!));
      if (!issue) {
        return errorResponse(404, "issue_not_found", "Issue not found");
      }
      const scopeErr = checkScopes(actor, "label", issue.channel);
      if (scopeErr) return scopeErr;

      // Check reserved label prefix explicitly to return 400 reserved_label
      const rawMut = (bodyJson ?? {}) as Record<string, unknown>;
      for (const field of ["set", "unset"] as const) {
        const val = rawMut[field];
        const keys =
          field === "set" && val && typeof val === "object"
            ? Object.keys(val)
            : field === "unset" && Array.isArray(val)
              ? val.filter((k): k is string => typeof k === "string")
              : [];
        if (keys.some((k) => k.startsWith("paperclip."))) {
          return errorResponse(
            400,
            "reserved_label",
            "Label keys starting with 'paperclip.' are reserved for server metadata",
          );
        }
      }

      const parsed = KvLabelMutationSchema.safeParse(bodyJson);
      if (!parsed.success) {
        return errorResponse(400, "validation_error", parsed.error.message);
      }

      const applied = applyKvLabelMutation(issue.kvLabels, parsed.data);
      if (!applied.ok) {
        return errorResponse(
          409,
          "label_conflict",
          `Compare-and-swap failed on keys: ${applied.conflictingKeys.join(", ")}`,
          { conflictingKeys: applied.conflictingKeys },
        );
      }

      issue.kvLabels = applied.labels;
      issue.tagLabels = extractTagLabelsFromKvLabels(applied.labels);
      issue.updatedAt = nowIso();
      const evt = emitEvent("labels.changed", actor, {
        channel: issue.channel,
        issueId: issue.id,
        identifier: issue.identifier,
        payload: { kvLabels: issue.kvLabels },
      });
      issue.cursor = evt.cursor;
      return jsonResponse({
        id: issue.id,
        kvLabels: { ...issue.kvLabels },
        cursor: evt.cursor,
      });
    }

    // 11. Claim task (specific or ready pool pop)
    const claimMatch = /^\/api\/companies\/([^/]+)\/tasks\/claim$/.exec(pathname);
    if (claimMatch && method === "POST") {
      if (claimMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      expireLeases();
      const parsed = TaskClaimRequestSchema.safeParse(bodyJson ?? {});
      if (!parsed.success) {
        return errorResponse(400, "validation_error", parsed.error.message);
      }

      const reqData = parsed.data;
      const scopeErr = checkScopes(actor, "claim", reqData.channel ?? null);
      if (scopeErr) return scopeErr;

      const tryClaim = (): { claim?: TaskClaimView; error?: Response } => {
        expireLeases();
        let target: StoredIssue | null = null;

        if (reqData.issueId) {
          const found = findIssue(reqData.issueId);
          if (!found) {
            return {
              error: errorResponse(
                404,
                "issue_not_found",
                `Task "${reqData.issueId}" not found`,
              ),
            };
          }
          if (found.status === "done" || found.status === "cancelled") {
            return {
              error: errorResponse(409, "task_finished", "Task is already finished"),
            };
          }
          if (found.status === "blocked") {
            return {
              error: errorResponse(409, "task_blocked", "Task is blocked"),
            };
          }
          if (found.assigneeAgentId || found.assigneeUserId) {
            if (found.assigneeAgentId !== actor.agentId) {
              return {
                error: errorResponse(
                  409,
                  "task_assigned",
                  "Task is assigned to another actor",
                ),
              };
            }
          }
          if (found.claimToken !== null || found.status === "in_progress") {
            return {
              error: errorResponse(409, "task_claimed", "Task is already claimed"),
            };
          }
          if (isTaskBlocked(found)) {
            return {
              error: errorResponse(
                409,
                "task_waiting",
                "Task has unresolved blockers",
              ),
            };
          }
          if (found.status !== "todo") {
            return {
              error: errorResponse(
                409,
                "task_not_ready",
                `Task status is "${found.status}", expected "todo"`,
              ),
            };
          }
          target = found;
        } else {
          const channelNorm = reqData.channel
            ? normalizeChannelPath(reqData.channel, { allowSubtreePrefix: true })
            : null;
          const projectMatchId = reqData.projectId
            ? findProject(reqData.projectId)?.id ?? reqData.projectId
            : null;
          const labelFilters = reqData.labels ?? [];

          const candidates: StoredIssue[] = [];
          for (const issue of issues.values()) {
            if (!isTaskReadyInPool(issue)) continue;
            if (!reqData.includeUntrusted && issue.sourceTrust !== "trusted") {
              continue;
            }
            if (channelNorm) {
              if (!issue.channel) continue;
              if (channelNorm.isSubtreePrefix) {
                if (
                  issue.channel !== channelNorm.path &&
                  !issue.channel.startsWith(`${channelNorm.path}/`)
                ) {
                  continue;
                }
              } else if (issue.channel !== channelNorm.path) {
                continue;
              }
            }
            if (projectMatchId && issue.projectId !== projectMatchId) continue;
            if (
              labelFilters.length > 0 &&
              !labelFilters.every((expr) =>
                matchesLabelFilter(issue.kvLabels, issue.tagLabels, expr),
              )
            ) {
              continue;
            }
            candidates.push(issue);
          }

          const chObj =
            channelNorm && !channelNorm.isSubtreePrefix
              ? channels.get(channelNorm.path)
              : undefined;
          const ordering = chObj?.queueConfig.ordering ?? "priority_fifo";
          candidates.sort((a, b) => {
            if (ordering === "priority_fifo") {
              const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
              if (pDiff !== 0) return pDiff;
            }
            const tDiff = a.createdAt.localeCompare(b.createdAt);
            if (tDiff !== 0) return tDiff;
            return a.id.localeCompare(b.id);
          });

          target = candidates[0] ?? null;
        }

        if (!target) {
          return {};
        }

        const ch = target.channel ? channels.get(target.channel) : undefined;
        const defaultLeaseSec = ch?.queueConfig.defaultLeaseSec ?? 300;
        const requestedLeaseSec =
          reqData.leaseSec ??
          (reqData.lease !== undefined
            ? Math.max(1, Math.round(parseDurationMs(reqData.lease) / 1000))
            : defaultLeaseSec);
        const maxLeaseSec = ch?.queueConfig.maxLeaseSec ?? 3600;
        const leaseSec = Math.min(requestedLeaseSec, maxLeaseSec);

        const claimToken = `clm_${makeUuid(uuidSeq++)}`;
        target.status = "in_progress";
        target.claimEpoch += 1;
        target.claimToken = claimToken;
        target.claimHolderAgentId = actor.agentId;
        target.claimHolderUserId = actor.userId;
        target.claimHolderProfile = actor.actorProfile;
        target.claimLeaseExpiresAt = new Date(
          currentNowMs + leaseSec * 1000,
        ).toISOString();
        target.claimAttemptCount += 1;
        target.updatedAt = nowIso();

        const evt = emitEvent("task.claimed", actor, {
          channel: target.channel,
          issueId: target.id,
          identifier: target.identifier,
          payload: {
            claimEpoch: target.claimEpoch,
            leaseExpiresAt: target.claimLeaseExpiresAt,
          },
        });
        target.cursor = evt.cursor;

        return {
          claim: {
            issue: publicIssueView(target),
            claimToken,
            claimEpoch: target.claimEpoch,
            leaseExpiresAt: target.claimLeaseExpiresAt,
            cursor: evt.cursor,
          },
        };
      };

      const first = tryClaim();
      if (first.error) return first.error;
      if (first.claim) return jsonResponse(first.claim, 200);

      const waitMs =
        reqData.waitSec !== undefined
          ? Math.max(0, reqData.waitSec * 1000)
          : reqData.wait !== undefined
            ? parseDurationMs(reqData.wait)
            : 0;
      if (waitMs <= 0) {
        return jsonResponse(null, 204);
      }

      return new Promise<Response>((resolve) => {
        let settled = false;
        const cleanup = () => {
          listeners.delete(onEvent);
          clearTimeout(timer);
          init?.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(jsonResponse(null, 204));
        };
        const onEvent = (evt: BoardEventView) => {
          if (settled) return;
          if (
            evt.type !== "task.ready" &&
            evt.type !== "task.created" &&
            evt.type !== "task.unblocked"
          ) {
            return;
          }
          const attempt = tryClaim();
          if (attempt.claim) {
            settled = true;
            cleanup();
            resolve(jsonResponse(attempt.claim, 200));
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(jsonResponse(null, 204));
        }, waitMs);

        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener("abort", onAbort, { once: true });
        listeners.add(onEvent);
      });
    }

    // 12. Renew / Release / Complete / Fail claim
    const claimActionMatch = /^\/api\/issues\/([^/]+)\/claim\/(renew|release|complete|fail)$/.exec(
      pathname,
    );
    if (claimActionMatch && method === "POST") {
      const issue = findIssue(decodeURIComponent(claimActionMatch[1]!));
      if (!issue) {
        return errorResponse(404, "issue_not_found", "Issue not found");
      }
      const action = claimActionMatch[2]!;
      const claimTokenHeader = headers.get("x-paperclip-claim-token");

      if (action === "renew") {
        const parsed = TaskRenewSchema.safeParse(bodyJson ?? {});
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const authErr = checkClaimMutationAuth(
          issue,
          actor,
          claimTokenHeader,
          parsed.data.claimToken,
          parsed.data.claimEpoch,
        );
        if (authErr) return authErr;

        const ch = issue.channel ? channels.get(issue.channel) : undefined;
        const maxLeaseSec = ch?.queueConfig.maxLeaseSec ?? 3600;
        const leaseSec = Math.min(
          parsed.data.leaseSec ??
            (parsed.data.lease !== undefined
              ? Math.max(1, Math.round(parseDurationMs(parsed.data.lease) / 1000))
              : ch?.queueConfig.defaultLeaseSec ?? 300),
          maxLeaseSec,
        );
        issue.claimLeaseExpiresAt = new Date(
          currentNowMs + leaseSec * 1000,
        ).toISOString();
        issue.updatedAt = nowIso();
        const evt = emitEvent("task.lease_renewed", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { leaseExpiresAt: issue.claimLeaseExpiresAt },
        });
        issue.cursor = evt.cursor;
        return jsonResponse({
          issue: publicIssueView(issue),
          claimToken: issue.claimToken!,
          claimEpoch: issue.claimEpoch,
          leaseExpiresAt: issue.claimLeaseExpiresAt,
          cursor: evt.cursor,
        } satisfies TaskClaimView);
      }

      if (action === "release") {
        const parsed = TaskReleaseSchema.safeParse(bodyJson ?? {});
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const authErr = checkClaimMutationAuth(
          issue,
          actor,
          claimTokenHeader,
          parsed.data.claimToken,
          parsed.data.claimEpoch,
        );
        if (authErr) return authErr;

        issue.status = "todo";
        issue.claimEpoch += 1;
        issue.claimToken = null;
        issue.claimHolderAgentId = null;
        issue.claimHolderUserId = null;
        issue.claimHolderProfile = null;
        issue.claimLeaseExpiresAt = null;
        issue.updatedAt = nowIso();
        emitEvent("task.lease_released", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { comment: parsed.data.comment ?? null },
        });
        const readyEvt = emitEvent("task.ready", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: {},
        });
        issue.cursor = readyEvt.cursor;
        return jsonResponse({ released: true, cursor: readyEvt.cursor });
      }

      if (action === "complete") {
        const parsed = TaskCompleteSchema.safeParse(bodyJson ?? {});
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const authErr = checkClaimMutationAuth(
          issue,
          actor,
          claimTokenHeader,
          parsed.data.claimToken,
          parsed.data.claimEpoch,
        );
        if (authErr) return authErr;

        if (
          issue.resultSchemaRef &&
          parsed.data.resultSchema &&
          parsed.data.resultSchema !== issue.resultSchemaRef
        ) {
          return errorResponse(
            409,
            "result_schema_mismatch",
            `Task requires saved result schema "${issue.resultSchemaRef}", not "${parsed.data.resultSchema}"`,
          );
        }

        const completionBlocks: SchemaBlock[] = [...(parsed.data.blocks ?? [])];
        if (parsed.data.data && issue.resultSchemaRef) {
          const refParsed = parseSchemaRef(issue.resultSchemaRef);
          completionBlocks.push({
            schema: refParsed.name,
            version: refParsed.version,
            data: parsed.data.data,
          });
        } else if (parsed.data.data && parsed.data.resultSchema) {
          const refParsed = parseSchemaRef(parsed.data.resultSchema);
          completionBlocks.push({
            schema: refParsed.name,
            version: refParsed.version,
            data: parsed.data.data,
          });
        }

        if (issue.resultSchemaRef) {
          const expected = parseSchemaRef(issue.resultSchemaRef);
          const matchingBlock = completionBlocks.find(
            (b) => b.schema === expected.name && b.version === expected.version,
          );
          if (!matchingBlock) {
            return errorResponse(
              422,
              "missing_or_invalid_result_schema",
              `Task requires completion data matching schema "${issue.resultSchemaRef}"`,
            );
          }
          const schemaEntry = schemasByRef.get(issue.resultSchemaRef);
          if (!schemaEntry) {
            return errorResponse(
              422,
              "missing_or_invalid_result_schema",
              `Schema "${issue.resultSchemaRef}" is not registered`,
            );
          }
          const check = validateAgainstJsonSchema(
            schemaEntry.jsonSchema,
            matchingBlock.data,
          );
          if (!check.valid) {
            return errorResponse(
              422,
              "missing_or_invalid_result_schema",
              `Result data failed schema ${issue.resultSchemaRef}: ${check.errors.join("; ")}`,
              { errors: check.errors },
            );
          }
        }

        const blockErr = validateBlocks(completionBlocks);
        if (blockErr) return blockErr;

        if (parsed.data.prUrl) {
          issue.kvLabels["paperclip.pr"] = parsed.data.prUrl;
        }
        if (completionBlocks.length > 0) {
          issue.blocks.push(...completionBlocks);
        }

        const note = parsed.data.message ?? parsed.data.comment;
        if (note || completionBlocks.length > 0) {
          const list = commentsByIssue.get(issue.id) ?? [];
          list.push({
            id: makeUuid(uuidSeq++),
            issueId: issue.id,
            identifier: issue.identifier,
            body: note ?? `Completed (${issue.resultSchemaRef ?? "done"})`,
            authorType: actor.agentId ? "agent" : "user",
            authorUserId: actor.userId,
            authorAgentId: actor.agentId,
            actorProfile: actor.actorProfile,
            kvLabels: {},
            blocks: completionBlocks,
            internal: false,
            cursor: formatEventCursor(eventSeq + 1),
            createdAt: nowIso(),
          });
          commentsByIssue.set(issue.id, list);
        }

        issue.status = "done";
        issue.claimEpoch += 1;
        issue.claimToken = null;
        issue.claimHolderAgentId = null;
        issue.claimHolderUserId = null;
        issue.claimHolderProfile = null;
        issue.claimLeaseExpiresAt = null;
        issue.updatedAt = nowIso();

        const evt = emitEvent("task.completed", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { blocks: completionBlocks, prUrl: parsed.data.prUrl ?? null },
        });
        issue.cursor = evt.cursor;
        unblockDependents(issue, actor);
        return jsonResponse(publicIssueView(issue));
      }

      if (action === "fail") {
        const parsed = TaskFailSchema.safeParse(bodyJson ?? {});
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const authErr = checkClaimMutationAuth(
          issue,
          actor,
          claimTokenHeader,
          parsed.data.claimToken,
          parsed.data.claimEpoch,
        );
        if (authErr) return authErr;

        const ch = issue.channel ? channels.get(issue.channel) : undefined;
        const maxAttempts = ch?.queueConfig.maxClaimAttempts ?? 3;
        const shouldRequeue =
          Boolean(parsed.data.requeue) && issue.claimAttemptCount < maxAttempts;

        issue.status = shouldRequeue ? "todo" : "blocked";
        issue.claimEpoch += 1;
        issue.claimToken = null;
        issue.claimHolderAgentId = null;
        issue.claimHolderUserId = null;
        issue.claimHolderProfile = null;
        issue.claimLeaseExpiresAt = null;
        issue.updatedAt = nowIso();

        const failEvt = emitEvent("task.failed", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { reason: parsed.data.reason, requeued: shouldRequeue },
        });
        if (shouldRequeue) {
          const readyEvt = emitEvent("task.ready", actor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { requeued: true },
          });
          issue.cursor = readyEvt.cursor;
        } else {
          const blockedEvt = emitEvent("task.blocked", actor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { reason: parsed.data.reason },
          });
          issue.cursor = blockedEvt.cursor;
        }
        void failEvt;
        return jsonResponse(publicIssueView(issue));
      }
    }

    // 13. Ask / Confirm / Approve / Reject
    const interactionMatch = /^\/api\/issues\/([^/]+)\/(ask|confirm|approve|reject)$/.exec(
      pathname,
    );
    if (interactionMatch && method === "POST") {
      const issue = findIssue(decodeURIComponent(interactionMatch[1]!));
      if (!issue) {
        return errorResponse(404, "issue_not_found", "Issue not found");
      }
      const action = interactionMatch[2]!;
      const list = interactionsByIssue.get(issue.id) ?? [];

      if (action === "ask") {
        const parsed = OneLineAskSchema.safeParse(bodyJson ?? {});
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        if (actor.agentId !== null && parsed.data.humanOnly === true) {
          return errorResponse(
            422,
            "interaction_agent_human_only_disallowed",
            "Agents cannot set humanOnly on ask_user_questions; omit humanOnly.",
          );
        }
        const hadPoolLease = issue.claimToken !== null && issue.assigneeAgentId === null;
        if (hadPoolLease) {
          issue.claimEpoch += 1;
          issue.claimToken = null;
          issue.claimHolderAgentId = null;
          issue.claimHolderUserId = null;
          issue.claimHolderProfile = null;
          issue.claimLeaseExpiresAt = null;
        }
        issue.status = "in_review";
        issue.updatedAt = nowIso();
        const interaction: InteractionView = {
          id: makeUuid(uuidSeq++),
          issueId: issue.id,
          identifier: issue.identifier,
          kind: "ask_user_questions",
          status: "pending",
          prompt: parsed.data.question,
          choices: parsed.data.choices,
          resolverPolicy: parsed.data.humanOnly ? "human_only" : "anyone",
          continuationPolicy:
            parsed.data.continuationPolicy ??
            (hadPoolLease || issue.assigneeAgentId === null
              ? "requeue_on_resolve"
              : "wake_assignee"),
          cursor: "evt_0",
          createdAt: nowIso(),
          resolvedAt: null,
        };
        list.push(interaction);
        interactionsByIssue.set(issue.id, list);
        const evt = emitEvent("interaction.created", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { interactionId: interaction.id, kind: interaction.kind },
        });
        interaction.cursor = evt.cursor;
        issue.cursor = evt.cursor;
        return jsonResponse(interaction, 201);
      }

      if (action === "confirm") {
        const parsed = OneLineConfirmSchema.safeParse(bodyJson ?? {});
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const hadPoolLease = issue.claimToken !== null && issue.assigneeAgentId === null;
        if (hadPoolLease) {
          issue.claimEpoch += 1;
          issue.claimToken = null;
          issue.claimHolderAgentId = null;
          issue.claimHolderUserId = null;
          issue.claimHolderProfile = null;
          issue.claimLeaseExpiresAt = null;
        }
        issue.status = "in_review";
        issue.updatedAt = nowIso();
        const interaction: InteractionView = {
          id: makeUuid(uuidSeq++),
          issueId: issue.id,
          identifier: issue.identifier,
          kind: "request_confirmation",
          status: "pending",
          prompt: parsed.data.prompt,
          resolverPolicy: parsed.data.humanOnly ? "human_only" : "anyone",
          continuationPolicy:
            parsed.data.continuationPolicy ??
            (hadPoolLease || issue.assigneeAgentId === null
              ? "requeue_on_resolve"
              : parsed.data.wakeOnAccept
                ? "wake_assignee_on_accept"
                : "wake_assignee"),
          cursor: "evt_0",
          createdAt: nowIso(),
          resolvedAt: null,
        };
        list.push(interaction);
        interactionsByIssue.set(issue.id, list);
        const evt = emitEvent("interaction.created", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { interactionId: interaction.id, kind: interaction.kind },
        });
        interaction.cursor = evt.cursor;
        issue.cursor = evt.cursor;
        return jsonResponse(interaction, 201);
      }

      if (action === "approve" || action === "reject") {
        const body = (bodyJson ?? {}) as {
          note?: string;
          reason?: string;
          interactionId?: string;
        };
        const pending = [...list]
          .reverse()
          .find(
            (item) =>
              item.status === "pending" &&
              (!body.interactionId || item.id === body.interactionId),
          );
        if (!pending) {
          return errorResponse(
            404,
            "interaction_not_found",
            "No pending interaction found on this issue",
          );
        }
        if (pending.resolverPolicy === "human_only" && actor.agentId !== null) {
          return errorResponse(
            403,
            "human_only_interaction",
            "Only a human user may resolve this interaction",
          );
        }
        pending.status = action === "approve" ? "accepted" : "rejected";
        pending.note = body.note ?? body.reason ?? null;
        pending.resolvedAt = nowIso();

        const resEvt = emitEvent("interaction.resolved", actor, {
          channel: issue.channel,
          issueId: issue.id,
          identifier: issue.identifier,
          payload: { interactionId: pending.id, status: pending.status },
        });
        pending.cursor = resEvt.cursor;
        issue.cursor = resEvt.cursor;

        if (pending.continuationPolicy === "requeue_on_resolve" && action === "approve") {
          issue.status = "todo";
          const readyEvt = emitEvent("task.ready", actor, {
            channel: issue.channel,
            issueId: issue.id,
            identifier: issue.identifier,
            payload: { resolvedInteractionId: pending.id },
          });
          issue.cursor = readyEvt.cursor;
        } else if (action === "reject") {
          issue.status = "blocked";
        }
        issue.updatedAt = nowIso();
        return jsonResponse(pending);
      }
    }

    // 14. Schemas list / get / create
    const schemasMatch = /^\/api\/companies\/([^/]+)\/schemas(?:\/([^/]+))?$/.exec(
      pathname,
    );
    if (schemasMatch) {
      if (schemasMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const refParam = schemasMatch[2]
        ? decodeURIComponent(schemasMatch[2])
        : undefined;
      if (method === "GET" && refParam) {
        const schema = schemasByRef.get(refParam);
        if (!schema) {
          return errorResponse(404, "schema_not_found", `Schema "${refParam}" not found`);
        }
        return jsonResponse(schema);
      }
      if (method === "GET") {
        return jsonResponse({ items: [...schemasByRef.values()] });
      }
      if (method === "POST") {
        const parsed = createCompanySchemaInputSchema.safeParse(bodyJson);
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const { name, version, ref } = parsed.data.ref
          ? parseSchemaRef(parsed.data.ref)
          : parseSchemaRef(`${parsed.data.name!}@${parsed.data.version!}`);

        const existing = schemasByRef.get(ref);
        if (existing) {
          if (
            canonicalizeJsonSchema(existing.jsonSchema) ===
            canonicalizeJsonSchema(parsed.data.jsonSchema)
          ) {
            return jsonResponse({ schema: existing, created: false }, 200);
          }
          return errorResponse(
            409,
            "schema_immutable",
            `Schema "${ref}" already exists with a different definition; register ${name}@${version + 1} instead`,
          );
        }

        const created: CompanySchemaView = {
          id: makeUuid(uuidSeq++),
          companyId,
          name,
          version,
          ref,
          description: parsed.data.description ?? null,
          jsonSchema: parsed.data.jsonSchema,
          builtIn: false,
          createdAt: nowIso(),
        };
        schemasByRef.set(ref, created);
        return jsonResponse({ schema: created, created: true }, 201);
      }
    }

    // 15. Schedules
    const schedulesMatch = /^\/api\/companies\/([^/]+)\/schedules(?:\/([^/]+))?$/.exec(
      pathname,
    );
    if (schedulesMatch) {
      if (schedulesMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const schedId = schedulesMatch[2]
        ? decodeURIComponent(schedulesMatch[2])
        : undefined;

      if (method === "GET") {
        const target = url.searchParams.get("target");
        const items = [...schedules.values()].filter(
          (s) => !target || s.target === target,
        );
        return jsonResponse({ items });
      }
      if (method === "POST") {
        const parsed = SchedulePostSchema.safeParse(bodyJson);
        if (!parsed.success) {
          return errorResponse(400, "validation_error", parsed.error.message);
        }
        const delayMs =
          parsed.data.in !== undefined
            ? parseDurationMs(parsed.data.in)
            : parsed.data.every !== undefined
              ? parseDurationMs(parsed.data.every)
              : 0;
        const nextRunAt = parsed.data.at
          ? new Date(parsed.data.at).toISOString()
          : new Date(currentNowMs + delayMs).toISOString();
        const intervalMs =
          parsed.data.every !== undefined
            ? parseDurationMs(parsed.data.every)
            : null;
        const created: ScheduleView = {
          id: makeUuid(uuidSeq++),
          companyId,
          target: parsed.data.target,
          message: parsed.data.message,
          nextRunAt,
          intervalMs,
          untilAt: parsed.data.until ?? null,
          post: Boolean(parsed.data.post),
          status: "scheduled",
          createdAt: nowIso(),
        };
        schedules.set(created.id, created);
        return jsonResponse(created, 201);
      }
      if (method === "DELETE" && schedId) {
        const existing = schedules.get(schedId);
        if (!existing) {
          return errorResponse(404, "schedule_not_found", "Schedule not found");
        }
        existing.status = "cancelled";
        return jsonResponse({ cancelled: true });
      }
    }

    // 16. Event Wait (long-poll with cursor replay)
    const waitMatch = /^\/api\/companies\/([^/]+)\/events\/wait$/.exec(pathname);
    if (waitMatch && method === "GET") {
      if (waitMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const afterRaw = url.searchParams.get("after");
      const afterSeq = afterRaw ? parseEventCursor(afterRaw) ?? 0 : eventSeq;
      const timeoutMs = Number.parseInt(
        url.searchParams.get("timeoutMs") ?? "30000",
        10,
      );

      for (const evt of events) {
        if (evt.seq > afterSeq && matchesEventFilters(evt, url.searchParams)) {
          return jsonResponse(evt, 200);
        }
      }

      if (timeoutMs <= 0) {
        return jsonResponse(null, 204);
      }

      return new Promise<Response>((resolve) => {
        let settled = false;
        const cleanup = () => {
          listeners.delete(onEvent);
          clearTimeout(timer);
          init?.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(jsonResponse(null, 204));
        };
        const onEvent = (evt: BoardEventView) => {
          if (settled) return;
          if (evt.seq > afterSeq && matchesEventFilters(evt, url.searchParams)) {
            settled = true;
            cleanup();
            resolve(jsonResponse(evt, 200));
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(jsonResponse(null, 204));
        }, timeoutMs);

        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener("abort", onAbort, { once: true });
        listeners.add(onEvent);
      });
    }

    // 17. Event Stream (SSE)
    const streamMatch = /^\/api\/companies\/([^/]+)\/events\/stream$/.exec(
      pathname,
    );
    if (streamMatch && method === "GET") {
      if (streamMatch[1] !== companyId) {
        return errorResponse(404, "company_not_found", "Company not found");
      }
      const afterRaw = url.searchParams.get("after");
      const afterSeq = afterRaw ? parseEventCursor(afterRaw) ?? 0 : eventSeq;
      const encoder = new TextEncoder();

      let listenerRef: ((evt: BoardEventView) => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const pushEvent = (evt: BoardEventView) => {
            const chunk = `id: ${evt.cursor}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
            controller.enqueue(encoder.encode(chunk));
          };

          for (const evt of events) {
            if (evt.seq > afterSeq && matchesEventFilters(evt, url.searchParams)) {
              pushEvent(evt);
            }
          }

          listenerRef = (evt: BoardEventView) => {
            if (evt.seq > afterSeq && matchesEventFilters(evt, url.searchParams)) {
              pushEvent(evt);
            }
          };
          listeners.add(listenerRef);

          if (init?.signal) {
            const onAbort = () => {
              if (listenerRef) {
                listeners.delete(listenerRef);
                listenerRef = null;
              }
              try {
                controller.close();
              } catch {
                // already closed
              }
            };
            if (init.signal.aborted) {
              onAbort();
            } else {
              init.signal.addEventListener("abort", onAbort, { once: true });
            }
          }
        },
        cancel() {
          if (listenerRef) {
            listeners.delete(listenerRef);
            listenerRef = null;
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
      });
    }

    const recordsResponse = recordsStore.handleRequest(method, url, bodyJson, actor);
    if (recordsResponse) {
      return recordsResponse;
    }

    return errorResponse(
      404,
      "not_found",
      `No in-memory handler for ${method} ${pathname}`,
    );
  };

  return {
    fetch: fetchHandler,
    companyId,
    companyPrefix,
    advanceTime(ms: number) {
      currentNowMs += ms;
      expireLeases();
      return currentNowMs;
    },
    nowMs() {
      return currentNowMs;
    },
    expireLeases,
    setPolicy(policy: AgentIdentityPolicy) {
      agentIdentityPolicy = policy;
    },
    seedAgent(input) {
      const stored: StoredAgent = {
        id: input.id ?? makeUuid(uuidSeq++),
        name: input.name,
        role: input.role ?? "general",
        apiKey: input.apiKey,
      };
      agents.set(stored.id, stored);
      return stored;
    },
    seedBoardToken(input) {
      boardTokens.set(input.token, input);
    },
    seedProject(input) {
      const stored: StoredProject = {
        id: input.id ?? makeUuid(uuidSeq++),
        slug: input.slug,
        name: input.name ?? input.slug,
      };
      projects.set(stored.id, stored);
      return stored;
    },
    getState() {
      return {
        channels: [...channels.values()].map(({ members: _m, ...c }) => ({ ...c })),
        issues: [...issues.values()].map(publicIssueView),
        events: [...events],
      };
    },
  };
}
