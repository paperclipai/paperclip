import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  callRoutineTool,
  INSTALLABLE_ROUTINES_DISABLED_CODE,
  ROUTINE_TEMPLATE_TOOL_NAMES,
} from "../services/routine-tools.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import {
  explainFastPathWarmSessionAttach,
  loadWarmNativeCheckpoint,
  matchesRemoteWarmExecution,
  nativeSessionCheckpointPath,
  nativeSessionConfigDigest,
  persistWarmNativeCheckpoint,
  recordedToolContractFingerprintFromProfile,
} from "../services/native-runtime/native-session-executor.js";
import {
  buildNativeExecutionWithCheckpoint,
  nativeToolContractFingerprintForTarget,
  rebindNativeSessionCheckpoint,
  resolveValidLockedToolContractFingerprint,
} from "../services/native-runtime/native-session-resume.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import type { NativeExecutionInput, PersistedNativeSession } from "../vendor/paperclip-runner/index.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const ISSUE = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const PROJECT = "44444444-4444-4444-8444-444444444444";
const ROUTINE = "55555555-5555-4555-8555-555555555555";
const RUN = "66666666-6666-4666-8666-666666666666";

function templateSummary(overrides: Record<string, unknown> = {}) {
  return {
    key: "paperclipai/routines/hourly-pr-followup",
    slug: "hourly-pr-followup",
    name: "Hourly PR Follow-up",
    tagline: "Keep open pull requests moving through reviews and CI.",
    category: "engineering",
    icon: "git-pull-request",
    tags: ["github", "pull-requests", "ci"],
    recommendedRole: "engineer",
    defaultSchedule: { frequency: "hourly", minute: 0 },
    defaultCadenceLabel: "Every hour",
    estimatedReadMinutes: 2,
    requiredConnections: ["github"],
    optionalConnections: ["slack"],
    recommendedSkills: ["paperclipai/paperclip/pr-gardening"],
    setupFieldsCount: 2,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [{ service: "github", required: true, status: "connected", accountLabel: "octocat", connectionId: "conn-1" }],
    suggestedAgent: { id: AGENT, name: "Engineer", reason: "Matches recommended role engineer" },
    hasSampleOutput: true,
    contentHash: "abc123",
    ...overrides,
  };
}

function templateDetail(overrides: Record<string, unknown> = {}) {
  return {
    ...templateSummary(),
    instructions: "Check open PRs for {{github_author}} and follow {{merge_mode}}.",
    rawMarkdown: "---\nname: Hourly PR Follow-up\n---\nBody",
    sampleOutput: "## PR Follow-up\n- Checked 2 PRs",
    setupFields: [
      { key: "github_author", label: "GitHub handle", type: "text", required: true, autoFillValue: "octocat" },
      {
        key: "merge_mode",
        label: "Merge mode",
        type: "select",
        default: "ask",
        options: [
          { value: "ask", label: "Ask first" },
          { value: "auto", label: "Auto-merge low risk" },
        ],
      },
    ],
    defaultPolicies: {
      priority: "medium",
      concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed",
      activityGatePolicy: "recent_activity",
    },
    ...overrides,
  };
}

class Reply {
  constructor(
    readonly body: unknown,
    readonly status = 200,
    readonly headers: Record<string, string> = {},
  ) {}
}

function fakeApi(routes: Record<string, unknown | (() => unknown)>) {
  const calls: Array<{ method: string; path: string; body?: unknown; headers: Record<string, string> }> = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url).replace("http://paperclip.test/api", "");
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    calls.push({
      method,
      path,
      headers,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    const route = routes[`${method} ${path}`] ?? routes[path];
    if (route === undefined) throw new Error(`unexpected request ${method} ${path}`);
    const value = typeof route === "function" ? (route as () => unknown)() : route;
    const reply = value instanceof Reply ? value : new Reply(value);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  }) as typeof fetch;
  return { calls, fetcher };
}

const base = {
  apiUrl: "http://paperclip.test/api",
  token: "agent-token",
  companyId: COMPANY,
  issueId: ISSUE,
  runId: RUN,
  companyPrefix: "PAP",
};

describe("routine template native tools", () => {
  it("search_routine_templates forwards filters, slices by limit, and attaches routine hrefs", async () => {
    const query = new URLSearchParams({
      q: "pr",
      category: "engineering",
      connection: "github",
      role: "engineer",
    });
    const api = fakeApi({
      [`GET /companies/${COMPANY}/routine-templates?${query}`]: [
        templateSummary({
          alreadyInstalled: true,
          installedRoutines: [{ id: ROUTINE, title: "Hourly PR Follow-up", status: "active" }],
        }),
        templateSummary({
          key: "paperclipai/routines/daily-staging-qa-smoke",
          slug: "daily-staging-qa-smoke",
          name: "Daily Staging QA Smoke",
        }),
      ],
    });

    const result = await callRoutineTool(
      {
        ...base,
        name: "search_routine_templates",
        arguments: { query: "pr", category: "engineering", connection: "github", role: "engineer", limit: 1 },
      },
      api.fetcher,
    );

    expect(result).toMatchObject({
      total: 2,
      truncated: true,
      templates: [
        {
          key: "paperclipai/routines/hourly-pr-followup",
          slug: "hourly-pr-followup",
          alreadyInstalled: true,
          installedRoutines: [{ id: ROUTINE, title: "Hourly PR Follow-up", status: "active", href: `/PAP/routines/${ROUTINE}` }],
          suggestedAgent: { id: AGENT, name: "Engineer" },
        },
      ],
    });
  });

  it("search_routine_templates validates category, limit bounds, and unknown fields", async () => {
    const api = fakeApi({});
    await expect(
      callRoutineTool({ ...base, name: "search_routine_templates", arguments: { category: "invalid" } }, api.fetcher),
    ).rejects.toThrow();
    await expect(
      callRoutineTool({ ...base, name: "search_routine_templates", arguments: { limit: 26 } }, api.fetcher),
    ).rejects.toThrow();
    await expect(
      callRoutineTool({ ...base, name: "search_routine_templates", arguments: { extra: true } }, api.fetcher),
    ).rejects.toThrow();
  });

  it("get_routine_template URL-encodes catalog keys, omits rawMarkdown, and formats installed hrefs", async () => {
    const ref = "paperclipai/routines/hourly-pr-followup";
    const api = fakeApi({
      [`GET /companies/${COMPANY}/routine-templates/${encodeURIComponent(ref)}`]: templateDetail({
        alreadyInstalled: true,
        installedRoutines: [{ id: ROUTINE, title: "Hourly PR Follow-up", status: "active" }],
      }),
    });

    const result = await callRoutineTool(
      { ...base, name: "get_routine_template", arguments: { templateRef: ref } },
      api.fetcher,
    ) as Record<string, unknown>;

    expect(result).toMatchObject({
      key: ref,
      slug: "hourly-pr-followup",
      instructions: expect.stringContaining("{{github_author}}"),
      sampleOutput: expect.stringContaining("Checked 2 PRs"),
      installedRoutines: [{ id: ROUTINE, href: `/PAP/routines/${ROUTINE}` }],
    });
    expect(result).not.toHaveProperty("rawMarkdown");
  });

  it("create_routine_template posts a custom directory template and returns directory href", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/routine-templates`]: templateDetail({
        key: "company/weekly-release-digest",
        slug: "weekly-release-digest",
        name: "Weekly Release Digest",
        tagline: "Summarizes merged PRs every Friday.",
        category: "engineering",
        icon: "file-text",
        defaultSchedule: { frequency: "weekly", dayOfWeek: "friday", hour: 9, minute: 0 },
        defaultCadenceLabel: "Every Friday at 9:00 AM",
        creator: { kind: "agent", id: AGENT, name: "Engineer", avatarUrl: null, icon: "code" },
      }),
    });

    const result = await callRoutineTool(
      {
        ...base,
        name: "create_routine_template",
        arguments: {
          name: "Weekly Release Digest",
          tagline: "Summarizes merged PRs every Friday.",
          instructions: "Review merged PRs from the past week.",
          category: "engineering",
          icon: "file-text",
          defaultSchedule: { frequency: "weekly", dayOfWeek: "friday", hour: 9, minute: 0 },
        },
      },
      api.fetcher,
    );

    expect(api.calls[0]).toMatchObject({
      method: "POST",
      path: `/companies/${COMPANY}/routine-templates`,
      headers: { "x-paperclip-run-id": RUN },
      body: expect.objectContaining({
        name: "Weekly Release Digest",
        tagline: "Summarizes merged PRs every Friday.",
        instructions: "Review merged PRs from the past week.",
      }),
    });
    expect(result).toMatchObject({
      key: "company/weekly-release-digest",
      slug: "weekly-release-digest",
      name: "Weekly Release Digest",
      creator: { kind: "agent", id: AGENT, name: "Engineer" },
      href: "/PAP/routines/directory?template=weekly-release-digest",
    });
  });

  it("recommend_routine_template posts to active issue by default, supports taskId override, and forwards X-Paperclip-Run-Id", async () => {
    const offerResponse = {
      interaction: {
        id: "interaction-1",
        issueId: ISSUE,
        status: "pending",
        payload: {
          templateKey: "paperclipai/routines/hourly-pr-followup",
          templateSlug: "hourly-pr-followup",
          recommendedTitle: "My PR Follow-up",
          cadenceLabel: "Every hour",
          timezone: "America/Los_Angeles",
        },
      },
    };
    const api = fakeApi({
      [`POST /issues/${ISSUE}/routine-template-offers`]: offerResponse,
      [`POST /issues/PAP-42/routine-template-offers`]: {
        ...offerResponse,
        interaction: { ...offerResponse.interaction, id: "interaction-2", issueId: "issue-pap-42" },
      },
    });

    const activeResult = await callRoutineTool(
      {
        ...base,
        name: "recommend_routine_template",
        arguments: {
          templateRef: "hourly-pr-followup",
          reason: "Automates your hourly PR follow-ups.",
          title: "My PR Follow-up",
          assigneeAgentId: AGENT,
          projectId: PROJECT,
          schedule: { frequency: "hourly", minute: 15 },
          timezone: "America/Los_Angeles",
          setupValues: { github_author: "octocat", merge_mode: "ask" },
          customizedInstructions: "Check open PRs every hour.",
          idempotencyKey: "rec-1",
        },
      },
      api.fetcher,
    );

    expect(api.calls[0]).toMatchObject({
      method: "POST",
      path: `/issues/${ISSUE}/routine-template-offers`,
      headers: { "x-paperclip-run-id": RUN },
      body: {
        templateRef: "hourly-pr-followup",
        reason: "Automates your hourly PR follow-ups.",
        title: "My PR Follow-up",
        assigneeAgentId: AGENT,
        projectId: PROJECT,
        schedule: { frequency: "hourly", minute: 15 },
        timezone: "America/Los_Angeles",
        setupValues: { github_author: "octocat", merge_mode: "ask" },
        customizedInstructions: "Check open PRs every hour.",
        idempotencyKey: "rec-1",
      },
    });
    expect(activeResult).toMatchObject({
      interactionId: "interaction-1",
      issueId: ISSUE,
      status: "pending",
      templateSlug: "hourly-pr-followup",
      recommendedTitle: "My PR Follow-up",
      cadenceLabel: "Every hour",
      timezone: "America/Los_Angeles",
    });

    const overrideResult = await callRoutineTool(
      {
        ...base,
        name: "recommend_routine_template",
        arguments: {
          templateRef: "hourly-pr-followup",
          reason: "Automates PR checks on this task.",
          taskId: "PAP-42",
          idempotencyKey: "rec-2",
        },
      },
      api.fetcher,
    );
    expect(api.calls[1].path).toBe("/issues/PAP-42/routine-template-offers");
    expect(overrideResult).toMatchObject({ interactionId: "interaction-2", issueId: "issue-pap-42" });
  });

  it("recommend_routine_template validates missing issueId, missing idempotencyKey, and invalid schedule", async () => {
    const api = fakeApi({});
    await expect(
      callRoutineTool(
        {
          ...base,
          issueId: null,
          name: "recommend_routine_template",
          arguments: { templateRef: "hourly-pr-followup", reason: "Helpful.", idempotencyKey: "k1" },
        },
        api.fetcher,
      ),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      callRoutineTool(
        {
          ...base,
          name: "recommend_routine_template",
          arguments: { templateRef: "hourly-pr-followup", reason: "Helpful." },
        },
        api.fetcher,
      ),
    ).rejects.toThrow();

    await expect(
      callRoutineTool(
        {
          ...base,
          name: "recommend_routine_template",
          arguments: {
            templateRef: "hourly-pr-followup",
            reason: "Helpful.",
            idempotencyKey: "k2",
            schedule: { frequency: "weekly", hour: 9 },
          },
        },
        api.fetcher,
      ),
    ).rejects.toThrow(/dayOfWeek/);
  });
});

describe("PaperclipRunnerToolAuthority enableInstallableRoutines gating", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>> | null = null;
  let db: ReturnType<typeof createDb>;
  let loopbackServer: Server;
  let loopbackApiUrl: string;
  const loopbackRequests: Array<{ method: string; url: string }> = [];

  const companyId = "00000000-0000-4000-8000-000000000901";
  const agentId = "00000000-0000-4000-8000-000000000902";
  const issueId = "00000000-0000-4000-8000-000000000903";
  const runId = "00000000-0000-4000-8000-000000000904";

  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = process.env.PAPERCLIP_AGENT_JWT_SECRET || "test-routine-template-tools-secret";
    temporary = await startRecoveryPostgres("routine-template-tools-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Template Gating Co",
      issuePrefix: "TGC",
      issueCounter: 1,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Template Agent",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "TGC-1",
      title: "Template gating check",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));

    loopbackServer = createServer((req, res) => {
      loopbackRequests.push({ method: req.method ?? "GET", url: req.url ?? "" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([templateSummary()]));
    });
    await new Promise<void>((resolve) => loopbackServer.listen(0, "127.0.0.1", resolve));
    const addr = loopbackServer.address() as AddressInfo;
    loopbackApiUrl = `http://127.0.0.1:${addr.port}/api`;
  });

  afterAll(async () => {
    if (loopbackServer) {
      await new Promise<void>((resolve) => loopbackServer.close(() => resolve()));
    }
    await temporary?.cleanup();
  });

  it("advertises and authorizes routine template tools only when enableInstallableRoutines is true", async () => {
    const tools = [...ROUTINE_TEMPLATE_TOOL_NAMES];
    const off = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      apiUrl: loopbackApiUrl,
    });
    const offNames = off.definitions().map((tool) => tool.name);
    for (const name of tools) {
      expect(offNames).not.toContain(name);
    }

    // Calling a hidden routine template tool directly returns a clean disabled error.
    await expect(
      off.execute({ tool: "search_routine_templates", callId: randomUUID(), arguments: {} }),
    ).rejects.toMatchObject({
      status: 404,
      details: { code: INSTALLABLE_ROUTINES_DISABLED_CODE },
    });

    // Pinning binding true while live instance flag is still false still fails closed at execution.
    const pinnedOnButDbOff = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      apiUrl: loopbackApiUrl,
      installableRoutinesEnabled: true,
    });
    expect(pinnedOnButDbOff.definitions()).toHaveLength(off.definitions().length + tools.length);
    expect(pinnedOnButDbOff.definitions().map((tool) => tool.name)).toEqual(expect.arrayContaining(tools));
    await expect(
      pinnedOnButDbOff.execute({ tool: "search_routine_templates", callId: randomUUID(), arguments: {} }),
    ).rejects.toMatchObject({
      status: 404,
      details: { code: INSTALLABLE_ROUTINES_DISABLED_CODE },
    });

    // Enabling the experimental setting in DB allows execution through the authority.
    await instanceSettingsService(db).updateExperimental({ enableInstallableRoutines: true });
    try {
      const result = await pinnedOnButDbOff.execute({
        tool: "search_routine_templates",
        callId: randomUUID(),
        arguments: { query: "pr" },
      });
      expect(result).toMatchObject({
        total: 1,
        templates: [{ slug: "hourly-pr-followup" }],
      });
      expect(loopbackRequests).toContainEqual({
        method: "GET",
        url: `/api/companies/${companyId}/routine-templates?q=pr`,
      });
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableInstallableRoutines: false });
    }
  });
});

describe("warm session invalidation when enableInstallableRoutines toggles", () => {
  const baseFastPathInput = {
    useRunnerd: true,
    hasCustomBackend: false,
    hasExistingWarmSession: true,
    reusingReleasedRunner: false,
    hasRelaunchReleased: false,
    hasRemoteWarmRecovery: false,
    hasRestartRecovery: false,
    executionSchema: "paperclip.native-execution-input.v4" as const,
    currentAssignedMcpKey: "mcp-key-1",
    currentProviderKind: "codex" as const,
    currentTargetKind: "local" as const,
    currentUsesPluginTask: false,
    requiresRemoteOpencodeArtifactStorage: false,
    currentCodeModeEnabled: false,
    currentInteractiveDecisionViewsEnabled: true,
    warmAttachState: {
      assignedMcpKey: "mcp-key-1",
      providerKind: "codex" as const,
      targetKind: "local" as const,
      usesPluginTask: false,
      codeModeEnabled: false,
      interactiveDecisionViewsEnabled: true,
      isNativeReview: false,
      isReleased: () => false,
    },
  };

  it("rejects fast-path warm attach with installable_routines_mismatch when toggled on or off", () => {
    expect(
      explainFastPathWarmSessionAttach({
        ...baseFastPathInput,
        currentInstallableRoutinesEnabled: false,
        warmAttachState: { ...baseFastPathInput.warmAttachState, installableRoutinesEnabled: false },
      }),
    ).toBeNull();

    expect(
      explainFastPathWarmSessionAttach({
        ...baseFastPathInput,
        currentInstallableRoutinesEnabled: true,
        warmAttachState: { ...baseFastPathInput.warmAttachState, installableRoutinesEnabled: true },
      }),
    ).toBeNull();

    expect(
      explainFastPathWarmSessionAttach({
        ...baseFastPathInput,
        currentInstallableRoutinesEnabled: true,
        warmAttachState: { ...baseFastPathInput.warmAttachState, installableRoutinesEnabled: false },
      }),
    ).toBe("installable_routines_mismatch");

    expect(
      explainFastPathWarmSessionAttach({
        ...baseFastPathInput,
        currentInstallableRoutinesEnabled: false,
        warmAttachState: { ...baseFastPathInput.warmAttachState, installableRoutinesEnabled: true },
      }),
    ).toBe("installable_routines_mismatch");
  });

  it("changes nativeSessionConfigDigest when installableRoutinesEnabled toggles while preserving default false digest", () => {
    const execution = {
      schema: "paperclip.native-execution-input.v4",
      binding: {
        companyId: COMPANY,
        agentId: AGENT,
        issueId: ISSUE,
        runId: RUN,
        executionWorkspaceId: "workspace-1",
      },
      workspace: { cwd: "/workspace" },
      provider: { kind: "codex", model: "gpt-5.4" },
      session: {
        normalizedSessionId: "session-1",
        driverKind: "codex_app_server",
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
    } as unknown as NativeExecutionInput;

    const omittedDigest = nativeSessionConfigDigest(execution, {
      executionTargetKind: "local",
      codeModeEnabled: false,
    });
    const disabledDigest = nativeSessionConfigDigest(execution, {
      executionTargetKind: "local",
      codeModeEnabled: false,
      installableRoutinesEnabled: false,
    });
    const enabledDigest = nativeSessionConfigDigest(execution, {
      executionTargetKind: "local",
      codeModeEnabled: false,
      installableRoutinesEnabled: true,
    });

    expect(disabledDigest).toBe(omittedDigest);
    expect(enabledDigest).not.toBe(disabledDigest);

    // Tool contract fingerprint encodes installableRoutinesEnabled so recordedToolContractFingerprint
    // reproduces the prior run's checkpoint digest after a restart even when the live flag flips.
    const fpOmitted = nativeToolContractFingerprintForTarget("remote", "codex", {
      codeModeEnabled: false,
    });
    const fpDisabled = nativeToolContractFingerprintForTarget("remote", "codex", {
      codeModeEnabled: false,
      installableRoutinesEnabled: false,
    });
    const fpEnabled = nativeToolContractFingerprintForTarget("remote", "codex", {
      codeModeEnabled: false,
      installableRoutinesEnabled: true,
    });
    expect(fpDisabled).toBe(fpOmitted);
    expect(fpEnabled).not.toBe(fpDisabled);
    expect(
      resolveValidLockedToolContractFingerprint({
        executionTargetKind: "remote",
        providerKind: "codex",
        lockedFingerprint: fpDisabled,
      }),
    ).toBe(fpDisabled);
    expect(
      resolveValidLockedToolContractFingerprint({
        executionTargetKind: "remote",
        providerKind: "codex",
        lockedFingerprint: fpEnabled,
      }),
    ).toBe(fpEnabled);

    const priorCheckpointDigest = nativeSessionConfigDigest(execution, {
      executionTargetKind: "remote",
      codeModeEnabled: false,
      installableRoutinesEnabled: false,
    });
    const recoveredDigestWithRecordedFp = nativeSessionConfigDigest(execution, {
      executionTargetKind: "remote",
      codeModeEnabled: false,
      installableRoutinesEnabled: true,
      recordedToolContractFingerprint: fpDisabled,
    });
    expect(recoveredDigestWithRecordedFp).toBe(priorCheckpointDigest);
  });

  it("handles old-saved/new-resumed and mid-run restarts across remote confined workspaces when enableInstallableRoutines toggles", () => {
    const workspaceId = randomUUID();
    const normalizedSessionId = randomUUID();
    const priorRunId = randomUUID();
    const nextRunId = randomUUID();
    const confinedCwd = `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}`;
    const escapedCwd = `/home/daytona/paperclip-workspace/.paperclip-workspaces/${randomUUID()}`;
    const sharedContext = nativeRuntimeContextFixture();

    const makeRemoteExecution = (
      runId: string,
      cwd = confinedCwd,
      sessionId: string = normalizedSessionId,
      prompt = "Continue task",
    ): NativeExecutionInput =>
      buildNativeExecutionInput({
        companyId: COMPANY,
        runId,
        issue: { id: ISSUE, identifier: "PAP-99", title: "Routine recovery", description: null, workMode: "standard" },
        taskPrompt: prompt,
        agentId: AGENT,
        workspace: { id: workspaceId, cwd, repoUrl: null, repoRef: null, branchName: null },
        normalizedSessionId: sessionId,
        provider: "codex",
        completionContract: {
          id: "70000000-0000-4000-8000-000000000007",
          sha256: `sha256:${"a".repeat(64)}`,
          schemaVersion: "paperclip.run-result.v1",
          contract: {
            revision: "1",
            objective: "Verify upgrade-safe restart recovery",
            criteria: [{ id: "objective", requirement: "Handle tool flag cutover safely" }],
          },
        },
        runtimeContext: sharedContext,
      });

    // 1. Save a previous-release checkpoint on disk (computed before installableRoutinesEnabled existed)
    const previousExecution = makeRemoteExecution(priorRunId);
    const previousFp = nativeToolContractFingerprintForTarget("remote", "codex", {
      codeModeEnabled: false,
    });
    const previousDigest = nativeSessionConfigDigest(previousExecution, {
      executionTargetKind: "remote",
      codeModeEnabled: false,
    });
    const savedSnapshot: PersistedNativeSession = {
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "provider-thread-remote-1",
      providerSessionId: "provider-thread-remote-1",
      cursor: "12",
      identity: {
        runId: priorRunId,
        sessionId: normalizedSessionId,
        companyId: COMPANY,
        issueId: ISSUE,
        agentId: AGENT,
      },
      semanticResult: null,
      terminal: null,
      activeTurnId: null,
      terminalTurns: [],
      pendingRuntimeRequests: [],
      lineage: [],
    };
    const previousProfile = {
      nativeToolContractFingerprint: previousFp,
      nativeExecutionInput: previousExecution,
      sessionCheckpoint: savedSnapshot,
    };
    const previousRunRow = {
      id: priorRunId,
      companyId: COMPANY,
      agentId: AGENT,
      nativeSessionId: normalizedSessionId,
      runnerProfileJson: previousProfile,
    };

    persistWarmNativeCheckpoint(previousExecution, previousDigest, savedSnapshot, "proc-digest-1");
    try {
      const nextExecution = makeRemoteExecution(nextRunId);
      const recordedFp = recordedToolContractFingerprintFromProfile(previousProfile);
      expect(recordedFp).toBe(previousFp);

      // 2. Old-saved -> new-resumed with flag still OFF: resumes checkpoint & matches remote warm execution
      expect(
        matchesRemoteWarmExecution(previousExecution, nextExecution, {
          toolRefreshOnResume: false,
          codeModeEnabled: false,
          installableRoutinesEnabled: false,
          recordedPreviousToolContractFingerprint: recordedFp,
        }),
      ).toBe(true);
      const loadedWhileOff = loadWarmNativeCheckpoint(
        previousExecution,
        nativeSessionConfigDigest(previousExecution, {
          executionTargetKind: "remote",
          codeModeEnabled: false,
          installableRoutinesEnabled: false,
          recordedToolContractFingerprint: recordedFp,
        }),
        { executionTargetKind: "remote", codeModeEnabled: false, installableRoutinesEnabled: false },
      );
      expect(loadedWhileOff?.providerSessionId).toBe("provider-thread-remote-1");

      const reboundOff = rebindNativeSessionCheckpoint({
        previousRun: previousRunRow,
        currentExecution: nextExecution,
        executionTargetKind: "remote",
        codeModeEnabled: false,
        installableRoutinesEnabled: false,
      });
      expect(reboundOff?.providerSessionId).toBe("provider-thread-remote-1");
      expect(reboundOff?.identity.runId).toBe(nextRunId);

      // 3. Old-saved -> new-resumed AFTER toggling enableInstallableRoutines ON:
      //    a) On-disk checkpoint still loads via recordedToolContractFingerprint (never checkpoint_unsettled)
      const loadedAfterToggle = loadWarmNativeCheckpoint(
        previousExecution,
        nativeSessionConfigDigest(previousExecution, {
          executionTargetKind: "remote",
          codeModeEnabled: false,
          installableRoutinesEnabled: true,
          recordedToolContractFingerprint: recordedFp,
        }),
        { executionTargetKind: "remote", codeModeEnabled: false, installableRoutinesEnabled: true },
      );
      expect(loadedAfterToggle?.providerSessionId).toBe("provider-thread-remote-1");

      //    b) Remote warm execution rejects stale process reuse so tools rotate cleanly
      expect(
        matchesRemoteWarmExecution(previousExecution, nextExecution, {
          toolRefreshOnResume: false,
          codeModeEnabled: false,
          installableRoutinesEnabled: true,
          recordedPreviousToolContractFingerprint: recordedFp,
        }),
      ).toBe(false);

      //    c) buildNativeExecutionWithCheckpoint rotates to a fresh provider session in the same confined remote workspace
      const rotated = buildNativeExecutionWithCheckpoint({
        previousRun: previousRunRow,
        normalizedSessionId,
        executionTargetKind: "remote",
        toolRefreshOnResume: false,
        codeModeEnabled: false,
        installableRoutinesEnabled: true,
        buildExecution: ({ normalizedSessionId: sessionId, resumedSession }) =>
          makeRemoteExecution(
            nextRunId,
            confinedCwd,
            sessionId,
            resumedSession ? "delta" : "full handoff",
          ),
      });
      expect(rotated.checkpoint).toBeNull();
      expect(rotated.normalizedSessionId).not.toBe(normalizedSessionId);
      expect(rotated.execution.workspace.cwd).toBe(confinedCwd);
      expect(rotated.execution.task.prompt).toContain("full handoff");

      // 4. Mid-run restart during an active run when enableInstallableRoutines flips mid-run:
      //    Locked fingerprint recorded at admission preserves the in-flight run's contract and resumes cleanly.
      const resumedMidRunRestart = rebindNativeSessionCheckpoint({
        previousRun: previousRunRow,
        currentExecution: nextExecution,
        executionTargetKind: "remote",
        codeModeEnabled: false,
        installableRoutinesEnabled: true,
        lockedCurrentToolContractFingerprint: previousFp,
      });
      expect(resumedMidRunRestart?.providerSessionId).toBe("provider-thread-remote-1");
      expect(resumedMidRunRestart?.identity.runId).toBe(nextRunId);

      // 5. Remote workspace confinement is still enforced during locked restart recovery:
      //    a different/escaped remote workspace path is rejected by matchesRemoteWarmExecution,
      //    and a different workspace ID is rejected by rebindNativeSessionCheckpoint.
      const escapedExecution = makeRemoteExecution(nextRunId, escapedCwd);
      expect(
        matchesRemoteWarmExecution(previousExecution, escapedExecution, {
          toolRefreshOnResume: false,
          codeModeEnabled: false,
          installableRoutinesEnabled: false,
          recordedPreviousToolContractFingerprint: previousFp,
          recordedCurrentToolContractFingerprint: previousFp,
        }),
      ).toBe(false);
      const foreignWorkspaceExecution: NativeExecutionInput = {
        ...escapedExecution,
        binding: { ...escapedExecution.binding, executionWorkspaceId: randomUUID() },
      };
      expect(
        rebindNativeSessionCheckpoint({
          previousRun: previousRunRow,
          currentExecution: foreignWorkspaceExecution,
          executionTargetKind: "remote",
          codeModeEnabled: false,
          installableRoutinesEnabled: true,
          lockedCurrentToolContractFingerprint: previousFp,
        }),
      ).toBeNull();
    } finally {
      rmSync(nativeSessionCheckpointPath(previousExecution), { force: true });
    }
  });
});
