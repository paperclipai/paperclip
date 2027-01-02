import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createProviderLimitWait } from "../services/heartbeat/provider-limit-wait.js";
import {
  agentProviderLimitCooldown,
  runProviderLimitCredential,
  runProviderLimitHarness,
} from "../services/native-runtime/native-startup-retry.js";

function createCooldownMockDb(rows: Array<Record<string, unknown>>) {
  return {
    select: (fields?: Record<string, unknown>) => ({
      from: () => {
        const result =
          fields && Object.keys(fields).length === 1 && "id" in fields
            ? rows.slice(0, 1)
            : rows;
        const query = {
          where: () => query,
          innerJoin: () => query,
          orderBy: () => query,
          limit: async () => result,
        };
        return query;
      },
    }),
  };
}

function makeQuotaFailureRow(
  harnessProfile: unknown,
  minutesAgo: number,
  resetAt: Date,
) {
  return {
    id: randomUUID(),
    status: "failed",
    errorCode: "native_provider_usage_limit",
    observedAt: new Date(Date.now() - minutesAgo * 60_000),
    retryNotBefore: null,
    contextSnapshot: {},
    runnerProfileJson: harnessProfile,
    providerFailure: {
      schema: "paperclip.provider-failure.v1",
      provider: "openai",
      phase: "turn",
      category: "quota_exhausted",
      message: "Usage limit exceeded",
      retryAt: resetAt.toISOString(),
      retryability: "unknown",
    },
  };
}

function makeSuccessRow(harnessProfile: unknown, minutesAgo: number) {
  return {
    id: randomUUID(),
    status: "succeeded",
    errorCode: null,
    observedAt: new Date(Date.now() - minutesAgo * 60_000),
    retryNotBefore: null,
    contextSnapshot: {},
    runnerProfileJson: harnessProfile,
    providerFailure: null,
  };
}

describe("runProviderLimitHarness and host-credential scoping", () => {
  it("derives normalized harnesses from direct adapters and paperclip_runner native provider profiles", () => {
    expect(runProviderLimitHarness({ adapterDispatch: { adapterType: "codex_local" } })).toBe("codex_local");
    expect(runProviderLimitHarness({ adapterDispatch: { adapterType: "claude_local" } })).toBe("claude_local");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "codex" } },
      }),
    ).toBe("codex_local");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "claude" } },
      }),
    ).toBe("claude_local");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "copilot" } },
      }),
    ).toBe("copilot_runtime");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "antigravity" } },
      }),
    ).toBe("antigravity_runtime");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "codex" } },
      }),
    ).toBe("codex_local");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx" } },
      }),
    ).toBe("claude_local");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "kimi" } },
      }),
    ).toBe("kimi_local");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "cursor" } },
      }),
    ).toBe("cursor");
    expect(
      runProviderLimitHarness({
        adapterDispatch: { adapterType: "paperclip_runner" },
        nativeExecutionInput: { provider: { kind: "acpx", agent: "custom" } },
      }),
    ).toBe("acpx:custom");
    expect(runProviderLimitHarness({ adapterDispatch: { adapterType: "cursor_cloud" } })).toBe("cursor_cloud");
    expect(runProviderLimitHarness({ adapterDispatch: { adapterType: "claude_managed" } })).toBe("claude_managed");
    expect(runProviderLimitHarness({ adapterDispatch: { adapterType: "aws_agentcore" } })).toBe("aws_agentcore");
    expect(runProviderLimitHarness({ adapterDispatch: { adapterType: "paperclip_runner" } })).toBeNull();
    expect(runProviderLimitHarness(null)).toBeNull();
  });

  it("includes derived harness on host credentials while keeping managed grant credentials grant-scoped", () => {
    const grantId = randomUUID();
    expect(
      runProviderLimitCredential(
        { aiConnection: { grantId } },
        { adapterDispatch: { adapterType: "codex_local" } },
      ),
    ).toEqual({ kind: "grants", grantIds: [grantId] });

    expect(
      runProviderLimitCredential({}, { adapterDispatch: { adapterType: "claude_local" } }),
    ).toEqual({ kind: "host", harness: "claude_local" });

    expect(runProviderLimitCredential({}, null)).toEqual({ kind: "host" });
  });

  it("does not apply a codex_local host limit to claude_local and does not let claude_local success clear codex_local", async () => {
    const now = new Date();
    const resetAt = new Date(now.getTime() + 60 * 60_000);
    const rows = [
      makeSuccessRow({ adapterDispatch: { adapterType: "claude_local" } }, 2),
      makeQuotaFailureRow({ adapterDispatch: { adapterType: "codex_local" } }, 5, resetAt),
    ];
    const mockDb = createCooldownMockDb(rows);

    const claudeCooldown = await agentProviderLimitCooldown(mockDb as never, {
      companyId: randomUUID(),
      agentId: randomUUID(),
      credential: { kind: "host", harness: "claude_local" },
      now,
    });
    expect(claudeCooldown).toBeNull();

    const codexCooldown = await agentProviderLimitCooldown(mockDb as never, {
      companyId: randomUUID(),
      agentId: randomUUID(),
      credential: { kind: "host", harness: "codex_local" },
      now,
    });
    expect(codexCooldown).toMatchObject({
      category: "quota_exhausted",
      resetReported: true,
    });
  });

  it("clears a paperclip_runner codex limit on a codex_local success and still respects unscoped legacy host rows", async () => {
    const now = new Date();
    const resetAt = new Date(now.getTime() + 60 * 60_000);
    const clearedDb = createCooldownMockDb([
      makeSuccessRow({ adapterDispatch: { adapterType: "codex_local" } }, 1),
      makeQuotaFailureRow(
        {
          adapterDispatch: { adapterType: "paperclip_runner" },
          nativeExecutionInput: { provider: { kind: "codex" } },
        },
        4,
        resetAt,
      ),
    ]);

    expect(
      await agentProviderLimitCooldown(clearedDb as never, {
        companyId: randomUUID(),
        agentId: randomUUID(),
        credential: { kind: "host", harness: "codex_local" },
        now,
      }),
    ).toBeNull();

    const legacyDb = createCooldownMockDb([makeQuotaFailureRow(null, 5, resetAt)]);
    expect(
      await agentProviderLimitCooldown(legacyDb as never, {
        companyId: randomUUID(),
        agentId: randomUUID(),
        credential: { kind: "host", harness: "claude_local" },
        now,
      }),
    ).toMatchObject({ category: "quota_exhausted" });
  });

  it("scopes deferRunForProviderLimit on host agents by the agent adapter harness", async () => {
    const now = new Date();
    const resetAt = new Date(now.getTime() + 60 * 60_000);
    const codexLimitDb = createCooldownMockDb([
      makeQuotaFailureRow({ adapterDispatch: { adapterType: "codex_local" } }, 5, resetAt),
    ]);
    const companyId = randomUUID();
    const agentId = randomUUID();

    const deps = {
      setRunStatusIfRunning: vi.fn(async (_id: string, _status: "cancelled", patch: Record<string, unknown>) => ({
        updated: true,
        run: { id: "run-1", status: "cancelled", ...patch },
      })),
      setWakeupStatus: vi.fn(async () => undefined),
      appendRunEvent: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
    };

    const wait = createProviderLimitWait(codexLimitDb as never, deps as never);
    const run = {
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      responsibleUserId: null,
      wakeupRequestId: null,
      scheduledRetryAttempt: 0,
      contextSnapshot: {},
      runnerProfileJson: null,
    };

    // Switching the agent from codex_local to claude_local on host auth is not blocked by codex_local limit.
    const claudeDeferred = await wait.deferRunForProviderLimit(
      run as never,
      {
        id: agentId,
        companyId,
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
      } as never,
      { resumingAdmittedRun: false, conversation: false },
    );
    expect(claudeDeferred).toBe(false);
    expect(deps.setRunStatusIfRunning).not.toHaveBeenCalled();

    // A paperclip_runner agent targeting codex shares the codex_local host harness and is held.
    const runnerCodexDeferred = await wait.deferRunForProviderLimit(
      run as never,
      {
        id: agentId,
        companyId,
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
        runtimeConfig: {},
      } as never,
      { resumingAdmittedRun: false, conversation: false },
    );
    expect(runnerCodexDeferred).toBe(true);
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(1);

    // Omitted provider defaults to codex_local on paperclip_runner, so it is held by a codex_local limit.
    const runnerDefaultDeferred = await wait.deferRunForProviderLimit(
      run as never,
      {
        id: agentId,
        companyId,
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: {},
      } as never,
      { resumingAdmittedRun: false, conversation: false },
    );
    expect(runnerDefaultDeferred).toBe(true);
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(2);

    // provider: "acpx" with omitted acpxAgent defaults to claude_local and is not held by codex_local.
    const runnerAcpxDefaultDeferred = await wait.deferRunForProviderLimit(
      run as never,
      {
        id: agentId,
        companyId,
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx" },
        runtimeConfig: {},
      } as never,
      { resumingAdmittedRun: false, conversation: false },
    );
    expect(runnerAcpxDefaultDeferred).toBe(false);
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(2);

    // Direct cloud/hosted and specialized acpx harnesses keep distinct scopes instead of wildcarding.
    for (const agent of [
      { adapterType: "claude_managed", adapterConfig: {} },
      { adapterType: "cursor_cloud", adapterConfig: {} },
      { adapterType: "aws_agentcore", adapterConfig: {} },
      { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "kimi" } },
    ]) {
      const deferred = await wait.deferRunForProviderLimit(
        run as never,
        { id: agentId, companyId, ...agent, runtimeConfig: {} } as never,
        { resumingAdmittedRun: false, conversation: false },
      );
      expect(deferred).toBe(false);
    }
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(2);

    // acpx:kimi still respects a kimi_local host failure while claude_managed does not.
    const kimiLimitDb = createCooldownMockDb([
      makeQuotaFailureRow(
        {
          adapterDispatch: { adapterType: "paperclip_runner" },
          nativeExecutionInput: { provider: { kind: "acpx", agent: "kimi" } },
        },
        5,
        resetAt,
      ),
    ]);
    const kimiWait = createProviderLimitWait(kimiLimitDb as never, deps as never);
    expect(
      await kimiWait.deferRunForProviderLimit(
        run as never,
        {
          id: agentId,
          companyId,
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "acpx", acpxAgent: "kimi" },
          runtimeConfig: {},
        } as never,
        { resumingAdmittedRun: false, conversation: false },
      ),
    ).toBe(true);
    expect(
      await kimiWait.deferRunForProviderLimit(
        run as never,
        {
          id: agentId,
          companyId,
          adapterType: "claude_managed",
          adapterConfig: {},
          runtimeConfig: {},
        } as never,
        { resumingAdmittedRun: false, conversation: false },
      ),
    ).toBe(false);

    // agentProviderLimitCooldown scopes acpx+codex to codex_local without blocking claude_local.
    const acpxCodexCooldownDb = createCooldownMockDb([
      makeQuotaFailureRow(
        {
          adapterDispatch: { adapterType: "paperclip_runner" },
          nativeExecutionInput: { provider: { kind: "acpx", agent: "codex" } },
        },
        5,
        resetAt,
      ),
    ]);
    expect(
      await agentProviderLimitCooldown(acpxCodexCooldownDb as never, {
        companyId,
        agentId,
        credential: { kind: "host", harness: "codex_local" },
        now,
      }),
    ).toMatchObject({ category: "quota_exhausted" });
    expect(
      await agentProviderLimitCooldown(acpxCodexCooldownDb as never, {
        companyId,
        agentId,
        credential: { kind: "host", harness: "claude_local" },
        now,
      }),
    ).toBeNull();

    // Antigravity swarm quota scope checks antigravity_runtime even when the agent's primary adapter is codex_local.
    const swarmLimitDb = createCooldownMockDb([
      makeQuotaFailureRow(
        {
          nativeExecutionInput: {
            provider: { kind: "acpx", agent: "antigravity", mode: "swarm" },
          },
        },
        5,
        resetAt,
      ),
    ]);
    const codexAgent = {
      id: agentId,
      companyId,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
    };
    const scopedSwarmWait = createProviderLimitWait(swarmLimitDb as never, {
      ...deps,
      setRunStatusIfRunning: vi.fn(async (_id: string, _status: "cancelled", patch: Record<string, unknown>) => ({
        updated: true,
        run: { id: "run-swarm", status: "cancelled", ...patch },
      })),
      providerQuotaScope: vi.fn(async () => "antigravity_cli"),
    } as never);
    expect(
      await scopedSwarmWait.deferRunForProviderLimit(
        run as never,
        codexAgent as never,
        { resumingAdmittedRun: false, conversation: false },
      ),
    ).toBe(true);

    const ordinaryWaitOnSwarmDb = createProviderLimitWait(swarmLimitDb as never, {
      ...deps,
      setRunStatusIfRunning: vi.fn(async (_id: string, _status: "cancelled", patch: Record<string, unknown>) => ({
        updated: true,
        run: { id: "run-ordinary", status: "cancelled", ...patch },
      })),
      providerQuotaScope: vi.fn(async () => null),
    } as never);
    expect(
      await ordinaryWaitOnSwarmDb.deferRunForProviderLimit(
        run as never,
        codexAgent as never,
        { resumingAdmittedRun: false, conversation: false },
      ),
    ).toBe(false);
  });
});
