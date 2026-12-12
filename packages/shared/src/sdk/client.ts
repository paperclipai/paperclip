import { parseDurationMs, parseSchemaRef } from "../headless/pure.js";
import type {
  BatchCreateIssuesResult,
  BoardEventView,
  ChannelMemberView,
  ChannelPage,
  ChannelView,
  ClientScopes,
  CommentView,
  CompanyResolutionView,
  CompanySchemaView,
  CreateChannelInput,
  CreateCompanySchemaInput,
  HeadlessIssueView,
  InteractionView,
  KvLabelMutation,
  OneLineAskInput,
  OneLineConfirmInput,
  PlanTaskInput,
  SchemaBlock,
  SchedulePostInput,
  ScheduleView,
  TaskAssignInput,
  TaskCancelInput,
  TaskClaimView,
  TaskCompleteInput,
  TaskDependenciesView,
  TaskReleaseInput,
  ThreadDetailView,
  WhoAmIView,
} from "../headless/index.js";
import {
  extractProfileApiKey,
  readNodeEnv,
  readStoredBoardAuthToken,
  readStoredContext,
  readStoredProfile,
  readTrustedContext,
  sameOriginUrl,
} from "./env.js";
import { parseSseEventStream } from "./sse.js";
import { createRecordsClient } from "./records.js";
import {
  PaperclipError,
  type ApproveRejectInput,
  type ClaimedTask,
  type CreateTaskInput,
  type EventStreamFilters,
  type EventWaitFilters,
  type PaperclipClientOptions,
  type PaperclipHandle,
  type PostInput,
  type ReadFilters,
  type ReplyInput,
  type TaskClaimOptions,
  type TaskListFilters,
} from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUE_ID_RE = /^[A-Z][A-Z0-9]*-\d+$/i;

function isIssueReference(target: string): boolean {
  const trimmed = target.trim();
  return UUID_RE.test(trimmed) || ISSUE_ID_RE.test(trimmed);
}

function appendMultiParam(
  params: URLSearchParams,
  key: string,
  value: string | string[] | undefined,
): void {
  if (value === undefined) return;
  const values = Array.isArray(value) ? value : [value];
  for (const item of values) {
    if (item !== undefined && item !== "") {
      params.append(key, item);
    }
  }
}

function buildBlocksFromSchemaInput(
  blocks?: SchemaBlock[],
  schema?: { ref: string; data: Record<string, unknown> },
): SchemaBlock[] | undefined {
  const result: SchemaBlock[] = blocks ? [...blocks] : [];
  if (schema) {
    const parsed = parseSchemaRef(schema.ref);
    result.push({
      schema: parsed.name,
      version: parsed.version,
      data: schema.data,
    });
  }
  return result.length > 0 ? result : undefined;
}

interface InternalClientState {
  apiBase: string;
  apiBaseFromRepoLocal: boolean;
  explicitApiKey?: string;
  companyArg?: string;
  profile: string | null;
  scopes?: ClientScopes;
  fetchImpl: typeof globalThis.fetch;
  homeDir?: string;
  cachedCompanyId: string | null;
  companyPromise: Promise<string> | null;
}

async function parseErrorResponse(res: Response): Promise<PaperclipError> {
  const text = await res.text().catch(() => "");
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      const json = JSON.parse(text) as unknown;
      if (typeof json === "object" && json !== null) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      // non-JSON response
    }
  }
  const nestedDetails =
    parsed?.details && typeof parsed.details === "object" && !Array.isArray(parsed.details)
      ? (parsed.details as Record<string, unknown>)
      : null;
  const code =
    (typeof parsed?.code === "string" && parsed.code) ||
    (typeof nestedDetails?.code === "string" && nestedDetails.code) ||
    (typeof parsed?.error === "string" && parsed.error) ||
    `http_${res.status}`;
  const message =
    (typeof parsed?.message === "string" && parsed.message) ||
    (typeof parsed?.error === "string" && parsed.error) ||
    text ||
    `Request failed with status ${res.status}`;
  const rawNext = Array.isArray(parsed?.next)
    ? parsed.next
    : Array.isArray(nestedDetails?.next)
      ? nestedDetails.next
      : undefined;
  const next = rawNext?.filter((x): x is string => typeof x === "string");

  return new PaperclipError({
    status: res.status,
    code,
    message,
    next,
    details: parsed ?? undefined,
  });
}

function createHandle(state: InternalClientState): PaperclipHandle {
  const resolveAuthHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {};
    const nodeEnv = readNodeEnv();
    const trustedCtx = readTrustedContext(state.homeDir);
    const storedBoardAuthToken = state.apiBaseFromRepoLocal
      ? undefined
      : readStoredBoardAuthToken(state.apiBase, state.homeDir);

    const ambientKey =
      nodeEnv.apiKey ?? trustedCtx?.apiKey ?? trustedCtx?.token;
    const rawProfileCfg = state.profile
      ? readStoredProfile(state.profile, state.homeDir)
      : null;
    const rawProfileKey = extractProfileApiKey(rawProfileCfg);
    const originlessProfileKey =
      rawProfileKey && !rawProfileCfg?.apiBase ? rawProfileKey : undefined;

    if (
      state.apiBaseFromRepoLocal &&
      !state.explicitApiKey &&
      (ambientKey || originlessProfileKey)
    ) {
      throw new Error(
        `Refusing to send ambient credentials to untrusted repo-local apiBase '${state.apiBase}'. Pass apiBase or apiKey explicitly if you trust this endpoint.`,
      );
    }

    let token =
      state.explicitApiKey ??
      (state.apiBaseFromRepoLocal ? undefined : (ambientKey ?? storedBoardAuthToken));
    let sendProfileHeader = false;

    if (state.profile) {
      const profileOriginOk = rawProfileCfg?.apiBase
        ? sameOriginUrl(rawProfileCfg.apiBase, state.apiBase)
        : !state.apiBaseFromRepoLocal;
      const trustedProfileKey = profileOriginOk ? rawProfileKey : undefined;
      if (trustedProfileKey) {
        token = state.explicitApiKey ?? trustedProfileKey;
      } else {
        sendProfileHeader = true;
      }
    }

    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    if (sendProfileHeader && state.profile) {
      headers["x-paperclip-actor-profile"] = state.profile;
    }
    if (state.scopes) {
      headers["x-paperclip-actor-scopes"] = JSON.stringify(state.scopes);
    }
    return headers;
  };

  const requestRaw = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = `${state.apiBase}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = new Headers(init.headers);
    const authHeaders = resolveAuthHeaders();
    for (const [k, v] of Object.entries(authHeaders)) {
      if (!headers.has(k)) {
        headers.set(k, v);
      }
    }
    const isMultipartForm =
      typeof FormData !== "undefined" && init.body instanceof FormData;
    if (init.body !== undefined && !isMultipartForm && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const res = await state.fetchImpl(url, {
      ...init,
      headers,
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return res;
  };

  const requestJson = async <T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> => {
    const res = await requestRaw(path, init);
    return (await res.json()) as T;
  };

  const resolveCompanyId = async (): Promise<string> => {
    if (state.cachedCompanyId) return state.cachedCompanyId;
    if (state.companyPromise) return state.companyPromise;

    state.companyPromise = (async () => {
      const nodeEnv = readNodeEnv();
      const storedCtx = readStoredContext(state.homeDir);
      const companyRef =
        state.companyArg ??
        nodeEnv.company ??
        storedCtx?.companyId ??
        storedCtx?.defaultCompanyId;

      if (companyRef && UUID_RE.test(companyRef.trim())) {
        state.cachedCompanyId = companyRef.trim().toLowerCase();
        return state.cachedCompanyId;
      }

      const qs = companyRef
        ? `?company=${encodeURIComponent(companyRef.trim())}`
        : "";
      const resolved = await requestJson<CompanyResolutionView>(
        `/api/companies/resolve-default${qs}`,
        { method: "GET" },
      );
      state.cachedCompanyId = resolved.id;
      return resolved.id;
    })();

    try {
      return await state.companyPromise;
    } catch (err) {
      state.companyPromise = null;
      throw err;
    }
  };

  const buildClaimedTask = (initial: TaskClaimView): ClaimedTask => {
    let currentClaimToken = initial.claimToken;
    let currentClaimEpoch = initial.claimEpoch;
    let currentLeaseExpiresAt = initial.leaseExpiresAt;
    let currentTask = initial.issue;

    const claimed: ClaimedTask = {
      get task() {
        return currentTask;
      },
      get claimToken() {
        return currentClaimToken;
      },
      get claimEpoch() {
        return currentClaimEpoch;
      },
      get leaseExpiresAt() {
        return currentLeaseExpiresAt;
      },
      cursor: initial.cursor,

      async renew(lease) {
        const leaseSec =
          lease !== undefined
            ? Math.max(1, Math.round(parseDurationMs(lease) / 1000))
            : undefined;
        const view = await requestJson<TaskClaimView>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/claim/renew`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              claimToken: currentClaimToken,
              claimEpoch: currentClaimEpoch,
              ...(leaseSec !== undefined ? { leaseSec } : {}),
            }),
          },
        );
        currentTask = view.issue;
        currentClaimToken = view.claimToken;
        currentClaimEpoch = view.claimEpoch;
        currentLeaseExpiresAt = view.leaseExpiresAt;
        return view;
      },

      async release(commentOrOpts) {
        const payload: Omit<TaskReleaseInput, "claimToken" | "claimEpoch"> =
          typeof commentOrOpts === "string"
            ? { comment: commentOrOpts }
            : { ...(commentOrOpts ?? {}) };
        return requestJson<{ released: boolean; cursor: string }>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/claim/release`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              ...payload,
              claimToken: currentClaimToken,
              claimEpoch: currentClaimEpoch,
            }),
          },
        );
      },

      async handoff(opts) {
        const updated = await requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/handoff`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              ...opts,
              claimToken: currentClaimToken,
              claimEpoch: currentClaimEpoch,
            }),
          },
        );
        currentTask = updated;
        return updated;
      },

      async complete(opts) {
        const payload: TaskCompleteInput =
          typeof opts === "string"
            ? { message: opts }
            : { ...(opts ?? {}) };
        const updated = await requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/claim/complete`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              ...payload,
              claimToken: currentClaimToken,
              claimEpoch: currentClaimEpoch,
            }),
          },
        );
        currentTask = updated;
        return updated;
      },

      async fail(reason, opts) {
        const updated = await requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/claim/fail`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              claimToken: currentClaimToken,
              claimEpoch: currentClaimEpoch,
              reason,
              ...(opts?.requeue !== undefined ? { requeue: opts.requeue } : {}),
            }),
          },
        );
        currentTask = updated;
        return updated;
      },

      async ask(question, opts) {
        return requestJson<InteractionView>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/ask`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              ...(opts ?? {}),
              question,
              claimToken: currentClaimToken,
            }),
          },
        );
      },

      async confirm(prompt, opts) {
        return requestJson<InteractionView>(
          `/api/issues/${encodeURIComponent(currentTask.id)}/confirm`,
          {
            method: "POST",
            headers: { "x-paperclip-claim-token": currentClaimToken },
            body: JSON.stringify({
              ...(opts ?? {}),
              prompt,
              claimToken: currentClaimToken,
            }),
          },
        );
      },
    };

    return claimed;
  };

  return {
    as(profile, opts) {
      return createHandle({
        ...state,
        profile,
        scopes: opts?.scopes,
        cachedCompanyId: state.cachedCompanyId,
        companyPromise: state.companyPromise,
      });
    },

    async whoami() {
      const companyId = await resolveCompanyId();
      return requestJson<WhoAmIView>(
        `/api/whoami?companyId=${encodeURIComponent(companyId)}`,
        { method: "GET" },
      );
    },

    records: createRecordsClient({ resolveCompanyId, requestJson }),

    channels: {
      async list(prefix) {
        const companyId = await resolveCompanyId();
        const params = new URLSearchParams();
        if (prefix) params.set("prefix", prefix);
        const qs = params.toString();
        const res = await requestJson<{ items: ChannelView[] } | ChannelView[]>(
          `/api/companies/${encodeURIComponent(companyId)}/channels${qs ? `?${qs}` : ""}`,
          { method: "GET" },
        );
        return Array.isArray(res) ? res : res.items;
      },

      async create(path, opts) {
        const companyId = await resolveCompanyId();
        return requestJson<ChannelView>(
          `/api/companies/${encodeURIComponent(companyId)}/channels`,
          {
            method: "POST",
            body: JSON.stringify({
              ...(opts ?? {}),
              path,
            }),
          },
        );
      },

      async ensure(path, opts) {
        return this.create(path, opts);
      },

      async update(path, opts) {
        const companyId = await resolveCompanyId();
        return requestJson<ChannelView>(
          `/api/companies/${encodeURIComponent(companyId)}/channels`,
          {
            method: "PATCH",
            body: JSON.stringify({
              ...(opts ?? {}),
              channel: path,
            }),
          },
        );
      },

      members: {
        async list(channel) {
          const companyId = await resolveCompanyId();
          const res = await requestJson<{ items: ChannelMemberView[] }>(
            `/api/companies/${encodeURIComponent(companyId)}/channels/members?channel=${encodeURIComponent(channel)}`,
            { method: "GET" },
          );
          return res.items;
        },

        async add(channel, member) {
          const companyId = await resolveCompanyId();
          return requestJson<ChannelMemberView>(
            `/api/companies/${encodeURIComponent(companyId)}/channels/members`,
            {
              method: "POST",
              body: JSON.stringify({
                ...member,
                channel,
              }),
            },
          );
        },

        async remove(channel, member) {
          const companyId = await resolveCompanyId();
          return requestJson<{ removed: boolean }>(
            `/api/companies/${encodeURIComponent(companyId)}/channels/members`,
            {
              method: "DELETE",
              body: JSON.stringify({
                ...member,
                channel,
              }),
            },
          );
        },
      },
    },

    async post(channel, bodyOrOpts, maybeOpts) {
      const companyId = await resolveCompanyId();
      const input: PostInput =
        typeof bodyOrOpts === "string"
          ? { ...(maybeOpts ?? {}), text: bodyOrOpts }
          : bodyOrOpts;
      const blocks = buildBlocksFromSchemaInput(input.blocks, input.schema);
      const { schema: _ignoredSchema, ...rest } = input;
      return requestJson<HeadlessIssueView>(
        `/api/companies/${encodeURIComponent(companyId)}/channels/posts`,
        {
          method: "POST",
          body: JSON.stringify({
            ...rest,
            channel,
            ...(blocks ? { blocks } : {}),
          }),
        },
      );
    },

    async reply(id, bodyOrOpts, maybeOpts) {
      const input: ReplyInput =
        typeof bodyOrOpts === "string"
          ? { ...(maybeOpts ?? {}), body: bodyOrOpts }
          : bodyOrOpts;
      const blocks = buildBlocksFromSchemaInput(input.blocks, input.schema);
      const bodyText = input.body ?? input.text ?? "";
      return requestJson<CommentView>(
        `/api/issues/${encodeURIComponent(id)}/comments`,
        {
          method: "POST",
          body: JSON.stringify({
            body: bodyText,
            ...(input.labels ? { kvLabels: input.labels, labels: input.labels } : {}),
            ...(blocks ? { blocks } : {}),
            ...(input.after ? { afterCommentId: input.after, after: input.after } : {}),
            ...(input.internal !== undefined ? { internal: input.internal } : {}),
            ...(input.idempotencyKey
              ? {
                  clientRequestId: input.idempotencyKey,
                  idempotencyKey: input.idempotencyKey,
                }
              : {}),
          }),
        },
      );
    },

    async read(channelOrId, filters) {
      if (isIssueReference(channelOrId)) {
        const res = await requestJson<ThreadDetailView | HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(channelOrId)}?view=thread`,
          { method: "GET" },
        );
        if ("kind" in res && res.kind === "thread") {
          return res;
        }
        const issue = res as HeadlessIssueView;
        const commentsRes = await requestJson<
          CommentView[] | { items: CommentView[] }
        >(`/api/issues/${encodeURIComponent(channelOrId)}/comments`, {
          method: "GET",
        });
        const comments = Array.isArray(commentsRes)
          ? commentsRes
          : commentsRes.items;
        return {
          kind: "thread",
          issue,
          comments,
          interactions: [],
          cursor: issue.cursor,
        };
      }

      const companyId = await resolveCompanyId();
      const params = new URLSearchParams();
      params.set("channel", channelOrId);
      appendMultiParam(params, "label", filters?.label);
      appendMultiParam(params, "status", filters?.status);
      if (filters?.after) params.set("after", filters.after);
      if (filters?.limit !== undefined) {
        params.set("limit", String(filters.limit));
      }
      return requestJson<ChannelPage>(
        `/api/companies/${encodeURIComponent(companyId)}/channels/threads?${params.toString()}`,
        { method: "GET" },
      );
    },

    async label(id, mutation) {
      return requestJson<{
        id: string;
        kvLabels: Record<string, string>;
        cursor: string;
      }>(`/api/issues/${encodeURIComponent(id)}/kv-labels`, {
        method: "PATCH",
        body: JSON.stringify(mutation),
      });
    },

    tasks: {
      async create(channelOrId, input, maybeOpts) {
        if (isIssueReference(channelOrId)) {
          const opts: CreateTaskInput =
            typeof input === "string"
              ? { ...(maybeOpts ?? {}), text: input }
              : { ...(input ?? {}) };
          return requestJson<HeadlessIssueView>(
            `/api/issues/${encodeURIComponent(channelOrId)}`,
            {
              method: "PATCH",
              body: JSON.stringify({
                status: "todo",
                ...(opts.priority ? { priority: opts.priority } : {}),
                ...(opts.labels ? { kvLabels: opts.labels, labels: opts.labels } : {}),
                ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
                ...(opts.board ? { scope: "board" } : {}),
                ...(opts.assigneeAgentId !== undefined
                  ? { assigneeAgentId: opts.assigneeAgentId }
                  : {}),
                ...(opts.for ? { for: opts.for } : {}),
                ...(opts.resultSchema ? { resultSchema: opts.resultSchema } : {}),
              }),
            },
          );
        }

        const companyId = await resolveCompanyId();
        const opts: CreateTaskInput =
          typeof input === "string"
            ? { ...(maybeOpts ?? {}), text: input }
            : { ...(input ?? {}) };
        if (opts.needs && opts.needs.length > 0) {
          const batch = await requestJson<BatchCreateIssuesResult>(
            `/api/companies/${encodeURIComponent(companyId)}/issues/batch`,
            {
              method: "POST",
              body: JSON.stringify({
                channel: channelOrId,
                ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
                ...(opts.board !== undefined ? { board: opts.board } : {}),
                ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
                tasks: [
                  {
                    ...(opts.title !== undefined ? { title: opts.title } : {}),
                    ...(opts.text !== undefined ? { text: opts.text } : {}),
                    ...(opts.description !== undefined ? { description: opts.description } : {}),
                    ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
                    ...(opts.labels !== undefined ? { labels: opts.labels } : {}),
                    ...(opts.tagLabels !== undefined ? { tagLabels: opts.tagLabels } : {}),
                    ...(opts.for !== undefined ? { for: opts.for } : {}),
                    ...(opts.assigneeAgentId !== undefined
                      ? { assigneeAgentId: opts.assigneeAgentId }
                      : {}),
                    ...(opts.resultSchema !== undefined ? { resultSchema: opts.resultSchema } : {}),
                    ...(opts.blocks !== undefined ? { blocks: opts.blocks } : {}),
                    ...(opts.board !== undefined ? { board: opts.board } : {}),
                    needs: opts.needs,
                  },
                ],
              }),
            },
          );
          return batch.tasks[0]!.issue;
        }
        return requestJson<HeadlessIssueView>(
          `/api/companies/${encodeURIComponent(companyId)}/channels/posts`,
          {
            method: "POST",
            body: JSON.stringify({
              ...opts,
              channel: channelOrId,
              status: "todo",
            }),
          },
        );
      },

      async createPlan(channel, tasks, opts) {
        const companyId = await resolveCompanyId();
        return requestJson<BatchCreateIssuesResult>(
          `/api/companies/${encodeURIComponent(companyId)}/issues/batch`,
          {
            method: "POST",
            body: JSON.stringify({
              channel,
              ...(opts?.projectId !== undefined
                ? { projectId: opts.projectId }
                : {}),
              ...(opts?.board !== undefined ? { board: opts.board } : {}),
              ...(opts?.idempotencyKey
                ? { idempotencyKey: opts.idempotencyKey }
                : {}),
              tasks,
            }),
          },
        );
      },

      async list(filters) {
        const companyId = await resolveCompanyId();
        const params = new URLSearchParams();
        params.set("headless", "1");
        if (filters?.channel) params.set("channel", filters.channel);
        appendMultiParam(params, "status", filters?.status ?? filters?.state);
        appendMultiParam(params, "label", filters?.label);
        if (filters?.assignee) params.set("assignee", filters.assignee);
        if (filters?.project) params.set("project", filters.project);
        if (filters?.ready !== undefined) {
          params.set("ready", String(filters.ready));
        }
        if (filters?.after) params.set("after", filters.after);
        if (filters?.limit !== undefined) {
          params.set("limit", String(filters.limit));
        }
        const qs = params.toString();
        const res = await requestJson<
          { items: HeadlessIssueView[]; cursor?: string } | HeadlessIssueView[]
        >(
          `/api/companies/${encodeURIComponent(companyId)}/issues${qs ? `?${qs}` : ""}`,
          { method: "GET" },
        );
        if (Array.isArray(res)) {
          return {
            items: res,
            cursor: res[res.length - 1]?.cursor ?? "evt_0",
          };
        }
        return {
          items: res.items,
          cursor: res.cursor ?? res.items[res.items.length - 1]?.cursor ?? "evt_0",
        };
      },

      async claim(idOrReadyQuery, maybeOpts) {
        const companyId = await resolveCompanyId();
        const isId = typeof idOrReadyQuery === "string";
        const opts: TaskClaimOptions = isId
          ? { ...(maybeOpts ?? {}) }
          : { ...(idOrReadyQuery ?? {}), ready: true };

        const labels = [
          ...(opts.labels ?? []),
          ...(opts.label
            ? Array.isArray(opts.label)
              ? opts.label
              : [opts.label]
            : []),
        ];
        const leaseSec =
          opts.leaseSec ??
          (opts.lease !== undefined
            ? Math.max(1, Math.round(parseDurationMs(opts.lease) / 1000))
            : undefined);
        const waitSec =
          opts.waitSec ??
          (opts.wait !== undefined
            ? Math.max(0, parseDurationMs(opts.wait) / 1000)
            : undefined);

        const statuses = [
          ...(opts.statuses ?? []),
          ...(opts.status
            ? Array.isArray(opts.status)
              ? opts.status
              : [opts.status]
            : []),
        ];

        const body: Record<string, unknown> = {
          ...(isId ? { issueId: idOrReadyQuery } : { ready: opts.ready ?? true }),
          ...(opts.channel ? { channel: opts.channel } : {}),
          ...(opts.projectId ? { projectId: opts.projectId } : {}),
          ...(labels.length > 0 ? { labels } : {}),
          ...(statuses.length > 0 ? { statuses } : {}),
          ...(opts.assignee ? { assignee: opts.assignee } : {}),
          ...(leaseSec !== undefined ? { leaseSec } : {}),
          ...(waitSec !== undefined ? { waitSec } : {}),
          ...(opts.includeUntrusted !== undefined
            ? { includeUntrusted: opts.includeUntrusted }
            : {}),
        };

        const res = await requestRaw(
          `/api/companies/${encodeURIComponent(companyId)}/tasks/claim`,
          {
            method: "POST",
            body: JSON.stringify(body),
            signal: opts.signal,
          },
        );
        if (res.status === 204) {
          return null;
        }
        const claimView = (await res.json()) as TaskClaimView;
        return buildClaimedTask(claimView);
      },

      async assign(id, assigneeOrOpts, maybeOpts) {
        const payload: TaskAssignInput =
          typeof assigneeOrOpts === "string" || assigneeOrOpts === null
            ? { ...(maybeOpts ?? {}), assignee: assigneeOrOpts }
            : assigneeOrOpts;
        return requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(id)}/assign`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        );
      },

      async handoff(id, opts) {
        return requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(id)}/handoff`,
          {
            method: "POST",
            headers: opts.claimToken
              ? { "x-paperclip-claim-token": opts.claimToken }
              : undefined,
            body: JSON.stringify(opts),
          },
        );
      },

      async cancel(id, reasonOrOpts) {
        const payload: TaskCancelInput =
          typeof reasonOrOpts === "string"
            ? { reason: reasonOrOpts }
            : { ...(reasonOrOpts ?? {}) };
        return requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(id)}/cancel`,
          {
            method: "POST",
            headers: payload.claimToken
              ? { "x-paperclip-claim-token": payload.claimToken }
              : undefined,
            body: JSON.stringify(payload),
          },
        );
      },

      async reopen(id, opts) {
        return requestJson<HeadlessIssueView>(
          `/api/issues/${encodeURIComponent(id)}/reopen`,
          {
            method: "POST",
            body: JSON.stringify(opts ?? {}),
          },
        );
      },

      async dependencies(id) {
        return requestJson<TaskDependenciesView>(
          `/api/issues/${encodeURIComponent(id)}/dependencies`,
          { method: "GET" },
        );
      },

      async updateDependencies(id, mutation) {
        return requestJson<TaskDependenciesView>(
          `/api/issues/${encodeURIComponent(id)}/dependencies`,
          {
            method: "POST",
            headers: mutation.claimToken
              ? { "x-paperclip-claim-token": mutation.claimToken }
              : undefined,
            body: JSON.stringify(mutation),
          },
        );
      },
    },

    async ask(id, question, opts) {
      return requestJson<InteractionView>(
        `/api/issues/${encodeURIComponent(id)}/ask`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(opts ?? {}),
            question,
          }),
        },
      );
    },

    async confirm(id, prompt, opts) {
      return requestJson<InteractionView>(
        `/api/issues/${encodeURIComponent(id)}/confirm`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(opts ?? {}),
            prompt,
          }),
        },
      );
    },

    async approve(id, opts) {
      return requestJson<InteractionView>(
        `/api/issues/${encodeURIComponent(id)}/approve`,
        {
          method: "POST",
          body: JSON.stringify(opts ?? {}),
        },
      );
    },

    async reject(id, opts) {
      return requestJson<InteractionView>(
        `/api/issues/${encodeURIComponent(id)}/reject`,
        {
          method: "POST",
          body: JSON.stringify(opts ?? {}),
        },
      );
    },

    schemas: {
      async list() {
        const companyId = await resolveCompanyId();
        const res = await requestJson<
          CompanySchemaView[] | { items: CompanySchemaView[] }
        >(`/api/companies/${encodeURIComponent(companyId)}/schemas`, {
          method: "GET",
        });
        return Array.isArray(res) ? res : res.items;
      },

      async get(ref) {
        const companyId = await resolveCompanyId();
        return requestJson<CompanySchemaView>(
          `/api/companies/${encodeURIComponent(companyId)}/schemas/${encodeURIComponent(ref)}`,
          { method: "GET" },
        );
      },

      async create(input) {
        const companyId = await resolveCompanyId();
        return requestJson<{ schema: CompanySchemaView; created: boolean }>(
          `/api/companies/${encodeURIComponent(companyId)}/schemas`,
          {
            method: "POST",
            body: JSON.stringify(input),
          },
        );
      },
    },

    async schedule(target, opts) {
      const companyId = await resolveCompanyId();
      return requestJson<ScheduleView>(
        `/api/companies/${encodeURIComponent(companyId)}/schedules`,
        {
          method: "POST",
          body: JSON.stringify({
            ...opts,
            target,
          }),
        },
      );
    },

    schedules: {
      async list(filters) {
        const companyId = await resolveCompanyId();
        const params = new URLSearchParams();
        if (filters?.target) params.set("target", filters.target);
        const qs = params.toString();
        const res = await requestJson<
          ScheduleView[] | { items: ScheduleView[] }
        >(
          `/api/companies/${encodeURIComponent(companyId)}/schedules${qs ? `?${qs}` : ""}`,
          { method: "GET" },
        );
        return Array.isArray(res) ? res : res.items;
      },

      async cancel(id) {
        const companyId = await resolveCompanyId();
        return requestJson<{ cancelled: boolean }>(
          `/api/companies/${encodeURIComponent(companyId)}/schedules/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        );
      },
    },

    async wait(targetOrFilters, maybeFilters, opts) {
      const companyId = await resolveCompanyId();
      let target: string | undefined;
      let filters: EventWaitFilters = {};

      if (typeof targetOrFilters === "string") {
        target = targetOrFilters;
        filters = maybeFilters ?? {};
      } else if (targetOrFilters && typeof targetOrFilters === "object") {
        filters = targetOrFilters;
      } else if (maybeFilters && typeof maybeFilters === "object") {
        filters = maybeFilters;
      }

      const params = new URLSearchParams();
      if (target) {
        if (isIssueReference(target)) {
          params.set("issueId", target);
        } else {
          params.set("channel", target);
        }
      }
      if (filters.channel) params.set("channel", filters.channel);
      if (filters.issueId) params.set("issueId", filters.issueId);
      appendMultiParam(params, "event", filters.event);
      appendMultiParam(params, "label", filters.label);
      if (filters.mentions) params.set("mentions", filters.mentions);
      if (filters.schema) params.set("schema", filters.schema);
      if (filters.after) params.set("after", filters.after);

      const timeoutInput = opts?.timeout ?? filters.timeout;
      const totalTimeoutMs =
        timeoutInput !== undefined ? parseDurationMs(timeoutInput) : 60_000;
      const deadline = Date.now() + Math.max(0, totalTimeoutMs);
      const SERVER_MAX_WAIT_MS = 120_000;
      let currentAfter = filters.after;

      while (true) {
        if (opts?.signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
        const remainingMs =
          totalTimeoutMs <= 0 ? 0 : Math.max(0, deadline - Date.now());
        const hopMs =
          totalTimeoutMs <= 0
            ? 0
            : Math.min(Math.max(1, remainingMs), SERVER_MAX_WAIT_MS);
        const hopParams = new URLSearchParams(params);
        if (currentAfter) {
          hopParams.set("after", currentAfter);
        }
        hopParams.set("timeoutMs", String(hopMs));

        const res = await requestRaw(
          `/api/companies/${encodeURIComponent(companyId)}/events/wait?${hopParams.toString()}`,
          {
            method: "GET",
            signal: opts?.signal,
          },
        );
        if (res.status !== 204) {
          return (await res.json()) as BoardEventView;
        }
        const nextCursor = res.headers.get("x-paperclip-cursor")?.trim();
        if (!currentAfter && nextCursor) {
          currentAfter = nextCursor;
        }
        if (totalTimeoutMs <= 0 || Date.now() >= deadline) {
          return null;
        }
      }
    },

    async *events(filters, opts) {
      const companyId = await resolveCompanyId();
      const params = new URLSearchParams();
      if (filters?.channel) params.set("channel", filters.channel);
      if (filters?.issueId) params.set("issueId", filters.issueId);
      appendMultiParam(params, "event", filters?.event);
      appendMultiParam(params, "label", filters?.label);
      if (filters?.mentions) params.set("mentions", filters.mentions);
      if (filters?.schema) params.set("schema", filters.schema);
      if (filters?.after) params.set("after", filters.after);

      const res = await requestRaw(
        `/api/companies/${encodeURIComponent(companyId)}/events/stream?${params.toString()}`,
        {
          method: "GET",
          headers: { accept: "text/event-stream" },
          signal: opts?.signal,
        },
      );
      if (!res.body) {
        return;
      }
      yield* parseSseEventStream(res.body, opts?.signal);
    },
  };
}

export function paperclip(opts: PaperclipClientOptions = {}): PaperclipHandle {
  const nodeEnv = readNodeEnv();
  const storedCtx = readStoredContext(opts.homeDir);
  const trustedCtx = readTrustedContext(opts.homeDir);

  const rawApiBase =
    opts.apiBase ??
    nodeEnv.apiBase ??
    storedCtx?.apiBase ??
    storedCtx?.apiUrl ??
    "http://127.0.0.1:3100";
  const apiBase = rawApiBase.replace(/\/+$/, "");
  const apiBaseFromRepoLocal =
    !opts.apiBase &&
    !nodeEnv.apiBase &&
    Boolean(storedCtx?.fromRepoLocal) &&
    !sameOriginUrl(apiBase, trustedCtx?.apiBase ?? trustedCtx?.apiUrl);

  const profile =
    opts.profile !== undefined
      ? opts.profile
      : nodeEnv.profile ?? storedCtx?.profile ?? null;

  const fetchImpl = opts.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error(
      "globalThis.fetch is unavailable; provide opts.fetch when creating a paperclip() client",
    );
  }

  return createHandle({
    apiBase,
    apiBaseFromRepoLocal,
    explicitApiKey: opts.apiKey,
    companyArg: opts.company,
    profile,
    scopes: opts.scopes,
    fetchImpl,
    homeDir: opts.homeDir,
    cachedCompanyId: null,
    companyPromise: null,
  });
}
