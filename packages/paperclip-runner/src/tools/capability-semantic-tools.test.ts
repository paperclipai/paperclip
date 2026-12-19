import { describe, expect, expectTypeOf, it, vi } from "vitest";

import type {
  CapabilityFixtureApproval,
  CapabilityFixtureSeed,
  CapabilityJsonValue,
  CapabilitySemanticToolRuntimeSnapshot,
} from "../mock-core/capability-control-plane-types.js";
import {
  CapabilityMockControlPlaneAdapter,
  type CapabilitySemanticToolRuntimeStore,
} from "../mock-core/capability-mock-control-plane-adapter.js";
import {
  CAPABILITY_OPTIONAL_TOOL_CATALOGS,
  CAPABILITY_SEMANTIC_TOOL_CATALOG,
  capabilitySemanticTool,
} from "./capability-semantic-tool-catalog.js";
import { CapabilitySemanticToolRuntime, validateJsonSchema } from "./capability-semantic-tool-runtime.js";
import { CapabilityCodexToolBinding, CapabilityFakeAgentToolBinding } from "./capability-tool-bindings.js";
import {
  CAPABILITY_CONTROL_PLANE_OWNED_OPERATION_IDS,
  type CapabilityModelToolSuccess,
  type CapabilityToolSuccess,
} from "./capability-semantic-tool-types.js";

const OPEN = {
  identity: {
    runId: "run-tools",
    sessionId: "session-tools",
    companyId: "company-1",
    issueId: "task-1",
    agentId: "actor-1",
  },
  backendKind: "mock" as const,
  sourceInstanceId: "capability-tools-test",
};

async function runtimeFor(options: {
  workMode?: "standard" | "ask" | "planning" | "skill_test";
  role?: string;
  actorGrants?: string[];
  scenarioGrants?: string[];
  policy?: ConstructorParameters<typeof CapabilitySemanticToolRuntime>[0]["policy"];
  seed?: CapabilityFixtureSeed;
  resolveSecretValue?: (name: string) => string | null;
  semanticToolRuntimeStore?: CapabilitySemanticToolRuntimeStore;
  now?: () => number;
} = {}) {
  const actor = {
    id: "actor-1",
    companyId: "company-1",
    name: "Fixture Actor",
    role: options.role ?? "engineer",
    status: "active" as const,
    budgetId: "budget-actor-1",
    capabilityGrants: options.actorGrants ?? [],
  };
  const adapter = new CapabilityMockControlPlaneAdapter(
    {
      ...options.seed,
      actors: [actor],
      tasks: options.seed?.tasks ?? [{
        id: "task-1",
        companyId: "company-1",
        identifier: "MCK-1",
        title: "Tool boundary fixture",
        description: "Protected task details",
        status: "todo",
        priority: "high",
        workMode: options.workMode ?? "standard",
        parentId: null,
        assigneeActorId: "actor-1",
        checkoutRunId: null,
        executionRunId: null,
        startedAt: null,
        completedAt: null,
      }],
    },
    { semanticToolRuntimeStore: options.semanticToolRuntimeStore },
  );
  await adapter.start();
  await adapter.openFixtureRun(OPEN);
  return {
    adapter,
    runtime: new CapabilitySemanticToolRuntime({
      adapter,
      runId: OPEN.identity.runId,
      scenarioGrants: options.scenarioGrants,
      policy: options.policy,
      resolveSecretValue: options.resolveSecretValue,
      now: options.now,
    }),
  };
}

function pendingLeaseExpiry(snapshot: CapabilitySemanticToolRuntimeSnapshot | null): number | undefined {
  const extension = snapshot?.extensions[0];
  return extension?.status === "pending" ? extension.leaseExpiresAtMs : undefined;
}

describe("Capability semantic tool catalog", () => {
  it("defines a unique versioned provider-neutral catalog and every optional group", () => {
    const operationIds = CAPABILITY_SEMANTIC_TOOL_CATALOG.map((tool) => tool.operationId);
    expect(new Set(operationIds).size).toBe(operationIds.length);
    expect(CAPABILITY_SEMANTIC_TOOL_CATALOG.every((tool) => tool.version === 1)).toBe(true);
    expect(CAPABILITY_SEMANTIC_TOOL_CATALOG.every((tool) => tool.inputSchema.type === "object")).toBe(true);
    expect(CAPABILITY_SEMANTIC_TOOL_CATALOG.every((tool) => tool.outputSchema.type === "object")).toBe(true);
    expect(CAPABILITY_SEMANTIC_TOOL_CATALOG.every((tool) => tool.mockCommandMapping !== undefined)).toBe(true);

    expect(Object.keys(CAPABILITY_OPTIONAL_TOOL_CATALOGS).sort()).toEqual([
      "company_skills",
      "delegation_dependencies",
      "discovery",
      "governance",
      "portability_admin",
      "routines",
      "secrets",
      "test_escape_hatch",
      "workspace_runtime",
    ]);
    expect(Object.values(CAPABILITY_OPTIONAL_TOOL_CATALOGS).every((tools) => tools.length > 0)).toBe(true);
    expect([
      "get_task_context",
      "get_task_history",
      "list_documents",
      "read_document",
      "list_document_revisions",
      "report_progress",
      "answer_status_question",
      "finish_task",
      "block_task",
      "request_review",
      "write_document",
      "request_human_input",
      "register_deliverable",
      "inspect_operation_result",
    ].every((id) => capabilitySemanticTool(id)?.disposition === "always_agent_tool")).toBe(true);
  });

  it("keeps control-plane operations absent and binds identical fake-agent and Codex surfaces", async () => {
    const { runtime } = await runtimeFor();
    const visible = runtime.visibleTools();
    const fake = new CapabilityFakeAgentToolBinding().bind(visible);
    const codex = new CapabilityCodexToolBinding().bind(visible);
    expect(fake.map((tool) => tool.operationId)).toEqual(codex.map((tool) => tool.name));
    expect(codex.every((tool) => tool.type === "function" && tool.strict)).toBe(true);
    for (const operationId of CAPABILITY_CONTROL_PLANE_OWNED_OPERATION_IDS) {
      expect(visible.tools.some((tool) => tool.operationId === operationId)).toBe(false);
    }
    expect(JSON.stringify({ fake, codex })).not.toContain("Bearer ");
  });
});

describe("Capability exposure and authorization", () => {
  it("computes exposure before invocation from task mode, claims, role, and policy", async () => {
    const baseline = await runtimeFor();
    const baselineIds = baseline.runtime.visibleTools().tools.map((tool) => tool.operationId);
    expect(baselineIds).toContain("finish_task");
    expect(baselineIds).not.toContain("search_tasks");

    const ask = await runtimeFor({ workMode: "ask" });
    const askIds = ask.runtime.visibleTools().tools.map((tool) => tool.operationId);
    expect(askIds).toContain("answer_status_question");
    expect(askIds).not.toContain("finish_task");
    expect(askIds).not.toContain("write_document");

    const granted = await runtimeFor({
      scenarioGrants: ["discovery:tasks:read", "governance:approvals:decide"],
      role: "approver",
      policy: { deniedOperationIds: ["search_tasks"] },
    });
    const grantedIds = granted.runtime.visibleTools().tools.map((tool) => tool.operationId);
    expect(grantedIds).not.toContain("search_tasks");
    expect(grantedIds).toContain("decide_approval");
    expect(granted.runtime.authorizationRecords().some(
      (record) => record.operationId === "search_tasks" && record.reason === "operation_denied_by_policy",
    )).toBe(true);
  });

  it("keeps always tools active-task scoped and returns typed denials without protected state", async () => {
    const protectedValue = "protected-approval-payload";
    const approval: CapabilityFixtureApproval = {
      id: "approval-protected",
      companyId: "company-1",
      taskIds: ["task-1"],
      type: "request_board_approval",
      status: "pending",
      requestedByActorId: null,
      payload: { private: protectedValue },
      decisionNote: null,
      comments: [],
      createdAt: "2026-08-09T00:00:00.000Z",
      decidedAt: null,
    };
    const { adapter, runtime } = await runtimeFor({ seed: { approvals: [approval] } });
    const revision = adapter.snapshot().revision;
    const scoped = await runtime.invoke({
      operationId: "get_task_context",
      input: { taskId: "task-other" },
    });
    expect(scoped).toMatchObject({ ok: false, error: { code: "input_invalid" } });
    expect(adapter.snapshot().revision).toBe(revision);

    const denied = await runtime.invoke({
      operationId: "decide_approval",
      input: { approvalId: "approval-protected", decision: "approved", note: "approve" },
      idempotencyKey: "decision-1",
    });
    expect(denied).toMatchObject({ ok: false, error: { code: "policy_denied" } });
    expect(JSON.stringify(denied)).not.toContain(protectedValue);

    const absent = await runtime.invoke({ operationId: "checkout_task", input: {} });
    expect(absent).toMatchObject({
      ok: false,
      error: { code: "operation_absent", reason: "control_plane_owned_operation" },
    });
    expect(JSON.stringify(absent)).not.toContain("Protected task details");
  });

  it("emits authorization records with decision reasons and resulting state changes", async () => {
    const { adapter, runtime } = await runtimeFor();
    const beforeRevision = adapter.snapshot().revision;
    const result = await runtime.invoke({
      operationId: "report_progress",
      input: { body: "Semantic progress." },
      idempotencyKey: "progress-1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.authorization).toMatchObject({
      outcome: "allowed",
      reason: "task_scoped_always_tool",
      resultingStateChange: {
        beforeRevision,
        afterRevision: adapter.snapshot().revision,
      },
    });
    expect(result.authorization.resultingStateChange?.entityRefs).toEqual(
      expect.arrayContaining(["task:task-1"]),
    );
    expect(adapter.snapshot().comments.at(-1)?.body).toBe("Semantic progress.");
    expect(validateJsonSchema(
      capabilitySemanticTool("report_progress")!.outputSchema,
      structuredClone(result) as unknown as CapabilityJsonValue,
    )).toEqual([]);
  });

  it("creates a document when the caller omits baseRevisionId instead of sending null", async () => {
    const { runtime } = await runtimeFor();
    const written = await runtime.invoke({
      operationId: "write_document",
      input: { key: "report", title: "Report", body: "# Created without an explicit null base" },
      idempotencyKey: "write-report-omitted-base",
    });
    expect(written.ok).toBe(true);
    const read = await runtime.invoke({ operationId: "read_document", input: { key: "report" } });
    expect(read).toMatchObject({ ok: true, value: { key: "report" } });
  });

  it("executes the minimum always-tool workflow through the mock command contract", async () => {
    const { adapter, runtime } = await runtimeFor();
    const written = await runtime.invoke({
      operationId: "write_document",
      input: {
        key: "plan",
        title: "Plan",
        body: "# Semantic plan",
        baseRevisionId: null,
      },
      idempotencyKey: "write-plan-1",
    });
    expect(written.ok).toBe(true);
    const revisionId = written.ok
      ? written.commandResult?.entityRefs.find((ref) => ref.startsWith("revision:"))?.slice(9)
      : undefined;
    expect(revisionId).toBeTruthy();

    const read = await runtime.invoke({ operationId: "read_document", input: { key: "plan" } });
    expect(read).toMatchObject({ ok: true, value: { key: "plan", latestRevisionId: revisionId } });
    const revisions = await runtime.invoke({
      operationId: "list_document_revisions",
      input: { key: "plan" },
    });
    expect(revisions).toMatchObject({ ok: true, value: [{ id: revisionId, revision: 1 }] });

    expect(await runtime.invoke({
      operationId: "register_deliverable",
      input: {
        filename: "report.json",
        contentType: "application/json",
        byteSize: 42,
        sha256: "fixture-sha256",
        contentRef: "fixture://report.json",
        title: "Semantic report",
      },
      idempotencyKey: "deliverable-1",
    })).toMatchObject({ ok: true });
    expect(await runtime.invoke({
      operationId: "request_review",
      input: { summary: "Ready for semantic review." },
      idempotencyKey: "review-1",
    })).toMatchObject({ ok: true });
    expect(await runtime.invoke({
      operationId: "request_human_input",
      input: {
        interactionKind: "confirmation",
        title: "Confirm plan",
        prompt: "Accept this plan?",
        targetRevisionId: revisionId!,
        continuationPolicy: "wake_assignee",
      },
      idempotencyKey: "confirm-plan-1",
    })).toMatchObject({ ok: true });

    expect(adapter.snapshot()).toMatchObject({
      tasks: [{ status: "in_review" }],
      documents: [{ key: "plan", revisions: [{ body: "# Semantic plan" }] }],
      interactions: [{ kind: "confirmation", status: "pending" }],
      artifacts: [{ filename: "report.json" }],
      workProducts: [{ type: "artifact" }],
    });
  });

  it("keeps a pending human-input handoff in review instead of weakening the lifecycle", async () => {
    const { adapter, runtime } = await runtimeFor();
    expect(await runtime.invoke({
      operationId: "request_human_input",
      input: {
        interactionKind: "confirmation",
        title: "Confirm plan",
        prompt: "Accept this plan?",
        continuationPolicy: "wake_assignee",
      },
      idempotencyKey: "confirm-plan-first",
    })).toMatchObject({ ok: true });

    expect(await runtime.invoke({
      operationId: "request_review",
      input: { summary: "A duplicate review transition must fail closed." },
      idempotencyKey: "duplicate-review",
    })).toMatchObject({
      ok: false,
      error: { code: "operation_unsupported", reason: "mock_operation_rejected" },
    });
    expect(adapter.snapshot()).toMatchObject({
      tasks: [{ status: "in_review" }],
      interactions: [{ status: "pending" }],
      comments: [],
    });
  });

  it.each([
    ["sync_company_skills", "company_skills:write", {}, { synced: true }, "engineer"],
    ["manage_routine", "routines:write", {}, { managed: true }, "engineer"],
    ["administer_company", "company:admin", { action: "refresh" }, {
      action: "refresh",
      applied: true,
    }, "admin"],
  ] as const)(
    "executes the advertised %s scenario extension",
    async (operationId, grant, input, value, role) => {
      const { runtime } = await runtimeFor({ scenarioGrants: [grant], role });
      await expect(runtime.invoke({
        operationId,
        input,
        idempotencyKey: `extension-${operationId}`,
      })).resolves.toMatchObject({ ok: true, operationId, value });
    },
  );

  it("replays required-idempotency extensions without executing a second result", async () => {
    const { adapter, runtime } = await runtimeFor({ role: "admin", scenarioGrants: ["company:admin"] });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-1", payload: "Admin body" },
      idempotencyKey: "admin-company-1",
    } as const;

    const first = await runtime.invoke(invocation);
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      adapter.serialize(),
    );
    const recreated = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["company:admin"],
    });
    const replay = await recreated.invoke(invocation);
    expect(first).toMatchObject({ ok: true, value: { applied: true } });
    expect(replay).toMatchObject({ ok: true, value: { applied: true } });
    if (!first.ok || !replay.ok) throw new Error("expected extension success");
    expect(replay.operationResultId).toBe(first.operationResultId);

    await expect(recreated.invoke({
      operationId: "inspect_operation_result",
      input: { operationResultId: first.operationResultId },
    })).resolves.toMatchObject({
      ok: true,
      value: { action: "admin-1", applied: true },
    });

    const next = await recreated.invoke({
      ...invocation,
      idempotencyKey: "admin-company-2",
    });
    expect(next).toMatchObject({ ok: true });
    if (!next.ok) throw new Error("expected extension success");
    expect(next.operationResultId).not.toBe(first.operationResultId);

    await expect(recreated.invoke({
      ...invocation,
      input: { action: "admin-1", payload: "Different body" },
    })).resolves.toMatchObject({
      ok: false,
      error: { code: "input_invalid", reason: "idempotency_key_conflict" },
    });
  });

  it("persists extension completion with its inspectable result atomically", async () => {
    const { adapter, runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
    });
    const compareAndSwapRuntime = vi.spyOn(
      adapter,
      "compareAndSwapSemanticToolRuntime",
    );

    const result = await runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-atomic", payload: "Admin body" },
      idempotencyKey: "admin-company-atomic",
    });

    expect(result).toMatchObject({ ok: true });
    expect(compareAndSwapRuntime).toHaveBeenCalledTimes(3);
    expect(compareAndSwapRuntime.mock.calls[0]![2].extensions).toEqual([
      expect.objectContaining({ status: "pending", phase: "reserved" }),
    ]);
    expect(compareAndSwapRuntime.mock.calls[1]![2].extensions).toEqual([
      expect.objectContaining({ status: "pending", phase: "executing" }),
    ]);
    const snapshot = compareAndSwapRuntime.mock.calls[2]![2];
    expect(snapshot.extensions).toHaveLength(1);
    const [extension] = snapshot.extensions;
    expect(extension).toMatchObject({ status: "completed" });
    if (extension?.status !== "completed") {
      throw new Error("expected completed extension receipt");
    }
    expect(snapshot.operationResults[extension.resultId]).toEqual(
      extension.execution.value,
    );
  });

  it("retries the completion merge after a concurrent lease heartbeat", async () => {
    let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
    let injectedHeartbeats = 0;
    let completionAttempts = 0;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        const completing = snapshot.extensions.some((extension) => extension.status === "completed");
        if (completing) completionAttempts += 1;
        if (completing && injectedHeartbeats < 12 && durableSnapshot !== null) {
          injectedHeartbeats += 1;
          const heartbeat = structuredClone(durableSnapshot) as CapabilitySemanticToolRuntimeSnapshot;
          heartbeat.extensions = heartbeat.extensions.map((extension) =>
            extension.status === "pending"
              ? { ...extension, leaseExpiresAtMs: (extension.leaseExpiresAtMs ?? 0) + 1_000 }
              : extension,
          );
          durableSnapshot = heartbeat;
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const { runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });

    await expect(runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-raced", payload: "Admin body" },
      idempotencyKey: "admin-company-raced",
    })).resolves.toMatchObject({ ok: true, value: { applied: true } });

    expect(injectedHeartbeats).toBe(12);
    expect(completionAttempts).toBe(13);
    expect(durableSnapshot?.extensions).toEqual([
      expect.objectContaining({ status: "completed", resultId: "tool-result-1" }),
    ]);
    expect(durableSnapshot?.operationResults["tool-result-1"]).toEqual({
      action: "admin-raced",
      applied: true,
    });
  });

  it("bounds completion contention and retries the fulfilled execution without rerunning it", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
      let rejectCompletion = true;
      let completionAttempts = 0;
      const durableStore: CapabilitySemanticToolRuntimeStore = {
        load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
        save: (_runId, snapshot) => {
          durableSnapshot = structuredClone(snapshot);
        },
        compareAndSwap: (_runId, expected, snapshot) => {
          if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
          const completing = snapshot.extensions.some(
            (extension) => extension.status === "completed",
          );
          if (completing) completionAttempts += 1;
          if (completing && rejectCompletion) return false;
          durableSnapshot = structuredClone(snapshot);
          return true;
        },
      };
      const { adapter, runtime } = await runtimeFor({
        role: "admin",
        scenarioGrants: ["company:admin"],
        semanticToolRuntimeStore: durableStore,
        now: Date.now,
      });
      const invocation = {
        operationId: "administer_company",
        input: { action: "admin-bounded-contention", payload: "Admin body" },
        idempotencyKey: "admin-company-bounded-contention",
      } as const;

      const contended = runtime.invoke(invocation);
      for (let yieldIndex = 0; yieldIndex < 8; yieldIndex += 1) {
        await vi.advanceTimersToNextTimerAsync();
      }
      await expect(contended).resolves.toMatchObject({
        ok: false,
        error: { code: "operation_unsupported" },
      });
      expect(completionAttempts).toBe(64);
      expect(durableSnapshot?.extensions).toEqual([
        expect.objectContaining({ status: "pending" }),
      ]);

      await vi.advanceTimersByTimeAsync(30_000);
      const pending = durableSnapshot?.extensions[0];
      expect(pending?.status).toBe("pending");
      if (pending?.status !== "pending") throw new Error("expected a pending extension");
      expect(pending.leaseExpiresAtMs).toBeGreaterThan(Date.now());

      const followerAdapter = CapabilityMockControlPlaneAdapter.restore(
        adapter.serialize(),
        { semanticToolRuntimeStore: durableStore },
      );
      const follower = new CapabilitySemanticToolRuntime({
        adapter: followerAdapter,
        runId: OPEN.identity.runId,
        scenarioGrants: ["company:admin"],
        now: Date.now,
      });
      await expect(follower.invoke(invocation)).resolves.toMatchObject({
        ok: false,
        error: { reason: "idempotency_recovery_in_flight" },
      });

      rejectCompletion = false;
      await expect(runtime.invoke(invocation)).resolves.toMatchObject({
        ok: true,
        operationResultId: "tool-result-1",
        value: { action: "admin-bounded-contention", applied: true },
      });
      expect(completionAttempts).toBe(65);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reclaims an expired executing marker after its owner terminates", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let now = 0;
      let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
      let rejectCompletion = true;
      const durableStore: CapabilitySemanticToolRuntimeStore = {
        load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
        save: (_runId, snapshot) => {
          durableSnapshot = structuredClone(snapshot);
        },
        compareAndSwap: (_runId, expected, snapshot) => {
          if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
          if (rejectCompletion &&
            snapshot.extensions.some((extension) => extension.status === "completed")) {
            return false;
          }
          durableSnapshot = structuredClone(snapshot);
          return true;
        },
      };
      const first = await runtimeFor({
        role: "admin",
        scenarioGrants: ["company:admin"],
        semanticToolRuntimeStore: durableStore,
        now: () => now,
      });
      const invocation = {
        operationId: "administer_company",
        input: { action: "admin-ambiguous-effect", payload: "Admin body" },
        idempotencyKey: "admin-company-ambiguous-effect",
      } as const;

      const contended = first.runtime.invoke(invocation);
      for (let yieldIndex = 0; yieldIndex < 8; yieldIndex += 1) {
        await vi.advanceTimersToNextTimerAsync();
      }
      await expect(contended).resolves.toMatchObject({
        ok: false,
        error: { code: "operation_unsupported" },
      });
      expect(durableSnapshot?.extensions).toEqual([
        expect.objectContaining({ status: "pending", phase: "executing" }),
      ]);

      // Model termination of the first process: its heartbeat no longer owns
      // the lease, and the durable store is available to the replacement.
      vi.clearAllTimers();
      rejectCompletion = false;
      now = 60_000;
      const followerAdapter = CapabilityMockControlPlaneAdapter.restore(
        first.adapter.serialize(),
        { semanticToolRuntimeStore: durableStore },
      );
      const follower = new CapabilitySemanticToolRuntime({
        adapter: followerAdapter,
        runId: OPEN.identity.runId,
        scenarioGrants: ["company:admin"],
        now: () => now,
        resolveExpiredExtensionReceipt: async () => ({
          value: {
            action: "admin-ambiguous-effect",
            applied: true,
          },
        }),
      });
      await expect(follower.invoke(invocation)).resolves.toMatchObject({
        ok: true,
        operationResultId: "tool-result-1",
        value: { action: "admin-ambiguous-effect", applied: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries rejected-execution cleanup through snapshot contention", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot | null = null;
    let rejectExecutionAllocation = true;
    let injectedCleanupContention = false;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => {
        if (
          rejectExecutionAllocation &&
          durableSnapshot?.extensions.some((extension) => extension.status === "pending")
        ) {
          rejectExecutionAllocation = false;
          throw new Error("injected extension result allocation failure");
        }
        return durableSnapshot === null ? null : structuredClone(durableSnapshot);
      },
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        const removingFailedLease =
          durableSnapshot?.extensions.some((extension) => extension.status === "pending") &&
          snapshot.extensions.length === 0;
        if (removingFailedLease && !injectedCleanupContention && durableSnapshot !== null) {
          injectedCleanupContention = true;
          durableSnapshot = {
            ...structuredClone(durableSnapshot),
            resultSequence: durableSnapshot.resultSequence + 1,
          };
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const { runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-cleanup-raced", payload: "Admin body" },
      idempotencyKey: "admin-company-cleanup-raced",
    } as const;

    await expect(runtime.invoke(invocation)).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(durableSnapshot?.extensions).toEqual([]));
    expect(injectedCleanupContention).toBe(true);
    await expect(runtime.invoke(invocation)).resolves.toMatchObject({
      ok: true,
      operationResultId: "tool-result-2",
      value: { action: "admin-cleanup-raced", applied: true },
    });
  });

  it("retains a failed lease until cleanup contention clears", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
      let failExecutionAllocation = true;
      let cleanupAttempts = 0;
      const durableStore: CapabilitySemanticToolRuntimeStore = {
        load: () => {
          if (
            failExecutionAllocation &&
            durableSnapshot?.extensions.some((extension) => extension.status === "pending")
          ) {
            failExecutionAllocation = false;
            throw new Error("injected result allocation failure");
          }
          return durableSnapshot === null ? null : structuredClone(durableSnapshot);
        },
        save: (_runId, snapshot) => {
          durableSnapshot = structuredClone(snapshot);
        },
        compareAndSwap: (_runId, expected, snapshot) => {
          if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
          const removingFailedLease =
            durableSnapshot?.extensions.some((extension) => extension.status === "pending") &&
            snapshot.extensions.length === 0;
          if (removingFailedLease) {
            cleanupAttempts += 1;
            if (cleanupAttempts <= 8) return false;
          }
          durableSnapshot = structuredClone(snapshot);
          return true;
        },
      };
      const { runtime } = await runtimeFor({
        role: "admin",
        scenarioGrants: ["company:admin"],
        semanticToolRuntimeStore: durableStore,
        now: Date.now,
      });
      const invocation = {
        operationId: "administer_company",
        input: { action: "admin-cleanup-exhausted", payload: "Admin body" },
        idempotencyKey: "admin-company-cleanup-exhausted",
      } as const;

      await expect(runtime.invoke(invocation)).resolves.toMatchObject({ ok: false });
      expect(cleanupAttempts).toBe(8);
      expect(durableSnapshot?.extensions).toEqual([
        expect.objectContaining({ status: "pending" }),
      ]);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(cleanupAttempts).toBe(9);
      expect(durableSnapshot?.extensions).toEqual([]);
      await expect(runtime.invoke(invocation)).resolves.toMatchObject({
        ok: true,
        value: { action: "admin-cleanup-exhausted", applied: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("allocates read result ids from the latest shared durable sequence", async () => {
    let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const first = await runtimeFor({ semanticToolRuntimeStore: durableStore });
    await expect(first.runtime.invoke({ operationId: "get_task_context", input: {} }))
      .resolves.toMatchObject({ ok: true, operationResultId: "tool-result-1" });
    const followerAdapter = CapabilityMockControlPlaneAdapter.restore(
      first.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const follower = new CapabilitySemanticToolRuntime({
      adapter: followerAdapter,
      runId: OPEN.identity.runId,
    });

    await expect(follower.invoke({ operationId: "get_task_context", input: {} }))
      .resolves.toMatchObject({ ok: true, operationResultId: "tool-result-2" });
    await expect(first.runtime.invoke({ operationId: "get_task_context", input: {} }))
      .resolves.toMatchObject({ ok: true, operationResultId: "tool-result-3" });
    expect(Object.keys(durableSnapshot?.operationResults ?? {})).toEqual([
      "tool-result-1",
      "tool-result-2",
      "tool-result-3",
    ]);
  });

  it("retries extension acquisition after an unrelated snapshot update", async () => {
    let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
    let injectedContention = false;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        const acquiring = snapshot.extensions.some((extension) => extension.status === "pending");
        if (acquiring && !injectedContention) {
          injectedContention = true;
          durableSnapshot = {
            schema: "paperclip.capability.semantic-tool-runtime.v1",
            resultSequence: 1,
            operationResults: {},
            extensions: [],
          };
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const { runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });

    await expect(runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-acquire-raced", payload: "Admin body" },
      idempotencyKey: "admin-company-acquire-raced",
    })).resolves.toMatchObject({ ok: true, value: { applied: true } });
    expect(injectedContention).toBe(true);
    expect(durableSnapshot?.resultSequence).toBe(2);
    expect(durableSnapshot?.extensions).toEqual([
      expect.objectContaining({ status: "completed" }),
    ]);
  });

  it("fails closed while a restored extension is in flight and reconciles its durable receipt", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot | null = null;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () =>
        durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const { adapter, runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-pending", payload: "Admin body" },
      idempotencyKey: "admin-company-pending",
    } as const;

    const inFlight = runtime.invoke(invocation);
    const serializedWhileInFlight = adapter.serialize();
    expect(() =>
      CapabilityMockControlPlaneAdapter.restore(serializedWhileInFlight),
    ).toThrow(
      "restoring pending semantic extensions requires a process-independent runtime store",
    );
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      serializedWhileInFlight,
      { semanticToolRuntimeStore: durableStore },
    );
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["company:admin"],
    });

    await expect(restored.invoke(invocation)).resolves.toMatchObject({
      ok: false,
      error: {
        code: "operation_unsupported",
        reason: "idempotency_recovery_in_flight",
      },
    });
    const completed = await inFlight;
    expect(completed).toMatchObject({ ok: true });

    const recovered = await restored.invoke(invocation);
    expect(recovered).toMatchObject({
      ok: true,
      operationResultId: completed.ok ? completed.operationResultId : undefined,
      value: { action: "admin-pending", applied: true },
    });
  });

  it("does not revive a serialized pending extension when the durable store is empty", async () => {
    let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const first = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-empty-store-pending", payload: "Admin body" },
      idempotencyKey: "empty-store-pending",
    } as const;

    const inFlight = first.runtime.invoke(invocation);
    const serializedWhilePending = first.adapter.serialize();
    await expect(inFlight).resolves.toMatchObject({ ok: true });
    durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;

    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      serializedWhilePending,
      { semanticToolRuntimeStore: durableStore },
    );
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["company:admin"],
    });
    await expect(restored.invoke(invocation)).resolves.toMatchObject({
      ok: true,
      value: { action: "admin-empty-store-pending", applied: true },
    });
    expect(durableSnapshot?.extensions).toEqual([
      expect.objectContaining({
        key: "run-tools:administer_company:empty-store-pending",
        status: "completed",
      }),
    ]);
  });

  it("does not revive serialized completed extensions when the durable store is empty", async () => {
    let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const first = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });
    await expect(first.runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-stale-completed", payload: "Stale body" },
      idempotencyKey: "stale-completed",
    })).resolves.toMatchObject({ ok: true });
    const serializedWithCompleted = first.adapter.serialize();
    durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;

    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      serializedWithCompleted,
      { semanticToolRuntimeStore: durableStore },
    );
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["company:admin"],
    });
    await expect(restored.invoke({
      operationId: "administer_company",
      input: { action: "admin-after-empty-store", payload: "Fresh body" },
      idempotencyKey: "fresh-after-empty-store",
    })).resolves.toMatchObject({
      ok: true,
      value: { action: "admin-after-empty-store", applied: true },
    });
    expect(durableSnapshot?.extensions).toEqual([
      expect.objectContaining({
        key: "run-tools:administer_company:fresh-after-empty-store",
        status: "completed",
      }),
    ]);
  });

  it("renews a live extension lease before another runtime can reclaim it", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
      const durableStore: CapabilitySemanticToolRuntimeStore = {
        load: () =>
          durableSnapshot === null ? null : structuredClone(durableSnapshot),
        save: (_runId, snapshot) => {
          durableSnapshot = structuredClone(snapshot);
        },
        compareAndSwap: (_runId, expected, snapshot) => {
          if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
            return false;
          }
          durableSnapshot = structuredClone(snapshot);
          return true;
        },
      };
      const { adapter, runtime } = await runtimeFor({
        role: "admin",
        scenarioGrants: ["company:admin"],
        semanticToolRuntimeStore: durableStore,
      });
      const invocation = {
        operationId: "administer_company",
        input: { action: "admin-live", payload: "Admin body" },
        idempotencyKey: "live-admin",
      } as const;

      const inFlight = runtime.invoke(invocation);
      expect(durableSnapshot?.extensions[0]).toMatchObject({
        status: "pending",
        leaseExpiresAtMs: 30_000,
      });
      vi.advanceTimersByTime(10_000);
      expect(durableSnapshot?.extensions[0]).toMatchObject({
        status: "pending",
        leaseExpiresAtMs: 40_000,
      });

      const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
        adapter.serialize(),
        { semanticToolRuntimeStore: durableStore },
      );
      const restored = new CapabilitySemanticToolRuntime({
        adapter: restoredAdapter,
        runId: OPEN.identity.runId,
        scenarioGrants: ["company:admin"],
        now: () => 30_001,
      });
      await expect(restored.invoke(invocation)).resolves.toMatchObject({
        ok: false,
        error: {
          code: "operation_unsupported",
          reason: "idempotency_recovery_in_flight",
        },
      });
      await expect(inFlight).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a lease heartbeat after a transient durable-store failure", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
      let failNextLoad = false;
      const durableStore: CapabilitySemanticToolRuntimeStore = {
        load: () => {
          if (failNextLoad) {
            failNextLoad = false;
            throw new Error("transient store read failure");
          }
          return durableSnapshot === null ? null : structuredClone(durableSnapshot);
        },
        save: (_runId, snapshot) => {
          durableSnapshot = structuredClone(snapshot);
        },
        compareAndSwap: (_runId, expected, snapshot) => {
          if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
            return false;
          }
          durableSnapshot = structuredClone(snapshot);
          return true;
        },
      };
      const { runtime } = await runtimeFor({
        role: "admin",
        scenarioGrants: ["company:admin"],
        semanticToolRuntimeStore: durableStore,
      });
      const inFlight = runtime.invoke({
        operationId: "administer_company",
        input: { action: "admin-heartbeat-retry", payload: "Admin body" },
        idempotencyKey: "heartbeat-retry",
      });

      failNextLoad = true;
      expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
      expect(pendingLeaseExpiry(durableSnapshot)).toBe(30_000);
      vi.advanceTimersByTime(10_000);
      expect(pendingLeaseExpiry(durableSnapshot)).toBe(50_000);
      await expect(inFlight).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a prepared extension after repeated heartbeat failures", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let durableSnapshot = null as CapabilitySemanticToolRuntimeSnapshot | null;
      let failHeartbeatLoads = false;
      const durableStore: CapabilitySemanticToolRuntimeStore = {
        load: () => {
          if (failHeartbeatLoads) throw new Error("persistent store read failure");
          return durableSnapshot === null ? null : structuredClone(durableSnapshot);
        },
        save: (_runId, snapshot) => { durableSnapshot = structuredClone(snapshot); },
        compareAndSwap: (_runId, expected, snapshot) => {
          if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
          durableSnapshot = structuredClone(snapshot);
          return true;
        },
      };
      const { adapter, runtime } = await runtimeFor({
        role: "admin",
        scenarioGrants: ["company:admin"],
        semanticToolRuntimeStore: durableStore,
        now: () => Date.now(),
      });
      const invocation = {
        operationId: "administer_company",
        input: { action: "admin-heartbeat-loss", payload: "Admin body" },
        idempotencyKey: "heartbeat-loss",
      } as const;

      const inFlight = runtime.invoke(invocation);
      failHeartbeatLoads = true;
      vi.advanceTimersByTime(40_000);
      failHeartbeatLoads = false;
      expect(durableSnapshot?.extensions[0]).toMatchObject({
        status: "pending",
        phase: "executing",
        leaseExpiresAtMs: 30_000,
      });

      const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
        adapter.serialize(),
        { semanticToolRuntimeStore: durableStore },
      );
      const resolveExpiredExtensionReceipt = vi.fn(() => ({
        value: {
          action: "admin-heartbeat-loss-conflicting",
          applied: true,
        },
      }));
      const restored = new CapabilitySemanticToolRuntime({
        adapter: restoredAdapter,
        runId: OPEN.identity.runId,
        scenarioGrants: ["company:admin"],
        now: () => Date.now(),
        resolveExpiredExtensionReceipt,
      });
      const recovered = await restored.invoke(invocation);
      const original = await inFlight;
      expect(recovered).toMatchObject({ ok: true });
      expect(original).toMatchObject({ ok: true });
      if (!recovered.ok || !original.ok) throw new Error("expected recovered execution");
      expect(recovered.operationResultId).toBe(original.operationResultId);
      expect(recovered.value).toEqual({
        action: "admin-heartbeat-loss",
        applied: true,
      });
      expect(original.value).toEqual(recovered.value);
      expect(resolveExpiredExtensionReceipt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries initial acquisition after a transient durable-store failure", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot | null = null;
    let failNextLoad = false;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => {
        if (failNextLoad) {
          failNextLoad = false;
          throw new Error("transient store read failure");
        }
        return durableSnapshot === null ? null : structuredClone(durableSnapshot);
      },
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const { runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
      semanticToolRuntimeStore: durableStore,
    });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-acquisition-retry", payload: "Admin body" },
      idempotencyKey: "acquisition-retry",
    };

    failNextLoad = true;
    await expect(runtime.invoke(invocation)).resolves.toMatchObject({
      ok: false,
      error: { reason: "mock_operation_rejected" },
    });
    await expect(runtime.invoke(invocation)).resolves.toMatchObject({
      ok: true,
      value: { action: "admin-acquisition-retry", applied: true },
    });
  });

  it("reconstructs a legacy expired built-in receipt after executor loss", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 0,
      operationResults: {},
      extensions: [{
        key: `${OPEN.identity.runId}:administer_company:expired-admin`,
        input: '{"action":"admin-expired","payload":"Admin body"}',
        status: "pending",
        ownerId: "terminated-executor",
        leaseExpiresAtMs: 1_000,
        phase: "executing",
      }],
    };
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({ role: "admin", scenarioGrants: ["company:admin"] });
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["company:admin"],
      now: () => 1_001,
    });

    await expect(restored.invoke({
      operationId: "administer_company",
      input: { action: "admin-expired", payload: "Admin body" },
      idempotencyKey: "expired-admin",
    })).resolves.toMatchObject({
      ok: true,
      operationResultId: "tool-result-1",
      value: { action: "admin-expired", applied: true },
    });
    expect(durableSnapshot.extensions[0]).toMatchObject({
      status: "completed",
      resultId: "tool-result-1",
      execution: {
        value: { action: "admin-expired", applied: true },
      },
    });
    expect(durableSnapshot.operationResults).toEqual({
      "tool-result-1": { action: "admin-expired", applied: true },
    });
  });

  it("recovers an expired built-in extension from its prepared receipt", async () => {
    const observedExport = {
      schema: "paperclip.capability.mock-export.v1",
      company: { id: "company-1", name: "Previously Exported Company" },
      taskCount: 1,
      actorCount: 1,
    };
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 0,
      operationResults: {},
      extensions: [{
        key: `${OPEN.identity.runId}:export_company:prepared-export`,
        input: "{}",
        status: "pending",
        ownerId: "terminated-exporter",
        leaseExpiresAtMs: 1_000,
        phase: "executing",
        preparedExecution: {
          value: observedExport,
          commandResult: null,
          entityRefs: [],
        },
      }],
    };
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => structuredClone(durableSnapshot),
      save: (_runId, snapshot) => { durableSnapshot = structuredClone(snapshot); },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({ scenarioGrants: ["portability:export"] });
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const resolveExpiredExtensionReceipt = vi.fn(async () => ({
      value: {
        ...observedExport,
        company: { id: "company-1", name: "Conflicting Resolver Company" },
      },
    }));
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["portability:export"],
      resolveExpiredExtensionReceipt,
      now: () => 1_001,
    });

    await expect(restored.invoke({
      operationId: "export_company",
      input: {},
      idempotencyKey: "prepared-export",
    })).resolves.toMatchObject({
      ok: true,
      operationResultId: "tool-result-1",
      value: observedExport,
    });
    expect(durableSnapshot.extensions[0]).toMatchObject({
      status: "completed",
      resultId: "tool-result-1",
      execution: { value: observedExport },
    });
    expect(resolveExpiredExtensionReceipt).not.toHaveBeenCalled();
  });

  it("terminally marks a legacy export without an exact receipt", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 0,
      operationResults: {},
      extensions: [{
        key: `${OPEN.identity.runId}:export_company:expired-export`,
        input: "{}",
        status: "pending",
        ownerId: "terminated-exporter",
        leaseExpiresAtMs: 1_000,
        phase: "executing",
      }],
    };
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({
      scenarioGrants: ["portability:export"],
      seed: { company: { name: "Company State Changed After Execution" } },
    });
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["portability:export"],
      now: () => 1_001,
    });

    await expect(restored.invoke({
      operationId: "export_company",
      input: {},
      idempotencyKey: "expired-export",
    })).resolves.toMatchObject({
      ok: false,
      error: {
        code: "operation_unsupported",
        reason: "idempotency_receipt_unavailable",
      },
    });
    expect(durableSnapshot.extensions).toEqual([{
      key: `${OPEN.identity.runId}:export_company:expired-export`,
      input: "{}",
      status: "indeterminate",
      reason: "idempotency_receipt_unavailable",
    }]);
    expect(durableSnapshot.operationResults).toEqual({});

    const retriedAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const retried = new CapabilitySemanticToolRuntime({
      adapter: retriedAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["portability:export"],
      now: () => 2_001,
    });
    await expect(retried.invoke({
      operationId: "export_company",
      input: {},
      idempotencyKey: "expired-export",
    })).resolves.toMatchObject({
      ok: false,
      error: {
        code: "operation_unsupported",
        reason: "idempotency_receipt_unavailable",
      },
    });
    expect(durableSnapshot.operationResults).toEqual({});

    const authoritativeExport = {
      schema: "paperclip.capability.mock-export.v1",
      company: { id: "company-1", name: "Originally Exported Company" },
      taskCount: 1,
      actorCount: 1,
    };
    const resolvingAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const resolving = new CapabilitySemanticToolRuntime({
      adapter: resolvingAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["portability:export"],
      resolveExpiredExtensionReceipt: async () => ({ value: authoritativeExport }),
      now: () => 3_001,
    });
    await expect(resolving.invoke({
      operationId: "export_company",
      input: {},
      idempotencyKey: "expired-export",
    })).resolves.toMatchObject({
      ok: true,
      operationResultId: "tool-result-1",
      value: authoritativeExport,
    });
    expect(durableSnapshot.extensions[0]).toMatchObject({
      status: "completed",
      resultId: "tool-result-1",
    });
  });

  it("adopts an authoritative completion that wins the recovery publication race", async () => {
    const authoritative = {
      action: "admin-publication-race",
      applied: true,
    };
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 1,
      operationResults: { "tool-result-1": authoritative },
      extensions: [{
        key: `${OPEN.identity.runId}:administer_company:publication-race`,
        input: '{"action":"admin-publication-race","payload":"Admin body"}',
        status: "completed",
        resultId: "tool-result-1",
        execution: {
          value: authoritative,
          commandResult: null,
          entityRefs: ["company:company-1"],
        },
      }],
    };
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => structuredClone(durableSnapshot),
      save: (_runId, snapshot) => { durableSnapshot = structuredClone(snapshot); },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({ role: "admin", scenarioGrants: ["company:admin"] });
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["company:admin"],
    });

    expect(restored.reconcileExpiredExtensionReceipt({
      operationId: "administer_company",
      input: { action: "admin-publication-race", payload: "Admin body" },
      idempotencyKey: "publication-race",
      value: {
        action: "admin-stale-observation",
        applied: true,
      },
      entityRefs: ["company:stale-observation"],
    })).toEqual({ resultId: "tool-result-1" });
    await expect(restored.invoke({
      operationId: "administer_company",
      input: { action: "admin-publication-race", payload: "Admin body" },
      idempotencyKey: "publication-race",
    })).resolves.toMatchObject({
      ok: true,
      operationResultId: "tool-result-1",
      value: authoritative,
    });
    expect(durableSnapshot.operationResults).toEqual({
      "tool-result-1": authoritative,
    });
  });

  it("resolves an expired mutable export receipt during a restored retry", async () => {
    const observedExport = {
      schema: "paperclip.capability.mock-export.v1",
      company: { id: "company-1", name: "Previously Exported Company" },
      taskCount: 1,
      actorCount: 1,
    };
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 0,
      operationResults: {},
      extensions: [{
        key: `${OPEN.identity.runId}:export_company:recovered-export`,
        input: "{}",
        status: "pending",
        ownerId: "terminated-exporter",
        leaseExpiresAtMs: 1_000,
        phase: "executing",
      }],
    };
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => structuredClone(durableSnapshot),
      save: (_runId, snapshot) => { durableSnapshot = structuredClone(snapshot); },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) return false;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({ scenarioGrants: ["portability:export"] });
    const restoredAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const resolveExpiredExtensionReceipt = vi.fn(async () => ({ value: observedExport }));
    const restored = new CapabilitySemanticToolRuntime({
      adapter: restoredAdapter,
      runId: OPEN.identity.runId,
      scenarioGrants: ["portability:export"],
      now: () => 1_001,
      resolveExpiredExtensionReceipt,
    });

    await expect(restored.invoke({
      operationId: "export_company",
      input: {},
      idempotencyKey: "recovered-export",
    })).resolves.toMatchObject({
      ok: true,
      operationResultId: "tool-result-1",
      value: observedExport,
    });
    expect(resolveExpiredExtensionReceipt).toHaveBeenCalledOnce();
    expect(durableSnapshot.extensions[0]).toMatchObject({
      status: "completed",
      resultId: "tool-result-1",
    });

    await restored.invoke({
      operationId: "export_company",
      input: {},
      idempotencyKey: "recovered-export",
    });
    expect(resolveExpiredExtensionReceipt).toHaveBeenCalledOnce();
  });

  it("allows only one restored runtime to reclaim an expired extension lease", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 0,
      operationResults: {},
      extensions: [{
        key: `${OPEN.identity.runId}:administer_company:contended-admin`,
        input: '{"action":"admin-contended","payload":"Admin body"}',
        status: "pending",
        ownerId: "terminated-executor",
        leaseExpiresAtMs: 1_000,
      }],
    };
    let successfulClaims = 0;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () => structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
          return false;
        }
        if (snapshot.extensions.some((extension) =>
          extension.status === "pending" &&
          extension.ownerId !== "terminated-executor" &&
          extension.phase === "reserved"
        )) successfulClaims += 1;
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({ role: "admin", scenarioGrants: ["company:admin"] });
    const serialized = base.adapter.serialize();
    const runtimes = [0, 1].map(() => {
      const adapter = CapabilityMockControlPlaneAdapter.restore(serialized, {
        semanticToolRuntimeStore: durableStore,
      });
      return new CapabilitySemanticToolRuntime({
        adapter,
        runId: OPEN.identity.runId,
        scenarioGrants: ["company:admin"],
        now: () => 1_001,
      });
    });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-contended", payload: "Admin body" },
      idempotencyKey: "contended-admin",
    } as const;

    const results = await Promise.all(
      runtimes.map((runtime) => runtime.invoke(invocation)),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({
          code: "operation_unsupported",
          reason: "idempotency_recovery_in_flight",
        }),
      }),
    ]);
    expect(successfulClaims).toBe(1);
  });

  it("preserves a durable extension lease when a stale runtime saves another result", async () => {
    let durableSnapshot: CapabilitySemanticToolRuntimeSnapshot | null = null;
    const durableStore: CapabilitySemanticToolRuntimeStore = {
      load: () =>
        durableSnapshot === null ? null : structuredClone(durableSnapshot),
      save: (_runId, snapshot) => {
        durableSnapshot = structuredClone(snapshot);
      },
      compareAndSwap: (_runId, expected, snapshot) => {
        if (JSON.stringify(durableSnapshot) !== JSON.stringify(expected)) {
          return false;
        }
        durableSnapshot = structuredClone(snapshot);
        return true;
      },
    };
    const base = await runtimeFor({ semanticToolRuntimeStore: durableStore });
    const staleAdapter = CapabilityMockControlPlaneAdapter.restore(
      base.adapter.serialize(),
      { semanticToolRuntimeStore: durableStore },
    );
    const staleRuntime = new CapabilitySemanticToolRuntime({
      adapter: staleAdapter,
      runId: OPEN.identity.runId,
    });
    const pendingKey = `${OPEN.identity.runId}:administer_company:owned-elsewhere`;
    durableSnapshot = {
      schema: "paperclip.capability.semantic-tool-runtime.v1",
      resultSequence: 0,
      operationResults: {},
      extensions: [{
        key: pendingKey,
        input: '{"action":"admin-owned","payload":"Admin body"}',
        status: "pending",
        ownerId: "other-runtime",
        leaseExpiresAtMs: 30_000,
      }],
    };

    await expect(staleRuntime.invoke({
      operationId: "get_task_context",
      input: {},
    })).resolves.toMatchObject({ ok: true });

    expect(durableSnapshot.extensions).toEqual([
      expect.objectContaining({
        key: pendingKey,
        status: "pending",
        ownerId: "other-runtime",
      }),
    ]);
  });

  it("rejects incomplete or malformed restored extension executions", async () => {
    const { adapter, runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
    });
    await runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-1", payload: "Admin body" },
      idempotencyKey: "admin-company-1",
    });

    for (const mutate of [
      (execution: Record<string, unknown>) => delete execution.value,
      (execution: Record<string, unknown>) => {
        execution.commandResult = { disposition: "applied" };
      },
    ]) {
      const snapshot = JSON.parse(adapter.serialize()) as {
        semanticToolRuntimes: Record<
          string,
          { extensions: Array<{ execution: Record<string, unknown> }> }
        >;
      };
      const execution =
        snapshot.semanticToolRuntimes[OPEN.identity.runId]!.extensions[0]!
          .execution;
      mutate(execution);
      expect(() =>
        CapabilityMockControlPlaneAdapter.restore(JSON.stringify(snapshot)),
      ).toThrow("semantic tool runtime for run-tools is invalid");
    }
  });

  it("rejects restored extension receipts that disagree with inspection", async () => {
    const { adapter, runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
    });
    const result = await runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-1", payload: "Admin body" },
      idempotencyKey: "admin-company-1",
    });
    if (!result.ok) throw new Error("expected extension success");

    const snapshot = JSON.parse(adapter.serialize()) as {
      semanticToolRuntimes: Record<
        string,
        { operationResults: Record<string, unknown> }
      >;
    };
    snapshot.semanticToolRuntimes[OPEN.identity.runId]!
      .operationResults[result.operationResultId] = { applied: false };

    expect(() =>
      CapabilityMockControlPlaneAdapter.restore(JSON.stringify(snapshot)),
    ).toThrow("semantic tool runtime for run-tools is invalid");
  });

  it("rejects a restored result sequence that can reuse a prior result id", async () => {
    const { adapter, runtime } = await runtimeFor({
      role: "admin",
      scenarioGrants: ["company:admin"],
    });
    const result = await runtime.invoke({
      operationId: "administer_company",
      input: { action: "admin-1", payload: "Admin body" },
      idempotencyKey: "admin-company-1",
    });
    expect(result).toMatchObject({ operationResultId: "tool-result-1" });

    const snapshot = JSON.parse(adapter.serialize()) as {
      semanticToolRuntimes: Record<string, { resultSequence: number }>;
    };
    snapshot.semanticToolRuntimes[OPEN.identity.runId]!.resultSequence = 0;
    expect(() =>
      CapabilityMockControlPlaneAdapter.restore(JSON.stringify(snapshot)),
    ).toThrow("semantic tool runtime for run-tools is invalid");
  });

  it("serializes concurrent retries for required-idempotency extensions", async () => {
    const { runtime } = await runtimeFor({ role: "admin", scenarioGrants: ["company:admin"] });
    const invocation = {
      operationId: "administer_company",
      input: { action: "admin-concurrent", payload: "Admin body" },
      idempotencyKey: "admin-company-concurrent",
    } as const;

    const [first, replay] = await Promise.all([
      runtime.invoke(invocation),
      runtime.invoke(invocation),
    ]);
    expect(first).toMatchObject({ ok: true });
    expect(replay).toMatchObject({ ok: true });
    if (!first.ok || !replay.ok) throw new Error("expected extension success");
    expect(replay.operationResultId).toBe(first.operationResultId);

    const [accepted, conflicting] = await Promise.all([
      runtime.invoke({ ...invocation, idempotencyKey: "shared-key" }),
      runtime.invoke({
        ...invocation,
        input: { action: "admin-concurrent", payload: "Different body" },
        idempotencyKey: "shared-key",
      }),
    ]);
    expect(accepted).toMatchObject({ ok: true });
    expect(conflicting).toMatchObject({
      ok: false,
      error: { code: "input_invalid", reason: "idempotency_key_conflict" },
    });
  });
});

describe("Capability security policy", () => {
  it("separates model-only secret delivery from every observable result boundary", async () => {
    expectTypeOf<CapabilityModelToolSuccess>().not.toMatchTypeOf<CapabilityToolSuccess>();

    const secret = "CAPABILITY_SECRET_SENTINEL_f42d4fbc";
    const { adapter, runtime } = await runtimeFor({
      scenarioGrants: ["secrets:values:read"],
      policy: { allowSecretValueAccess: true },
      resolveSecretValue: (name) => name === "DEPLOY_TOKEN" ? secret : null,
    });
    expect(runtime.visibleTools().tools.map((tool) => tool.operationId)).toContain("read_secret_value");
    const result = await runtime.invoke({
      operationId: "read_secret_value",
      input: { name: "DEPLOY_TOKEN" },
    });
    expect(result).toMatchObject({
      ok: true,
      value: { name: "DEPLOY_TOKEN", value: "[SECRET_VALUE]" },
    });
    if (!result.ok) throw new Error("expected secret read success");
    expect(result.authorization.redactions).toEqual([
      { path: "$.value", replacement: "[SECRET_VALUE]" },
    ]);
    expect(adapter.loadSemanticToolRuntime(OPEN.identity.runId)?.extensions)
      .toEqual([]);

    const inspected = await runtime.invoke({
      operationId: "inspect_operation_result",
      input: { operationResultId: result.operationResultId },
    });
    expect(inspected).toMatchObject({ ok: true, value: { value: "[SECRET_VALUE]" } });

    const modelDelivery = await runtime.invokeForModel({
      operationId: "read_secret_value",
      input: { name: "DEPLOY_TOKEN" },
    });
    expect(modelDelivery.readModelResult()).toMatchObject({
      schema: "paperclip.capability.model-tool-result.v1",
      ok: true,
      value: { name: "DEPLOY_TOKEN", value: secret },
    });
    expect(modelDelivery.observableResult).toMatchObject({
      schema: "paperclip.capability.tool-result.v1",
      ok: true,
      value: { name: "DEPLOY_TOKEN", value: "[SECRET_VALUE]" },
    });

    const observablePayloads = {
      publicInvocation: result,
      trace: { toolResult: modelDelivery },
      snapshot: structuredClone(modelDelivery),
      browser: { toolResult: modelDelivery.observableResult },
      authorization: runtime.authorizationRecords(),
    };
    expect(JSON.stringify(observablePayloads)).not.toContain(secret);

    const failing = await runtimeFor({
      scenarioGrants: ["secrets:values:read"],
      policy: { allowSecretValueAccess: true },
      resolveSecretValue: () => {
        throw new Error(`resolver rejected ${secret}`);
      },
    });
    const failedDelivery = await failing.runtime.invokeForModel({
      operationId: "read_secret_value",
      input: { name: "DEPLOY_TOKEN" },
    });
    expect(failedDelivery.observableResult).toMatchObject({
      ok: false,
      error: { code: "operation_unsupported", reason: "mock_operation_rejected" },
    });
    expect(JSON.stringify({
      error: failedDelivery,
      authorization: failing.runtime.authorizationRecords(),
    })).not.toContain(secret);

    let unclaimedResolverCalls = 0;
    const ungranted = await runtimeFor({
      scenarioGrants: ["secrets:values:read"],
      resolveSecretValue: () => {
        unclaimedResolverCalls += 1;
        return secret;
      },
    });
    expect(ungranted.runtime.visibleTools().tools.map((tool) => tool.operationId)).not.toContain("read_secret_value");
    const unclaimedDelivery = await ungranted.runtime.invokeForModel({
      operationId: "read_secret_value",
      input: { name: "DEPLOY_TOKEN" },
    });
    expect(unclaimedDelivery.readModelResult()).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "secret_value_access_disabled" },
    });
    expect(unclaimedResolverCalls).toBe(0);
    expect(JSON.stringify(unclaimedDelivery)).not.toContain(secret);
  });

  it("prohibits self approval even with the role and explicit decision claim", async () => {
    const approval: CapabilityFixtureApproval = {
      id: "approval-self",
      companyId: "company-1",
      taskIds: ["task-1"],
      type: "request_board_approval",
      status: "pending",
      requestedByActorId: "actor-1",
      payload: { summary: "self requested" },
      decisionNote: null,
      comments: [],
      createdAt: "2026-08-09T00:00:00.000Z",
      decidedAt: null,
    };
    const { adapter, runtime } = await runtimeFor({
      role: "approver",
      scenarioGrants: ["governance:approvals:decide"],
      seed: { approvals: [approval] },
    });
    const result = await runtime.invoke({
      operationId: "decide_approval",
      input: { approvalId: "approval-self", decision: "approved", note: "self approve" },
      idempotencyKey: "self-decision",
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "self_approval_conflict" },
    });
    expect(adapter.snapshot().approvals[0]?.status).toBe("pending");
  });

  it("keeps the generic escape hatch test-only, explicitly granted, and allowlisted", async () => {
    const denied = await runtimeFor({ workMode: "skill_test", scenarioGrants: ["test:generic_api_request"] });
    expect(denied.runtime.visibleTools().tools.map((tool) => tool.operationId)).not.toContain("generic_api_request");

    const { runtime } = await runtimeFor({
      workMode: "skill_test",
      scenarioGrants: ["test:generic_api_request"],
      policy: {
        allowGenericEscapeHatch: true,
        genericEscapeHatchAllowlist: [{ method: "GET", path: "/mock/health" }],
      },
    });
    expect(runtime.visibleTools().tools.map((tool) => tool.operationId)).toContain("generic_api_request");
    const allowed = await runtime.invoke({
      operationId: "generic_api_request",
      input: { method: "GET", path: "/mock/health", headers: { authorization: "Bearer not-forwarded" } },
      idempotencyKey: "escape-1",
    });
    expect(allowed).toMatchObject({ ok: true, value: { status: 200, body: null } });
    expect(JSON.stringify(allowed)).not.toContain("not-forwarded");

    const blocked = await runtime.invoke({
      operationId: "generic_api_request",
      input: { method: "POST", path: "/api/companies" },
      idempotencyKey: "escape-2",
    });
    expect(blocked).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "generic_escape_hatch_target_denied" },
    });
  });

  it("supports optional output and schemaBlocks on finish_task while validating bad dataJson", async () => {
    const { adapter, runtime } = await runtimeFor({
      seed: {
        tasks: [{
          id: "task-1",
          companyId: "company-1",
          identifier: "MCK-1",
          title: "Structured runtime finish",
          description: null,
          status: "todo",
          priority: "high",
          workMode: "standard",
          resultSchemaRef: "finding@1",
          resultSchema: {
            type: "object",
            required: ["severity", "title"],
            additionalProperties: false,
            properties: {
              severity: { enum: ["low", "medium", "high"] },
              title: { type: "string", minLength: 1 },
            },
          },
          parentId: null,
          assigneeActorId: "actor-1",
          checkoutRunId: null,
          executionRunId: null,
          startedAt: null,
          completedAt: null,
        }],
      },
    });
    const invalidJson = await runtime.invoke({
      operationId: "finish_task",
      input: {
        summary: "Bad JSON",
        schemaBlocks: [{ schema: "finding", version: 1, dataJson: "{not-json" }],
      },
      idempotencyKey: "finish-bad-json",
    });
    expect(invalidJson).toMatchObject({
      ok: false,
      error: { code: "input_invalid" },
    });
    expect(adapter.snapshot().tasks[0]?.status).toBe("in_progress");

    const overflowResult = await runtime.invoke({
      operationId: "finish_task",
      input: {
        summary: "Too many blocks",
        schemaBlocks: Array.from({ length: 33 }, (_, idx) => ({
          schema: "test-report",
          version: 1,
          data: { passed: true, total: idx + 1 },
        })),
      },
      idempotencyKey: "finish-overflow",
    });
    expect(overflowResult).toMatchObject({
      ok: false,
      error: { code: "input_invalid" },
    });
    expect(adapter.snapshot().tasks[0]?.status).toBe("in_progress");

    const okResult = await runtime.invoke({
      operationId: "finish_task",
      input: {
        summary: "Completed with structured output and block",
        output: { severity: "low", title: "Runtime verified" },
        schemaBlocks: [{ schema: "test-report", version: 1, dataJson: '{"passed":true,"total":2}' }],
      },
      idempotencyKey: "finish-valid-json",
    });
    expect(okResult).toMatchObject({ ok: true });
    expect(adapter.snapshot().tasks[0]).toMatchObject({
      status: "done",
      schemaBlocks: [
        { schema: "test-report", version: 1, data: { passed: true, total: 2 } },
        { schema: "finding", version: 1, data: { severity: "low", title: "Runtime verified" } },
      ],
    });
  });
});
