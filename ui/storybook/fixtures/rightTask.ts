import {
  instanceExperimentalSettingsSchema,
  type Agent,
  type DocumentRevision,
  type InstanceExperimentalSettings,
  type Issue,
  type IssueAttachment,
  type IssueComment,
  type IssueDocument,
  type IssueDocumentSummary,
  type ResolvedWorkspaceResource,
  type WorkspaceFileContent,
  type WorkspaceFileListResponse,
} from "@paperclipai/shared";
import {
  storybookAgents,
  storybookAuthSession,
  storybookCompanies,
  storybookDashboardSummary,
  storybookProjects,
  storybookSidebarBadges,
} from "./paperclipData";

export const rightTaskCompanyId = "company-storybook";
export const rightTaskUserId = "user-board";
const baseTime = new Date("2026-12-20T15:00:00Z");

export interface RightTaskScenario {
  enabled?: boolean;
  fileViewer?: boolean;
  initialOpenTaskRef?: string | null;
}

export const rightTaskUsers = [
  {
    principalId: rightTaskUserId,
    status: "active" as const,
    user: {
      id: rightTaskUserId,
      name: "Dotta",
      email: "dotta@paperclip.test",
      image: null,
    },
  },
  {
    principalId: "user-teammate",
    status: "active" as const,
    user: {
      id: "user-teammate",
      name: "Samira Patel",
      email: "samira@paperclip.test",
      image: null,
    },
  },
];

export const rightTaskAgents: Agent[] = storybookAgents.slice(0, 3).map((agent, index) => ({
  ...agent,
  companyId: rightTaskCompanyId,
  name: index === 0 ? "Marcus" : index === 1 ? "Elena" : "Kira",
}));

const checkoutProject = {
  ...storybookProjects[0]!,
  id: "project-checkout",
  companyId: rightTaskCompanyId,
  name: "Checkout Core",
  urlKey: "checkout-core",
  status: "in_progress" as const,
};

const billingProject = {
  ...storybookProjects[1] ?? storybookProjects[0]!,
  id: "project-billing",
  companyId: rightTaskCompanyId,
  name: "Billing & Webhooks",
  urlKey: "billing-webhooks",
  status: "in_progress" as const,
};

export const rightTaskProjects = [checkoutProject, billingProject];

function makeDoc(input: {
  id: string;
  issueId: string;
  key: string;
  title: string;
  body: string;
  rev?: number;
}): IssueDocument {
  return {
    id: input.id,
    companyId: rightTaskCompanyId,
    issueId: input.issueId,
    key: input.key,
    title: input.title,
    format: "markdown",
    body: input.body,
    latestRevisionId: `${input.id}-rev-${input.rev ?? 1}`,
    latestRevisionNumber: input.rev ?? 1,
    createdByAgentId: rightTaskAgents[1]?.id ?? null,
    createdByUserId: null,
    updatedByAgentId: rightTaskAgents[1]?.id ?? null,
    updatedByUserId: null,
    lockedAt: null,
    lockedByAgentId: null,
    lockedByUserId: null,
    createdAt: baseTime,
    updatedAt: baseTime,
  };
}

function toDocSummary(doc: IssueDocument): IssueDocumentSummary {
  return {
    id: doc.id,
    companyId: doc.companyId,
    issueId: doc.issueId,
    key: doc.key,
    title: doc.title,
    format: doc.format,
    latestRevisionId: doc.latestRevisionId,
    latestRevisionNumber: doc.latestRevisionNumber,
    createdByAgentId: doc.createdByAgentId,
    createdByUserId: doc.createdByUserId,
    updatedByAgentId: doc.updatedByAgentId,
    updatedByUserId: doc.updatedByUserId,
    lockedAt: doc.lockedAt,
    lockedByAgentId: doc.lockedByAgentId,
    lockedByUserId: doc.lockedByUserId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export interface RightTaskFixtureState {
  options: RightTaskScenario;
  experimental: InstanceExperimentalSettings;
  tasks: Issue[];
  commentsByIssueId: Map<string, IssueComment[]>;
  documentsByIssueId: Map<string, IssueDocument[]>;
  attachmentsByIssueId: Map<string, IssueAttachment[]>;
  attachmentTextById: Map<string, string>;
  filesByIssueId: Map<string, { list: WorkspaceFileListResponse; contents: Record<string, WorkspaceFileContent> }>;
  session: typeof storybookAuthSession;
  access: {
    userId: string;
    isInstanceAdmin: boolean;
    companyIds: string[];
  };
}

export function createRightTaskFixtureState(options: RightTaskScenario = {}): RightTaskFixtureState {
  const marcus = rightTaskAgents[0]!;
  const elena = rightTaskAgents[1]!;

  const doc302Plan = makeDoc({
    id: "doc-302-plan",
    issueId: "issue-302",
    key: "plan",
    title: "Webhook Retry Backoff Plan",
    body: [
      "# Webhook Retry Backoff Plan",
      "",
      "1. Replace linear 5s retries with capped exponential backoff (`2s`, `4s`, `8s`, `16s`, `32s`) plus +/-15% jitter.",
      "2. Persist Stripe `event.id` idempotency keys before invoking fulfillment handlers (tracked in `PAP-303`).",
      "3. Route permanent `4xx` responses directly to the dead-letter queue with operator replay.",
      "",
      "## Verification",
      "- Deterministic backoff unit tests across retry attempts 1..6.",
      "- Replay storm fixture proving zero duplicate invoice charges.",
    ].join("\n"),
    rev: 2,
  });

  const doc302Spec = makeDoc({
    id: "doc-302-spec",
    issueId: "issue-302",
    key: "webhook-backoff-spec",
    title: "Architecture Spec: Retry Jitter",
    body: [
      "# Architecture Spec: Retry Jitter",
      "",
      "When Stripe pauses delivery during a downstream outage, synchronized retries amplify load spikes by 4x.",
      "",
      "## Schedule",
      "| Attempt | Base delay | Jitter window |",
      "| --- | --- | --- |",
      "| 1 | 2s | 1.7s - 2.3s |",
      "| 2 | 4s | 3.4s - 4.6s |",
      "| 3 | 8s | 6.8s - 9.2s |",
      "| 4 | 16s | 13.6s - 18.4s |",
    ].join("\n"),
  });

  const doc303Plan = makeDoc({
    id: "doc-303-plan",
    issueId: "issue-303",
    key: "plan",
    title: "Idempotency Key Migration Plan",
    body: [
      "# Idempotency Key Migration Plan",
      "",
      "- Add `stripe_webhook_deliveries (company_id, stripe_event_id)` unique index concurrently.",
      "- Keep 30-day retention window with nightly prune job.",
      "- Backfill active retry queue entries before switching handler lookup.",
    ].join("\n"),
  });

  const issue301: Issue = {
    id: "issue-301",
    companyId: rightTaskCompanyId,
    projectId: checkoutProject.id,
    projectWorkspaceId: null,
    project: checkoutProject,
    goalId: null,
    parentId: null,
    workMode: "standard",
    reviewPolicy: null,
    responsibleUserId: rightTaskUserId,
    title: "Ship Q4 checkout latency reduction",
    description:
      "Cut p95 checkout submit latency from 1.4s to under 450ms before peak holiday traffic. Coordinate with **PAP-302** so Stripe webhook retries don't hold payment locks during spikes.",
    status: "in_progress",
    priority: "high",
    assigneeAgentId: marcus.id,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: rightTaskUserId,
    issueNumber: 301,
    identifier: "PAP-301",
    originKind: "manual",
    originId: null,
    originRunId: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: baseTime,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: baseTime,
    updatedAt: new Date(baseTime.getTime() + 18 * 60_000),
    labelIds: [],
    labels: [],
    documentSummaries: [],
    workProducts: [],
    ancestors: [],
  };

  const issue302: Issue = {
    id: "issue-302",
    companyId: rightTaskCompanyId,
    projectId: billingProject.id,
    projectWorkspaceId: null,
    project: billingProject,
    goalId: null,
    parentId: null,
    workMode: "standard",
    reviewPolicy: null,
    responsibleUserId: rightTaskUserId,
    title: "Fix Stripe webhook retry backoff",
    description:
      "Our webhook worker retries failed Stripe events every 5 seconds with no jitter. Add capped exponential backoff, persist idempotency keys, and inspect `server/src/webhooks/stripe-retry.ts`.",
    status: "in_progress",
    priority: "high",
    assigneeAgentId: elena.id,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: rightTaskUserId,
    issueNumber: 302,
    identifier: "PAP-302",
    originKind: "manual",
    originId: null,
    originRunId: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: baseTime,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date(baseTime.getTime() + 2 * 60_000),
    updatedAt: new Date(baseTime.getTime() + 22 * 60_000),
    labelIds: [],
    labels: [],
    documentSummaries: [toDocSummary(doc302Plan), toDocSummary(doc302Spec)],
    workProducts: [],
    ancestors: [],
  };

  const issue303: Issue = {
    id: "issue-303",
    companyId: rightTaskCompanyId,
    projectId: billingProject.id,
    projectWorkspaceId: null,
    project: billingProject,
    goalId: null,
    parentId: issue302.id,
    workMode: "standard",
    reviewPolicy: null,
    responsibleUserId: rightTaskUserId,
    title: "Add idempotency key migration for Stripe events",
    description: "Create the unique delivery log table so retried Stripe webhooks are deduplicated atomically.",
    status: "todo",
    priority: "medium",
    assigneeAgentId: elena.id,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: elena.id,
    createdByUserId: null,
    issueNumber: 303,
    identifier: "PAP-303",
    originKind: "manual",
    originId: null,
    originRunId: null,
    requestDepth: 1,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date(baseTime.getTime() + 8 * 60_000),
    updatedAt: new Date(baseTime.getTime() + 14 * 60_000),
    labelIds: [],
    labels: [],
    documentSummaries: [toDocSummary(doc303Plan)],
    workProducts: [],
    ancestors: [
      {
        id: issue302.id,
        identifier: issue302.identifier,
        title: issue302.title,
        description: issue302.description,
        status: issue302.status,
        priority: issue302.priority,
        assigneeAgentId: issue302.assigneeAgentId,
        assigneeUserId: issue302.assigneeUserId,
        projectId: issue302.projectId,
        goalId: issue302.goalId,
        project: billingProject,
        goal: null,
      },
    ],
  };

  const comments301: IssueComment[] = [
    {
      id: "comment-301-1",
      companyId: rightTaskCompanyId,
      issueId: issue301.id,
      authorType: "agent",
      authorAgentId: marcus.id,
      authorUserId: null,
      body: "Profiled the checkout hot path: removing the serial tax lookup saves **620ms** at p95. Waiting on [PAP-302](/PAP/issues/PAP-302) before we raise the worker concurrency limit.",
      presentation: null,
      metadata: null,
      createdAt: new Date(baseTime.getTime() + 5 * 60_000),
      updatedAt: new Date(baseTime.getTime() + 5 * 60_000),
    },
    {
      id: "comment-301-2",
      companyId: rightTaskCompanyId,
      issueId: issue301.id,
      authorType: "user",
      authorAgentId: null,
      authorUserId: rightTaskUserId,
      body: "Nice! I opened PAP-302 on the right so we can compare the retry backoff plan while reviewing checkout.",
      presentation: null,
      metadata: null,
      createdAt: new Date(baseTime.getTime() + 12 * 60_000),
      updatedAt: new Date(baseTime.getTime() + 12 * 60_000),
    },
  ];

  const comments302: IssueComment[] = [
    {
      id: "comment-302-1",
      companyId: rightTaskCompanyId,
      issueId: issue302.id,
      authorType: "agent",
      authorAgentId: elena.id,
      authorUserId: null,
      body: [
        "I drafted the [Webhook Retry Backoff Plan](/PAP/issues/PAP-302#document-plan) and the [Architecture Spec](/PAP/issues/PAP-302#document-webhook-backoff-spec).",
        "",
        "Subtask [PAP-303](/PAP/issues/PAP-303) tracks the idempotency migration so both changes land cleanly.",
      ].join("\n"),
      presentation: null,
      metadata: null,
      createdAt: new Date(baseTime.getTime() + 10 * 60_000),
      updatedAt: new Date(baseTime.getTime() + 10 * 60_000),
    },
    {
      id: "comment-302-2",
      companyId: rightTaskCompanyId,
      issueId: issue302.id,
      authorType: "user",
      authorAgentId: null,
      authorUserId: rightTaskUserId,
      body: "Keep max retry delay at 32s and attach the sample webhook trace so we can inspect it inline.",
      presentation: null,
      metadata: null,
      createdAt: new Date(baseTime.getTime() + 15 * 60_000),
      updatedAt: new Date(baseTime.getTime() + 15 * 60_000),
    },
  ];

  const comments303: IssueComment[] = [
    {
      id: "comment-303-1",
      companyId: rightTaskCompanyId,
      issueId: issue303.id,
      authorType: "agent",
      authorAgentId: elena.id,
      authorUserId: null,
      body: "Migration SQL is ready in the [Idempotency Key Migration Plan](/PAP/issues/PAP-303#document-plan). Uses `CREATE UNIQUE INDEX CONCURRENTLY` to avoid write locks.",
      presentation: null,
      metadata: null,
      createdAt: new Date(baseTime.getTime() + 14 * 60_000),
      updatedAt: new Date(baseTime.getTime() + 14 * 60_000),
    },
  ];

  const attachment302: IssueAttachment = {
    id: "att-webhook-trace",
    companyId: rightTaskCompanyId,
    issueId: issue302.id,
    issueCommentId: null,
    assetId: "asset-webhook-trace",
    provider: "local_disk",
    objectKey: "webhook-trace.log",
    contentType: "text/plain",
    byteSize: 412,
    sha256: "abc123",
    originalFilename: "webhook-trace.log",
    createdByAgentId: elena.id,
    createdByUserId: null,
    createdAt: baseTime,
    updatedAt: baseTime,
    contentPath: "/api/attachments/att-webhook-trace/content",
  };

  const traceText = [
    "2026-12-20T15:02:01.044Z INFO  stripe.webhook evt_1Qx8a2 attempt=1 delay_ms=2014 status=503",
    "2026-12-20T15:02:03.058Z INFO  stripe.webhook evt_1Qx8a2 attempt=2 delay_ms=4280 status=503",
    "2026-12-20T15:02:07.338Z INFO  stripe.webhook evt_1Qx8a2 attempt=3 delay_ms=8110 status=200 ok=true",
    "2026-12-20T15:02:07.340Z INFO  stripe.webhook idempotency_key=evt_1Qx8a2 recorded=true",
  ].join("\n");

  const retryFileText = [
    "export interface RetryBackoffOptions {",
    "  baseDelayMs?: number;",
    "  maxDelayMs?: number;",
    "  jitterRatio?: number;",
    "}",
    "",
    "export function computeStripeRetryDelayMs(",
    "  attempt: number,",
    "  options: RetryBackoffOptions = {},",
    "): number {",
    "  const base = options.baseDelayMs ?? 2_000;",
    "  const max = options.maxDelayMs ?? 32_000;",
    "  const jitter = options.jitterRatio ?? 0.15;",
    "  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));",
    "  const spread = exp * jitter;",
    "  return Math.round(exp + (Math.random() * 2 - 1) * spread);",
    "}",
  ].join("\n");

  const retryResource: ResolvedWorkspaceResource = {
    kind: "file",
    provider: "local_fs",
    title: "stripe-retry.ts",
    displayPath: "server/src/webhooks/stripe-retry.ts",
    workspaceLabel: "billing-webhooks",
    workspaceKind: "project_workspace",
    workspaceId: "ws-billing",
    projectId: billingProject.id,
    projectName: billingProject.name,
    contentType: "text/typescript",
    byteSize: retryFileText.length,
    previewKind: "text",
    capabilities: {
      preview: true,
      download: true,
      listChildren: false,
    },
  };

  const files302: WorkspaceFileListResponse = {
    kind: "workspace_file_list",
    state: "available",
    workspace: {
      provider: "local_fs",
      workspaceLabel: "billing-webhooks",
      workspaceKind: "project_workspace",
      workspaceId: "ws-billing",
      projectId: billingProject.id,
      projectName: billingProject.name,
    },
    query: {
      workspace: "auto",
      mode: "all",
      path: null,
      q: null,
      limit: 50,
      offset: 0,
    },
    items: [
      {
        kind: "file",
        provider: "local_fs",
        relativePath: "server/src/webhooks/stripe-retry.ts",
        displayPath: "server/src/webhooks/stripe-retry.ts",
        title: "stripe-retry.ts",
        workspaceLabel: "billing-webhooks",
        workspaceKind: "project_workspace",
        workspaceId: "ws-billing",
        projectId: billingProject.id,
        projectName: billingProject.name,
        contentType: "text/typescript",
        byteSize: retryFileText.length,
        modifiedAt: baseTime.toISOString(),
        previewKind: "text",
        capabilities: {
          preview: true,
          download: true,
          listChildren: false,
        },
      },
    ],
    scannedCount: 1,
    truncated: false,
  };

  const fileContents302: Record<string, WorkspaceFileContent> = {
    "server/src/webhooks/stripe-retry.ts": {
      resource: retryResource,
      content: {
        encoding: "utf8",
        data: retryFileText,
      },
    },
  };

  const experimental = instanceExperimentalSettingsSchema.parse({
    enableDottasRightTask: options.enabled !== false,
    enableExperimentalFileViewer: options.fileViewer !== false,
  });

  return {
    options,
    experimental,
    tasks: [issue301, issue302, issue303],
    commentsByIssueId: new Map([
      [issue301.id, comments301],
      [issue302.id, comments302],
      [issue303.id, comments303],
    ]),
    documentsByIssueId: new Map([
      [issue301.id, []],
      [issue302.id, [doc302Plan, doc302Spec]],
      [issue303.id, [doc303Plan]],
    ]),
    attachmentsByIssueId: new Map([
      [issue301.id, []],
      [issue302.id, [attachment302]],
      [issue303.id, []],
    ]),
    attachmentTextById: new Map([[attachment302.id, traceText]]),
    filesByIssueId: new Map([[issue302.id, { list: files302, contents: fileContents302 }]]),
    session: {
      ...storybookAuthSession,
      user: {
        ...storybookAuthSession.user,
        id: rightTaskUserId,
        name: "Dotta",
        email: "dotta@paperclip.test",
      },
      session: {
        ...storybookAuthSession.session,
        userId: rightTaskUserId,
      },
    },
    access: {
      userId: rightTaskUserId,
      isInstanceAdmin: true,
      companyIds: [rightTaskCompanyId],
    },
  };
}

function findTask(state: RightTaskFixtureState, ref: string): Issue | undefined {
  const normalized = decodeURIComponent(ref);
  return state.tasks.find(
    (task) => task.id === normalized || task.identifier?.toUpperCase() === normalized.toUpperCase(),
  );
}

export function installRightTaskApi(state: RightTaskFixtureState): () => void {
  const previous = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const parseBody = () => {
      if (typeof init?.body !== "string") return {};
      try {
        return JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    if (path === "/api/auth/get-session") return Response.json(state.session);
    if (path === "/api/access/me") return Response.json(state.access);
    if (path === "/api/announcements/current") return Response.json(null);
    if (
      path === "/api/workspace-preferences" ||
      path === "/api/workspace-preferences/me" ||
      path === `/api/companies/${rightTaskCompanyId}/workspace-preferences/me`
    ) {
      return Response.json({
        userId: rightTaskUserId,
        coordinatorWorkspaceEnabled: false,
        timeZone: "America/Los_Angeles",
        updatedAt: baseTime.toISOString(),
      });
    }
    if (path === "/api/sidebar-preferences/me" || path === `/api/companies/${rightTaskCompanyId}/sidebar-preferences/me`) {
      return Response.json({ orderedIds: [], updatedAt: null });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/sidebar-preferences/me/pins`) {
      return Response.json({ pins: null, updatedAt: null });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/recent-tasks/me`) {
      if (method === "POST") {
        return Response.json({ entry: null });
      }
      return Response.json({ entries: [] });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/recent-tasks/me/import`) {
      return Response.json({ entries: [] });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/resource-memberships/me`) {
      return Response.json({
        projectMemberships: {},
        agentMemberships: {},
        starredProjectIds: [],
        starredAgentIds: [],
        starredDocumentIds: [],
        projectStarredAt: {},
        agentStarredAt: {},
        documentStarredAt: {},
        updatedAt: null,
      });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/chats`) {
      return Response.json([]);
    }
    if (path === `/api/companies/${rightTaskCompanyId}/attention/summary`) {
      return Response.json({
        counts: { total: 0, blocking: 0, review: 0, question: 0, approval: 0, failed: 0, unread: 0 },
        updatedAt: baseTime.toISOString(),
      });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/issues/chat-bootstrap`) {
      const rawIds = (url.searchParams.get("ids") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const items = rawIds
        .map((ref) => {
          const task = findTask(state, ref);
          if (!task) return null;
          const comments = state.commentsByIssueId.get(task.id) ?? [];
          return {
            ref: task.identifier ?? task.id,
            issue: task,
            recentComments: {
              comments,
              hasMore: false,
              oldestCommentId: comments[0]?.id ?? null,
              latestCommentId: comments.at(-1)?.id ?? null,
            },
            commentInputFacts: [],
            recentActivity: [],
            recentRuns: [],
            interactions: [],
            attachments: state.attachmentsByIssueId.get(task.id) ?? [],
            liveRuns: [],
            activeRun: null,
          };
        })
        .filter(Boolean);
      return Response.json({ items });
    }
    if (path === `/api/companies/${rightTaskCompanyId}/issues/summaries`) {
      const rawIds = (url.searchParams.get("ids") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const summaries = rawIds
        .map((ref) => findTask(state, ref))
        .filter((task): task is Issue => Boolean(task));
      return Response.json(summaries);
    }
    if (path === "/api/instance/settings/experimental") {
      if (method === "PATCH") {
        const patch = parseBody();
        state.experimental = instanceExperimentalSettingsSchema.parse({
          ...state.experimental,
          ...patch,
        });
      }
      return Response.json(state.experimental);
    }
    if (path === "/api/companies") return Response.json(storybookCompanies);
    if (path === `/api/companies/${rightTaskCompanyId}/agents`) return Response.json(rightTaskAgents);
    if (path === `/api/companies/${rightTaskCompanyId}/projects`) return Response.json(rightTaskProjects);
    if (path === `/api/companies/${rightTaskCompanyId}/user-directory`) return Response.json({ users: rightTaskUsers });
    if (path === `/api/companies/${rightTaskCompanyId}/issues`) {
      const parentId = url.searchParams.get("parentId") ?? url.searchParams.get("descendantOf");
      if (parentId) {
        return Response.json(state.tasks.filter((task) => task.parentId === parentId));
      }
      return Response.json(state.tasks);
    }
    if (path === `/api/companies/${rightTaskCompanyId}/live-runs`) return Response.json([]);
    if (path === `/api/companies/${rightTaskCompanyId}/labels`) return Response.json([]);
    if (path === `/api/companies/${rightTaskCompanyId}/tool-icons`) return Response.json({ icons: {} });
    if (path === `/api/companies/${rightTaskCompanyId}/chat-endpoints`) return Response.json([]);
    if (path === `/api/companies/${rightTaskCompanyId}/skills`) return Response.json([]);
    if (path === `/api/companies/${rightTaskCompanyId}/routines`) return Response.json([]);
    if (path.startsWith(`/api/companies/${rightTaskCompanyId}/email/tasks/`)) return Response.json(null);
    if (path.match(/^\/api\/agents\/[^/]+\/runtime-state$/)) return Response.json(null);
    if (path === `/api/companies/${rightTaskCompanyId}/dashboard`) return Response.json(storybookDashboardSummary);
    if (path === `/api/companies/${rightTaskCompanyId}/sidebar-badges`) return Response.json(storybookSidebarBadges);

    // Attachment content
    const attachmentContentMatch = path.match(/^\/api\/attachments\/([^/]+)\/content$/);
    if (attachmentContentMatch) {
      const text = state.attachmentTextById.get(attachmentContentMatch[1]!);
      if (text !== undefined) {
        return new Response(text, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    // Issue routes
    const issueMatch = path.match(/^\/api\/issues\/([^/]+)(?:\/(.*))?$/);
    if (issueMatch) {
      const task = findTask(state, issueMatch[1]!);
      if (!task) return Response.json({ error: "Not found" }, { status: 404 });
      const sub = issueMatch[2] ?? "";

      if (!sub) {
        if (method === "PATCH") {
          const patch = parseBody();
          Object.assign(task, patch, { updatedAt: new Date() });
        }
        return Response.json(task);
      }

      if (sub === "read") return Response.json({ ok: true });

      if (sub === "chat-bootstrap") {
        const comments = state.commentsByIssueId.get(task.id) ?? [];
        return Response.json({
          issue: task,
          recentComments: {
            comments,
            hasMore: false,
            oldestCommentId: comments[0]?.id ?? null,
            latestCommentId: comments.at(-1)?.id ?? null,
          },
          interactions: [],
          attachments: state.attachmentsByIssueId.get(task.id) ?? [],
          workProducts: [],
          liveRuns: [],
          linkedRuns: { runs: [], hasEarlierRuns: false, earlierRun: null },
          commentInputFacts: [],
        });
      }

      if (sub === "comments") {
        const list = state.commentsByIssueId.get(task.id) ?? [];
        if (method === "POST") {
          const body = parseBody();
          const created: IssueComment = {
            id: `comment-${task.id}-${list.length + 1}-${Date.now()}`,
            companyId: rightTaskCompanyId,
            issueId: task.id,
            authorType: "user",
            authorAgentId: null,
            authorUserId: rightTaskUserId,
            body: String(body.body ?? ""),
            presentation: null,
            metadata: null,
            clientRequestId: typeof body.clientRequestId === "string" ? body.clientRequestId : undefined,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          list.push(created);
          state.commentsByIssueId.set(task.id, list);
          return Response.json(created, { status: 201 });
        }
        return Response.json(list);
      }

      if (sub === "comments/recent") {
        const list = state.commentsByIssueId.get(task.id) ?? [];
        return Response.json({
          comments: list,
          hasMore: false,
          oldestCommentId: list[0]?.id ?? null,
          latestCommentId: list.at(-1)?.id ?? null,
        });
      }

      if (sub === "documents") {
        return Response.json(state.documentsByIssueId.get(task.id) ?? []);
      }

      const docRevMatch = sub.match(/^documents\/([^/]+)\/revisions$/);
      if (docRevMatch) {
        const docs = state.documentsByIssueId.get(task.id) ?? [];
        const doc = docs.find((d) => d.key === decodeURIComponent(docRevMatch[1]!));
        if (!doc) return Response.json([]);
        const revisions: DocumentRevision[] = [
          {
            id: doc.latestRevisionId ?? `${doc.id}-rev-1`,
            companyId: doc.companyId,
            documentId: doc.id,
            issueId: doc.issueId,
            key: doc.key,
            revisionNumber: doc.latestRevisionNumber,
            title: doc.title,
            format: doc.format,
            body: doc.body,
            changeSummary: "Initial draft",
            createdByAgentId: doc.createdByAgentId,
            createdByUserId: doc.createdByUserId,
            createdAt: doc.createdAt,
          },
        ];
        return Response.json(revisions);
      }

      const docAnnMatch = sub.match(/^documents\/([^/]+)\/annotations$/);
      if (docAnnMatch) {
        return Response.json([]);
      }

      const docMatch = sub.match(/^documents\/([^/]+)$/);
      if (docMatch) {
        const key = decodeURIComponent(docMatch[1]!);
        const docs = state.documentsByIssueId.get(task.id) ?? [];
        const doc = docs.find((d) => d.key === key);
        if (!doc) {
          if (key === "plan") return Response.json(null);
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        return Response.json(doc);
      }

      if (sub === "attachments") {
        return Response.json(state.attachmentsByIssueId.get(task.id) ?? []);
      }

      if (sub === "file-resources/list") {
        const entry = state.filesByIssueId.get(task.id);
        return Response.json(
          entry?.list ?? {
            kind: "workspace_file_list",
            state: "unavailable",
            unavailableReason: "no_workspace",
            workspace: null,
            query: { workspace: "auto", mode: "all", path: null, q: null, limit: 50, offset: 0 },
            items: [],
            scannedCount: 0,
            truncated: false,
          },
        );
      }

      if (sub === "file-resources/resolve") {
        const filePath = url.searchParams.get("path") ?? "";
        const content = state.filesByIssueId.get(task.id)?.contents[filePath];
        if (!content) return Response.json({ error: "Not found" }, { status: 404 });
        return Response.json(content.resource);
      }

      if (sub === "file-resources/content") {
        const filePath = url.searchParams.get("path") ?? "";
        const content = state.filesByIssueId.get(task.id)?.contents[filePath];
        if (!content) return Response.json({ error: "Not found" }, { status: 404 });
        return Response.json(content);
      }

      if (sub === "file-resources/availability") {
        const body = parseBody();
        const queries = Array.isArray(body.queries) ? (body.queries as Array<{ path: string }>) : [];
        const contents = state.filesByIssueId.get(task.id)?.contents ?? {};
        return Response.json({
          results: queries.map((q) => ({
            path: q.path,
            available: Boolean(contents[q.path]),
          })),
        });
      }

      if (sub === "runs") {
        return Response.json([]);
      }
      if (sub === "live-runs" || sub === "interactions" || sub === "activity" || sub === "work-products" || sub === "browsers" || sub === "approvals" || sub === "accepted-plan-decompositions" || sub === "created-tasks" || sub === "feedback-votes" || sub === "external-objects" || sub === "tree-holds") {
        return Response.json([]);
      }
      if (sub === "active-run" || sub === "runner-goal" || sub === "chat-binding" || sub === "context-usage") {
        return Response.json(null);
      }
      if (sub === "queued-comments") {
        return Response.json({
          issueId: task.id,
          queueId: null,
          state: null,
          targetRunId: null,
          revision: "0",
          entries: [],
        });
      }
      if (sub === "tree-control/state") {
        return Response.json({ activePauseHold: null });
      }
      if (sub === "read-state") {
        return Response.json({ unread: false });
      }
    }

    return previous(input, init);
  };

  return () => {
    window.fetch = previous;
  };
}
