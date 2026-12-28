import { useMemo, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type { Issue, IssueComment } from "@paperclipai/shared";
import { CommentThread } from "@/components/CommentThread";
import { IssueProperties } from "@/components/IssueProperties";
import type { KvLabelMutationPayload } from "@/components/issue-properties";
import { MarkdownBody } from "@/components/MarkdownBody";
import { SchemaBlockCard } from "@/components/SchemaBlockCard";
import { Badge } from "@/components/ui/badge";
import { StatusIcon } from "@/components/StatusIcon";
import { queryKeys } from "@/lib/queryKeys";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import {
  storybookAgentMap,
  storybookAgents,
  storybookIssueLabels,
  storybookIssues,
  storybookProjects,
} from "../../fixtures/paperclipData";

const STORY_COMPANY_ID = "company-storybook";
const FIXED_LEASE_NOW_MS = new Date("2026-12-01T15:00:00.000Z").getTime();
const ACTIVE_LEASE_EXPIRES_AT = new Date(FIXED_LEASE_NOW_MS + 14 * 60_000).toISOString();
const EXPIRED_LEASE_AT = new Date(FIXED_LEASE_NOW_MS - 8 * 60_000).toISOString();

const baseTemplateIssue = storybookIssues[0]!;
const defaultProject = storybookProjects[0]!;
const workerAgent = storybookAgents[0]!;

function seedStaticQuery<T>(
  queryClient: ReturnType<typeof useQueryClient>,
  key: readonly unknown[],
  value: T,
) {
  queryClient.setQueryDefaults(key, {
    queryFn: async () => value,
    staleTime: Infinity,
  });
  queryClient.setQueryData(key, value);
}

function seedIssueSupportQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  issue: Issue,
  comments: IssueComment[] = [],
) {
  seedStaticQuery(queryClient, queryKeys.issues.detail(issue.id), issue);
  seedStaticQuery(queryClient, queryKeys.issues.documents(issue.id), []);
  seedStaticQuery(queryClient, queryKeys.issues.document(issue.id, "plan"), null);
  seedStaticQuery(queryClient, queryKeys.issues.acceptedPlanDecompositions(issue.id), []);
  seedStaticQuery(queryClient, queryKeys.issues.attachments(issue.id), []);
  seedStaticQuery(queryClient, queryKeys.issues.workProducts(issue.id), []);
  seedStaticQuery(queryClient, queryKeys.issues.workProductPullRequestRefresh(issue.id), []);
  seedStaticQuery(queryClient, queryKeys.issues.allRecoveryActions(issue.id), []);
  seedStaticQuery(queryClient, queryKeys.issues.comments(issue.id), {
    pages: [comments],
    pageParams: [null],
  });
  seedStaticQuery(queryClient, queryKeys.issues.labels(STORY_COMPANY_ID), storybookIssueLabels);
  seedStaticQuery(queryClient, queryKeys.agents.list(STORY_COMPANY_ID), storybookAgents);
  seedStaticQuery(queryClient, queryKeys.projects.list(STORY_COMPANY_ID), storybookProjects);
  seedStaticQuery(queryClient, queryKeys.access.companyUserDirectory(STORY_COMPANY_ID), {
    users: [
      {
        principalId: "user-ada",
        status: "active",
        user: {
          id: "user-ada",
          email: "ada@paperclip.local",
          name: "Ada",
          image: null,
        },
      },
      {
        principalId: "user-julian",
        status: "active",
        user: {
          id: "user-julian",
          email: "julian@paperclip.local",
          name: "julian",
          image: null,
        },
      },
    ],
  });
}

function applyStoryKvMutation(
  current: Record<string, string>,
  payload: KvLabelMutationPayload,
): Record<string, string> {
  const next = { ...current };
  for (const key of payload.delete ?? []) {
    delete next[key];
  }
  for (const [key, value] of Object.entries(payload.set ?? {})) {
    next[key] = value;
  }
  return next;
}

function makeStoryIssue(overrides: Partial<Issue>): Issue {
  return {
    ...baseTemplateIssue,
    id: "issue-structured-story",
    companyId: STORY_COMPANY_ID,
    identifier: "PAP-408",
    issueNumber: 408,
    projectId: defaultProject.id,
    project: defaultProject,
    assigneeAgentId: null,
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: "user-ada",
    createdByProfile: "lead",
    status: "in_progress",
    displayStatus: "in_progress",
    priority: "high",
    workMode: "standard",
    reviewPolicy: null,
    labels: [storybookIssueLabels[0]!],
    labelIds: [storybookIssueLabels[0]!.id],
    blockedBy: [],
    blocks: [],
    ancestors: [],
    requestDepth: 0,
    createdAt: new Date("2026-12-01T14:20:00.000Z"),
    updatedAt: new Date("2026-12-01T14:56:00.000Z"),
    ...overrides,
  };
}

function ChannelTaskPropertiesActiveLeaseScene() {
  const queryClient = useQueryClient();
  const [issue, setIssue] = useState<Issue>(() =>
    makeStoryIssue({
      id: "issue-channel-active-lease",
      identifier: "PAP-412",
      title: "Fix session cookie SameSite attribute on token refresh",
      scope: "channel",
      channelId: "channel-build-auth",
      channelPath: "build/auth",
      assigneeAgentId: workerAgent.id,
      createdByUserId: "user-ada",
      createdByProfile: "lead",
      kvLabels: {
        role: "worker",
        env: "staging",
        step: "fix",
      },
      resultSchemaRef: "test-report@1",
      claimEpoch: 2,
      claimAttemptCount: 1,
      claimHolderProfile: "worker-1",
      claimLeasedAt: new Date(FIXED_LEASE_NOW_MS - 60_000).toISOString(),
      claimLeaseExpiresAt: ACTIVE_LEASE_EXPIRES_AT,
    }),
  );

  seedIssueSupportQueries(queryClient, issue);

  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div className="mx-auto flex max-w-4xl flex-col gap-6 md:flex-row md:items-start">
        <div className="w-80 shrink-0 rounded-md border border-border bg-card p-4">
          <IssueProperties
            issue={issue}
            onUpdate={(patch) => setIssue((prev) => ({ ...prev, ...(patch as Partial<Issue>) }))}
            sidePanelContentOnly
            contextUsage={null}
            leaseNowMs={FIXED_LEASE_NOW_MS}
            onUpdateKvLabels={(payload) => {
              const nextLabels = applyStoryKvMutation(issue.kvLabels ?? {}, payload);
              setIssue((prev) => ({ ...prev, kvLabels: nextLabels }));
              return { kvLabels: nextLabels };
            }}
          />
        </div>

        <div className="min-w-0 flex-1 space-y-3 rounded-md border border-border bg-muted/20 p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-mono text-xs text-muted-foreground">{issue.identifier}</div>
              <h2 className="text-base font-semibold text-foreground">{issue.title}</h2>
            </div>
            <Badge variant="outline" className="font-mono text-xs">
              #build/auth
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            Click any <code className="font-mono">key=value</code> pill in the properties panel to edit its value, click <code className="font-mono">×</code> to remove, or click <code className="font-mono">+ Add</code> to append a new key-value via CAS mutation.
          </p>
          <div className="rounded-sm border border-border bg-background p-3">
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">
              Live key-values state
            </div>
            <pre className="font-mono text-xs text-foreground">
              {JSON.stringify(issue.kvLabels ?? {}, null, 2)}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}

function ExpiredLeasePropertiesScene() {
  const queryClient = useQueryClient();
  const [expiredIssue, setExpiredIssue] = useState<Issue>(() =>
    makeStoryIssue({
      id: "issue-expired-lease",
      identifier: "PAP-419",
      title: "Audit stale OAuth refresh grants in worker pool",
      status: "todo",
      displayStatus: "todo",
      scope: "agent",
      channelId: null,
      channelPath: null,
      createdByUserId: "local-board",
      createdByProfile: "triage-bot",
      kvLabels: {
        pool: "sec-audit",
        retry_policy: "requeue",
      },
      resultSchemaRef: "finding@1",
      claimEpoch: 3,
      claimAttemptCount: 3,
      claimHolderProfile: "scanner-2",
      claimLeasedAt: new Date(FIXED_LEASE_NOW_MS - 23 * 60_000).toISOString(),
      claimLeaseExpiresAt: EXPIRED_LEASE_AT,
    }),
  );

  const [standardIssue, setStandardIssue] = useState<Issue>(() =>
    makeStoryIssue({
      id: "issue-standard-unset",
      identifier: "PAP-420",
      title: "Standard board task with unset channel, key-values, lease, and schema",
      status: "todo",
      displayStatus: "todo",
      scope: "board",
      channelId: null,
      channelPath: null,
      createdByUserId: "user-ada",
      createdByProfile: null,
      kvLabels: {},
      resultSchemaRef: null,
      claimEpoch: 0,
      claimAttemptCount: 0,
      claimHolderProfile: null,
      claimHolderAgentId: null,
      claimHolderUserId: null,
      claimLeasedAt: null,
      claimLeaseExpiresAt: null,
    }),
  );

  seedIssueSupportQueries(queryClient, expiredIssue);
  seedIssueSupportQueries(queryClient, standardIssue);

  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 md:grid-cols-2 md:items-start">
        <div className="space-y-3">
          <div className="rounded-md border border-border bg-muted/20 p-3">
            <div className="font-mono text-xs text-muted-foreground">{expiredIssue.identifier}</div>
            <h2 className="text-sm font-semibold text-foreground">{expiredIssue.title}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Expired claim lease (<code className="font-mono">attempt 3</code>), read-only key-values, <code className="font-mono">finding@1</code> result schema, and profile attribution (<code className="font-mono">triage-bot (profile)</code>) — <code className="font-mono">Channel</code> is omitted because <code className="font-mono">channelPath</code> is unset.
            </p>
          </div>
          <div className="w-80 rounded-md border border-border bg-card p-4">
            <IssueProperties
              issue={expiredIssue}
              onUpdate={(patch) =>
                setExpiredIssue((prev) => ({ ...prev, ...(patch as Partial<Issue>) }))
              }
              sidePanelContentOnly
              contextUsage={null}
              leaseNowMs={FIXED_LEASE_NOW_MS}
              canEditKvLabels={false}
            />
          </div>
        </div>

        <div className="space-y-3">
          <div className="rounded-md border border-border bg-muted/20 p-3">
            <div className="font-mono text-xs text-muted-foreground">{standardIssue.identifier}</div>
            <h2 className="text-sm font-semibold text-foreground">{standardIssue.title}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              When <code className="font-mono">Channel</code>, <code className="font-mono">Key-values</code>, <code className="font-mono">Lease</code>, and <code className="font-mono">Result schema</code> are unset, none of those rows appear in the properties panel.
            </p>
          </div>
          <div className="w-80 rounded-md border border-border bg-card p-4">
            <IssueProperties
              issue={standardIssue}
              onUpdate={(patch) =>
                setStandardIssue((prev) => ({ ...prev, ...(patch as Partial<Issue>) }))
              }
              sidePanelContentOnly
              contextUsage={null}
              leaseNowMs={FIXED_LEASE_NOW_MS}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

const SCHEMA_GALLERY_MARKDOWN = `### Security finding (\`finding@1\`)

\`\`\`json schema=finding@1
{
  "severity": "high",
  "category": "auth-cookie",
  "title": "Refresh cookie omits SameSite=Lax on subdomain rotation",
  "path": "server/src/routes/auth-refresh.ts",
  "line": 142,
  "summary": "Cross-site POST redirects can replay the pre-rotation refresh cookie during the 30-second grace window.",
  "recommendation": "Set SameSite=Lax and HttpOnly=true on both primary and fallback refresh cookies."
}
\`\`\`

### Test execution summary (\`test-report@1\`)

\`\`\`json schema=test-report@1
{
  "passed": false,
  "total": 48,
  "passedCount": 46,
  "failed": 1,
  "skipped": 1,
  "durationMs": 2840,
  "command": "pnpm --filter @paperclipai/server test auth-refresh",
  "failures": [
    {
      "name": "rotates refresh token with SameSite=Lax on subdomain",
      "message": "Expected Set-Cookie header to include SameSite=Lax"
    }
  ]
}
\`\`\`
`;

const GIT_AND_PR_GALLERY_MARKDOWN = `### Commit receipt (\`git-commit@1\`)

\`\`\`json schema=git-commit@1
{
  "sha": "9f3c2a184b7e6d051a22c98e41f0b3d7a6c5e812",
  "branch": "fix/refresh-cookie-samesite",
  "repo": "paperclipai/paperclip",
  "message": "fix(auth): enforce SameSite=Lax on rotated refresh cookies",
  "filesChanged": 3,
  "insertions": 44,
  "deletions": 9
}
\`\`\`

### Pull request receipt (\`pull-request@1\`)

\`\`\`json schema=pull-request@1
{
  "number": 23341,
  "state": "open",
  "repo": "paperclipai/paperclip",
  "title": "fix(auth): enforce SameSite=Lax on rotated refresh cookies",
  "head": "fix/refresh-cookie-samesite",
  "base": "master",
  "url": "https://github.com/paperclipai/paperclip/pull/23341"
}
\`\`\`
`;

function BuiltInAndCustomSchemaBlocksScene() {
  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div className="mx-auto max-w-6xl space-y-6">
        <div>
          <div className="font-mono text-xs uppercase tracking-wide text-muted-foreground">
            Structured Schema Blocks
          </div>
          <h1 className="mt-1 text-xl font-semibold text-foreground">
            Built-in and custom schema=&lt;name&gt;@&lt;version&gt; cards
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Rendered directly through production <code className="font-mono text-xs">MarkdownBody</code> fences and <code className="font-mono text-xs">SchemaBlockCard</code> with interactive Structured / JSON inspection.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="rounded-md border border-border bg-card p-4">
            <MarkdownBody>{SCHEMA_GALLERY_MARKDOWN}</MarkdownBody>
          </div>

          <div className="space-y-4 rounded-md border border-border bg-card p-4">
            <MarkdownBody>{GIT_AND_PR_GALLERY_MARKDOWN}</MarkdownBody>
            <div className="pt-1">
              <MarkdownBody>{"### Custom company schema (`deploy-receipt@2`)"}</MarkdownBody>
              <SchemaBlockCard
                block={{
                  schema: "deploy-receipt",
                  version: 2,
                  data: {
                    environment: "staging-us-east-1",
                    releaseTag: "v2026.1201.4",
                    healthy: true,
                    canaryWeightPercent: 100,
                    verifiedEndpoints: [
                      "https://staging.paperclip.ing/api/health",
                      "https://staging.paperclip.ing/api/auth/get-session",
                    ],
                    metrics: {
                      p95LatencyMs: 38,
                      errorRate: 0,
                      migratedTables: 2,
                    },
                  },
                }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const END_TO_END_DESCRIPTION = `Investigate refresh-cookie rotation on \`#build/auth\` and attach a passing \`test-report@1\` block before closing the task.

- Verify \`SameSite=Lax\` and \`HttpOnly\` flags on token rotation
- Run the focused \`auth-refresh\` Vitest suite`;

function ChannelTaskThreadEndToEndScene() {
  const queryClient = useQueryClient();
  const userLabelMap = useMemo(
    () =>
      new Map<string, string>([
        ["user-ada", "Ada"],
        ["user-julian", "julian"],
      ]),
    [],
  );

  const [comments, setComments] = useState<IssueComment[]>(() => [
    {
      id: "comment-channel-1",
      companyId: STORY_COMPANY_ID,
      issueId: "issue-channel-e2e",
      authorType: "user",
      authorAgentId: null,
      authorUserId: "user-julian",
      actorProfile: "claude",
      kvLabels: {
        phase: "triage",
        severity: "high",
      } as Record<string, string>,
      body: `Isolated the cookie flag mismatch during subdomain token refresh:

\`\`\`json schema=finding@1
{
  "severity": "high",
  "title": "Fallback refresh cookie omits SameSite=Lax",
  "path": "server/src/routes/auth-refresh.ts",
  "line": 142,
  "recommendation": "Apply SHARED_REFRESH_COOKIE_OPTIONS to both setCookie calls."
}
\`\`\``,
      presentation: null,
      metadata: null,
      createdAt: new Date("2026-12-01T14:32:00.000Z"),
      updatedAt: new Date("2026-12-01T14:32:00.000Z"),
    },
    {
      id: "comment-channel-2",
      companyId: STORY_COMPANY_ID,
      issueId: "issue-channel-e2e",
      authorType: "user",
      authorAgentId: null,
      authorUserId: "local-board",
      actorProfile: "ci-bot",
      kvLabels: {
        status: "fixed",
        suite: "auth",
      } as Record<string, string>,
      body: `Patched \`auth-refresh.ts\` and verified the full auth-refresh suite:

\`\`\`json schema=test-report@1
{
  "passed": true,
  "total": 48,
  "failed": 0,
  "skipped": 0,
  "durationMs": 1920,
  "command": "pnpm --filter @paperclipai/server test auth-refresh",
  "summary": "All 48 assertions passed with SameSite=Lax enforced."
}
\`\`\``,
      presentation: null,
      metadata: null,
      createdAt: new Date("2026-12-01T14:48:00.000Z"),
      updatedAt: new Date("2026-12-01T14:48:00.000Z"),
    },
  ]);

  const [issue, setIssue] = useState<Issue>(() =>
    makeStoryIssue({
      id: "issue-channel-e2e",
      identifier: "PAP-424",
      title: "Harden refresh cookie flags across #build/auth worker pipeline",
      description: END_TO_END_DESCRIPTION,
      status: "in_review",
      displayStatus: "in_review",
      scope: "channel",
      channelId: "channel-build-auth",
      channelPath: "build/auth",
      createdByUserId: "user-ada",
      createdByProfile: "lead",
      kvLabels: {
        role: "scanner",
        env: "staging",
        status: "verified",
      },
      resultSchemaRef: "test-report@1",
      claimEpoch: 1,
      claimAttemptCount: 1,
      claimHolderProfile: "scanner-1",
      claimLeasedAt: new Date(FIXED_LEASE_NOW_MS - 3 * 60_000).toISOString(),
      claimLeaseExpiresAt: ACTIVE_LEASE_EXPIRES_AT,
    }),
  );

  seedIssueSupportQueries(queryClient, issue, comments);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex max-w-6xl flex-col lg:flex-row">
        <main className="min-w-0 flex-1 space-y-5 p-6">
          <header className="space-y-2 border-b border-border pb-4">
            <div className="flex flex-wrap items-center gap-2">
              <StatusIcon {...taskStatusIconProps(issue)} />
              <span className="font-mono text-xs text-muted-foreground">{issue.identifier}</span>
              <Badge variant="outline" className="font-mono text-xs font-normal">
                #build/auth
              </Badge>
              <span className="text-xs text-muted-foreground">
                Created by <span className="font-mono text-foreground">lead</span> via Ada
              </span>
            </div>
            <h1 className="text-xl font-bold text-foreground">{issue.title}</h1>
          </header>

          <section className="rounded-md border border-border bg-card p-4">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Description
            </div>
            <MarkdownBody className="text-sm">{issue.description ?? ""}</MarkdownBody>
          </section>

          <CommentThread
            comments={comments}
            agentMap={storybookAgentMap}
            userLabelMap={userLabelMap}
            currentUserId="user-ada"
            companyId={STORY_COMPANY_ID}
            projectId={defaultProject.id}
            issueStatus={issue.status}
            onAdd={async (body) => {
              const now = new Date();
              setComments((prev) => [
                ...prev,
                {
                  id: `comment-channel-${prev.length + 1}`,
                  companyId: STORY_COMPANY_ID,
                  issueId: issue.id,
                  authorType: "user",
                  authorAgentId: null,
                  authorUserId: "user-ada",
                  body,
                  presentation: null,
                  metadata: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ]);
            }}
          />
        </main>

        <aside className="w-full shrink-0 border-t border-border bg-card/40 p-5 lg:w-80 lg:border-l lg:border-t-0">
          <IssueProperties
            issue={issue}
            onUpdate={(patch) => setIssue((prev) => ({ ...prev, ...(patch as Partial<Issue>) }))}
            sidePanelContentOnly
            contextUsage={null}
            leaseNowMs={FIXED_LEASE_NOW_MS}
            onUpdateKvLabels={(payload) => {
              const nextLabels = applyStoryKvMutation(issue.kvLabels ?? {}, payload);
              setIssue((prev) => ({ ...prev, kvLabels: nextLabels }));
              return { kvLabels: nextLabels };
            }}
          />
        </aside>
      </div>
    </div>
  );
}

const meta = {
  id: "tasks-channels-leases-and-schemas",
  title: "Tasks and conversations/Task creation and lifecycle/Channels, leases, and schemas",
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["tasks/properties", "tasks/discussion"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Demonstrates channel provenance, key-values editing, claim lease indicators, result schema badges, profile attribution, and structured schema=<name>@<ver> block cards on existing task surfaces.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const ChannelTaskPropertiesActiveLease: Story = {
  render: () => <ChannelTaskPropertiesActiveLeaseScene />,
};

export const ExpiredLeaseProperties: Story = {
  render: () => <ExpiredLeasePropertiesScene />,
};

export const BuiltInAndCustomSchemaBlocks: Story = {
  render: () => <BuiltInAndCustomSchemaBlocksScene />,
};

export const ChannelTaskThreadEndToEnd: Story = {
  render: () => <ChannelTaskThreadEndToEndScene />,
};
