import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
  aiProviderCatalogResultSchema,
  aiProviderPluginManagedHarnessSchema,
  readProviderFailure,
} from "@paperclipai/shared";
import {
  AiProviderBudgetExhaustedError,
  assertSingleAgentStarterBindingInTransaction,
  findExhaustedBoundAiProviderPluginKey,
  findPoolSingleAgentStarterPluginKey,
  findSingleAgentStarterPluginKey,
  hasConflictingSingleAgentStarterBinding,
  isAiProviderBudgetExhaustedError,
  isAiProviderBudgetExhaustedMessage,
  shouldCheckAiProviderBudgetExhaustion,
  SINGLE_AGENT_STARTER_LIMIT_ERROR_CODE,
} from "../services/ai-provider-exhaustion-signal.js";
import {
  aiProviderPluginService,
  resetAiProviderPluginCachesForTest,
} from "../services/ai-provider-plugin.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { projectTaskInterruption } from "../services/task-interruption-presentation.js";

function createQueryChain<T>(rows: T[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  chain.then = (resolve: (value: T[]) => unknown, reject?: (err: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

describe("ai-provider plugin generic budget exhaustion & onboarding contracts", () => {
  beforeEach(() => {
    resetAiProviderPluginCachesForTest();
  });

  it("accepts hideFromProviderPicker, onboardingAutoAssign, and budgetExhausted in shared schemas", () => {
    const managedHarness = aiProviderPluginManagedHarnessSchema.parse({
      baseHarness: "opencode_local",
      label: "Managed Provider",
      hideFromPlugins: true,
      hideModelSelector: true,
      autoEnable: true,
      hideFromProviderPicker: true,
      onboardingAutoAssign: true,
    });
    expect(managedHarness.hideFromProviderPicker).toBe(true);
    expect(managedHarness.onboardingAutoAssign).toBe(true);

    const catalog = aiProviderCatalogResultSchema.parse({
      available: false,
      reason: "Provider budget exhausted.",
      budgetExhausted: true,
      models: [],
    });
    expect(catalog.budgetExhausted).toBe(true);
  });

  it("matches generic budget-exhausted runtime error messages and checkable provider failure codes", () => {
    expect(isAiProviderBudgetExhaustedMessage("ai_provider_budget_exhausted")).toBe(true);
    expect(isAiProviderBudgetExhaustedMessage("budget_exceeded: spending limit reached")).toBe(true);
    expect(isAiProviderBudgetExhaustedMessage("Temporary upstream 503 error")).toBe(false);
    expect(isAiProviderBudgetExhaustedMessage(null)).toBe(false);

    expect(shouldCheckAiProviderBudgetExhaustion(null)).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion(undefined)).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("adapter_failed")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("provider_quota")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("acpx_turn_failed")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("acpx_auth_required")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("codex_auth_required")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("native_provider_terminal_failed")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("provider_session_open_rejected")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("native_session_interrupted")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("provider_invalid_credentials")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("provider_rate_limited")).toBe(true);
    expect(shouldCheckAiProviderBudgetExhaustion("cancelled")).toBe(false);
    expect(shouldCheckAiProviderBudgetExhaustion("configuration_incomplete")).toBe(false);
  });

  it("throws AiProviderBudgetExhaustedError and publishes ai_provider.budget_exhausted when catalog reports budgetExhausted", async () => {
    const pluginRow = {
      id: "plugin-row-1",
      pluginKey: "example.plugin-managed-ai",
      status: "ready",
      manifestJson: {
        capabilities: ["ai.providers.provide"],
        aiProvider: {
          name: "Managed Provider",
          description: "Hosted inference",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
      },
    };
    const db = {
      select: vi.fn(() => createQueryChain([pluginRow])),
    } as never;

    const workerManager = {
      isRunning: vi.fn(() => true),
      call: vi.fn(async (_pluginId: string, method: string) => {
        if (method === "getAiProviderCatalog") {
          return {
            available: false,
            budgetExhausted: true,
            reason: "Credit limit reached.",
            models: [],
          };
        }
        throw new Error(`Unexpected method ${method}`);
      }),
    } as never;

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents("company-1", (event) => {
      events.push({ type: event.type, payload: event.payload });
    });

    try {
      let caught: unknown;
      try {
        await aiProviderPluginService(db, workerManager).prepareRuntime(
          "example.plugin-managed-ai",
          {
            companyId: "company-1",
            connectionId: "conn-1",
            grantId: "grant-1",
            agentId: "agent-1",
            protocol: "chat",
            isProbe: false,
          },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AiProviderBudgetExhaustedError);
      expect(isAiProviderBudgetExhaustedError(caught)).toBe(true);
      expect((caught as AiProviderBudgetExhaustedError).code).toBe(
        AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
      );
      expect((caught as AiProviderBudgetExhaustedError).pluginKey).toBe(
        "example.plugin-managed-ai",
      );
      expect((caught as AiProviderBudgetExhaustedError).connectionId).toBe("conn-1");
      expect(events).toContainEqual({
        type: "ai_provider.budget_exhausted",
        payload: {
          pluginKey: "example.plugin-managed-ai",
          agentId: "agent-1",
        },
      });
    } finally {
      unsubscribe();
    }
  });

  it("throws AiProviderBudgetExhaustedError when prepareAiProviderRuntime rejects with a budget error", async () => {
    const pluginRow = {
      id: "plugin-row-2",
      pluginKey: "example.plugin-managed-ai",
      status: "ready",
      manifestJson: {
        capabilities: ["ai.providers.provide"],
        aiProvider: {
          name: "Managed Provider",
          description: "Hosted inference",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
      },
    };
    const db = {
      select: vi.fn(() => createQueryChain([pluginRow])),
    } as never;

    const workerManager = {
      isRunning: vi.fn(() => true),
      call: vi.fn(async (_pluginId: string, method: string) => {
        if (method === "getAiProviderCatalog") {
          return {
            available: true,
            budgetExhausted: false,
            models: [{ id: "openai/gpt-5", label: "GPT-5" }],
          };
        }
        if (method === "prepareAiProviderRuntime") {
          throw new Error("budget_exceeded: spending limit reached");
        }
        throw new Error(`Unexpected method ${method}`);
      }),
    } as never;

    await expect(
      aiProviderPluginService(db, workerManager).prepareRuntime(
        "example.plugin-managed-ai",
        {
          companyId: "company-1",
          connectionId: "conn-1",
          grantId: "grant-1",
          agentId: "agent-1",
          protocol: "chat",
          isProbe: false,
        },
      ),
    ).rejects.toBeInstanceOf(AiProviderBudgetExhaustedError);
  });

  it("queries only the agent's bound AI provider plugin in findExhaustedBoundAiProviderPluginKey", async () => {
    const selectQueue: unknown[][] = [
      [
        {
          config: {
            ai: {
              provider: "openai",
              method: "api_key",
              routing: {
                kind: "plugin",
                pluginKey: "example.plugin-managed-ai",
                protocol: "chat",
                models: [],
              },
            },
          },
        },
      ],
      [
        {
          id: "plugin-row-bound",
          manifestJson: {
            capabilities: ["ai.providers.provide"],
            aiProvider: {
              name: "Managed Provider",
              description: "Hosted inference",
              protocol: "chat",
              harnesses: ["opencode_local"],
            },
          },
        },
      ],
    ];
    const db = {
      select: vi.fn(() => createQueryChain(selectQueue.shift() ?? [])),
    } as never;

    const call = vi.fn(async (pluginId: string, method: string) => {
      if (pluginId === "plugin-row-bound" && method === "getAiProviderCatalog") {
        return {
          available: false,
          budgetExhausted: true,
          models: [],
        };
      }
      throw new Error(`Unexpected worker call to ${pluginId}:${method}`);
    });
    const workerManager = {
      isRunning: vi.fn((pluginId: string) => pluginId === "plugin-row-bound"),
      call,
    } as never;

    const exhaustedPluginKey = await findExhaustedBoundAiProviderPluginKey(db, workerManager, {
      companyId: "company-1",
      runtimeConfig: {
        aiConnection: {
          connectionId: "conn-managed",
          grantId: "grant-managed",
          provider: "openai",
          method: "api_key",
          mode: "shared",
        },
      },
    });

    expect(exhaustedPluginKey).toBe("example.plugin-managed-ai");
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("plugin-row-bound", "getAiProviderCatalog", {});
  });

  it("returns null when the agent is not bound to an exhausted AI provider plugin", async () => {
    const db = {
      select: vi.fn(() => createQueryChain([])),
    } as never;
    const call = vi.fn();
    const workerManager = {
      isRunning: vi.fn(() => true),
      call,
    } as never;

    const result = await findExhaustedBoundAiProviderPluginKey(db, workerManager, {
      companyId: "company-1",
      runtimeConfig: {},
    });
    expect(result).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("uses resolvedConnectionId for pooled runs instead of the router pool id", async () => {
    const selectQueue: unknown[][] = [
      [
        {
          config: {
            ai: {
              provider: "openai",
              method: "api_key",
              routing: {
                kind: "plugin",
                pluginKey: "example.plugin-pooled-ai",
                protocol: "chat",
                models: [],
              },
            },
          },
        },
      ],
      [
        {
          id: "plugin-row-pooled",
          manifestJson: {
            capabilities: ["ai.providers.provide"],
            aiProvider: {
              name: "Pooled Provider",
              description: "Pooled hosted inference",
              protocol: "chat",
              harnesses: ["opencode_local"],
            },
          },
        },
      ],
    ];
    const db = {
      select: vi.fn(() => createQueryChain(selectQueue.shift() ?? [])),
    } as never;
    const call = vi.fn(async () => ({
      available: false,
      budgetExhausted: true,
      models: [],
    }));
    const workerManager = {
      isRunning: vi.fn((pluginId: string) => pluginId === "plugin-row-pooled"),
      call,
    } as never;

    const exhaustedPluginKey = await findExhaustedBoundAiProviderPluginKey(
      db,
      workerManager,
      {
        companyId: "company-1",
        runtimeConfig: {
          aiConnection: {
            mode: "router",
            routerConnectionId: "pool-1",
          },
        },
      },
      "conn-pool-member-1",
    );

    expect(exhaustedPluginKey).toBe("example.plugin-pooled-ai");
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("plugin-row-pooled", "getAiProviderCatalog", {});
  });

  it("enforces single-agent starter limit for hideFromProviderPicker + onboardingAutoAssign plugins", async () => {
    const starterConnection = {
      id: "conn-starter-1",
      config: {
        ai: {
          provider: "openai",
          method: "api_key",
          routing: {
            kind: "plugin",
            pluginKey: "example.starter-ai",
            protocol: "chat",
            models: [],
          },
        },
      },
    };
    const starterPluginRow = {
      manifestJson: {
        capabilities: ["ai.providers.provide"],
        aiProvider: {
          name: "Starter AI",
          description: "Starter inference",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Starter AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
        },
      },
    };

    // Detects starter plugin key.
    const dbDetect = { select: vi.fn(() => createQueryChain([starterPluginRow])) } as never;
    expect(await findSingleAgentStarterPluginKey(dbDetect, starterConnection)).toBe("example.starter-ai");

    // Re-saving the same first agent in the same company is allowed.
    const sameAgentQueue: unknown[][] = [
      [starterPluginRow],
      [{ id: "conn-starter-1" }],
      [{ id: "agent-1", runtimeConfig: { aiConnection: { connectionId: "conn-starter-1" } } }],
    ];
    const dbSame = { select: vi.fn(() => createQueryChain(sameAgentQueue.shift() ?? [])) } as never;
    expect(await hasConflictingSingleAgentStarterBinding(dbSame, "company-1", starterConnection, "agent-1")).toBe(false);

    // Binding a second agent in the same company conflicts with the existing active starter agent.
    const secondAgentQueue: unknown[][] = [
      [starterPluginRow],
      [{ id: "conn-starter-1" }],
      [{ id: "agent-1", runtimeConfig: { aiConnection: { connectionId: "conn-starter-1" } } }],
    ];
    const dbSecond = { select: vi.fn(() => createQueryChain(secondAgentQueue.shift() ?? [])) } as never;
    expect(await hasConflictingSingleAgentStarterBinding(dbSecond, "company-1", starterConnection, "agent-2")).toBe(true);

    // Transactional assertion acquires a company+plugin advisory lock and rejects a second agent.
    const txQueue: unknown[][] = [
      [starterConnection],
      [starterPluginRow],
      [{ id: "conn-starter-1" }],
      [{ id: "agent-1", runtimeConfig: { aiConnection: { connectionId: "conn-starter-1" } } }],
    ];
    const execute = vi.fn().mockResolvedValue(undefined);
    const tx = {
      select: vi.fn(() => createQueryChain(txQueue.shift() ?? [])),
      execute,
    } as never;
    await expect(
      assertSingleAgentStarterBindingInTransaction(tx, {
        companyId: "company-1",
        targetAgentId: "agent-2",
        runtimeConfig: { aiConnection: { connectionId: "conn-starter-1" } },
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: SINGLE_AGENT_STARTER_LIMIT_ERROR_CODE },
    });
    expect(execute).toHaveBeenCalledTimes(1);

    // Connection pools containing a starter connection are detected with batched plugin queries and rejected.
    const batchedStarterPluginRow = {
      pluginKey: "example.starter-ai",
      manifestJson: starterPluginRow.manifestJson,
    };
    const secondMemberConnection = {
      id: "conn-starter-2",
      config: starterConnection.config,
    };
    const poolDetectQueue: unknown[][] = [[starterConnection, secondMemberConnection], [batchedStarterPluginRow]];
    const poolSelect = vi.fn(() => createQueryChain(poolDetectQueue.shift() ?? []));
    const dbPoolDetect = { select: poolSelect } as never;
    expect(
      await findPoolSingleAgentStarterPluginKey(dbPoolDetect, "company-1", [
        "conn-starter-1",
        "conn-starter-2",
      ]),
    ).toBe("example.starter-ai");
    expect(poolSelect).toHaveBeenCalledTimes(2);

    const poolTxQueue: unknown[][] = [
      [{ id: "pool-1", config: { aiRouter: { pluginKey: "example.router" } } }],
      [
        {
          config: {
            members: [
              { id: "m1", binding: { connectionId: "conn-starter-1", grantId: "grant-1", provider: "openai", method: "api_key", mode: "shared" } },
            ],
          },
        },
      ],
      [starterConnection],
      [batchedStarterPluginRow],
    ];
    const poolTx = {
      select: vi.fn(() => createQueryChain(poolTxQueue.shift() ?? [])),
      execute: vi.fn().mockResolvedValue(undefined),
    } as never;
    await expect(
      assertSingleAgentStarterBindingInTransaction(poolTx, {
        companyId: "company-1",
        targetAgentId: "agent-2",
        runtimeConfig: { aiConnection: { mode: "router", connectionId: "pool-1" } },
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: SINGLE_AGENT_STARTER_LIMIT_ERROR_CODE },
    });
  });

  it("projects ai_provider_budget_exhausted without Sign-in required and suppresses stale reconnect once the agent switches connections", () => {
    const issue = {
      id: "issue-1",
      companyId: "company-1",
      status: "blocked",
      assigneeAgentId: "agent-1",
      projectId: null,
    };

    // Exhausted plugin AI provider must not present as "Sign-in required" even
    // if a valid mid-run authentication providerFailure was attached.
    const rawMidRunAuthFailure = {
      schema: "paperclip.provider-failure.v1",
      provider: "openai",
      category: "authentication",
      retryability: "requires_action",
      phase: "turn",
      message: "402 key limit exceeded",
    };
    expect(readProviderFailure(rawMidRunAuthFailure)).not.toBeNull();
    const exhaustedPresentation = projectTaskInterruption(issue, {
      run: {
        id: "run-budget-1",
        agentId: "agent-1",
        status: "failed",
        scheduledRetryAt: null,
        errorCode: AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
        livenessState: "failed",
        resultJson: {
          aiProviderBudgetExhausted: {
            pluginKey: "example.starter-ai",
            connectionId: "conn-starter",
          },
          providerFailure: rawMidRunAuthFailure,
        },
      },
      agent: { status: "idle", pauseReason: null, aiConnectionId: "conn-starter" },
      paused: false,
      approval: false,
    });
    expect(exhaustedPresentation).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      userAction: null,
      retryWait: {
        reason: AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
      },
    });
    expect(exhaustedPresentation?.providerFailure).toBeUndefined();

    // Unchanged connection pool runs (where aiConnectionId resolves to the pool ID
    // from contextSnapshot.aiRouterSelection.poolId) must preserve reconnect prompts
    // and providerFailure details until the agent switches away from that pool.
    const pooledAuthRun = {
      id: "run-pool-auth",
      agentId: "agent-1",
      status: "failed",
      scheduledRetryAt: null,
      errorCode: "acpx_auth_required",
      livenessState: "failed",
      aiConnectionId: "pool-1",
      resultJson: {
        providerFailure: rawMidRunAuthFailure,
      },
    };
    const unchangedPoolPresentation = projectTaskInterruption(issue, {
      run: pooledAuthRun,
      agent: { status: "idle", pauseReason: null, aiConnectionId: "pool-1" },
      paused: false,
      approval: false,
    });
    expect(unchangedPoolPresentation).toMatchObject({
      responsibility: "user",
      state: "waiting_for_user",
      userAction: "reconnect",
      canRetry: true,
    });
    expect(unchangedPoolPresentation?.providerFailure).toMatchObject({
      provider: "openai",
      category: "authentication",
    });

    const switchedFromPoolPresentation = projectTaskInterruption(issue, {
      run: pooledAuthRun,
      agent: { status: "idle", pauseReason: null, aiConnectionId: "conn-claude-1" },
      paused: false,
      approval: false,
    });
    expect(switchedFromPoolPresentation).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      userAction: null,
    });
    expect(switchedFromPoolPresentation?.providerFailure).toBeUndefined();

    // Once the agent switches to a new AI connection, both a legacy
    // configuration_incomplete ("Sign-in required") failure and an exhausted
    // starter failure clear their stale provider/reconnect prompts.
    const legacyAuthRun = {
      id: "run-legacy-auth",
      agentId: "agent-1",
      status: "failed",
      scheduledRetryAt: null,
      errorCode: "configuration_incomplete",
      livenessState: "failed",
      resultJson: {
        configurationIncomplete: {
          reason: "ai_connection_unavailable",
          fingerprint: `ai:agent-1:user-1:${JSON.stringify({ connectionId: "conn-starter", provider: "openai" })}`,
        },
      },
    };
    expect(
      projectTaskInterruption(issue, {
        run: legacyAuthRun,
        agent: { status: "idle", pauseReason: null, aiConnectionId: "conn-starter" },
        paused: false,
        approval: false,
      }),
    ).toMatchObject({
      responsibility: "user",
      state: "waiting_for_user",
      userAction: "reconnect",
      canRetry: true,
    });
    expect(
      projectTaskInterruption(issue, {
        run: { ...legacyAuthRun, livenessState: "blocked" },
        agent: { status: "idle", pauseReason: null, aiConnectionId: "conn-claude-1" },
        paused: false,
        approval: false,
      }),
    ).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      userAction: null,
    });

    const supersededLegacy = projectTaskInterruption(issue, {
      run: legacyAuthRun,
      agent: { status: "idle", pauseReason: null, aiConnectionId: "conn-claude-1" },
      paused: false,
      approval: false,
    });
    expect(supersededLegacy).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      userAction: null,
    });
    expect(supersededLegacy?.retryWait).toBeUndefined();

    const supersededExhausted = projectTaskInterruption(issue, {
      run: {
        id: "run-budget-1",
        agentId: "agent-1",
        status: "failed",
        scheduledRetryAt: null,
        errorCode: AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
        livenessState: "failed",
        resultJson: {
          aiProviderBudgetExhausted: {
            pluginKey: "example.starter-ai",
            connectionId: "conn-starter",
          },
        },
      },
      agent: { status: "idle", pauseReason: null, aiConnectionId: "conn-claude-1" },
      paused: false,
      approval: false,
    });
    expect(supersededExhausted).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      userAction: null,
    });
    expect(supersededExhausted?.retryWait).toBeUndefined();
  });
});
