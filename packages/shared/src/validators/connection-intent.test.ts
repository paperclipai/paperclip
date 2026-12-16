import { describe, expect, it } from "vitest";
import {
  connectionIntentPayloadSchema,
  connectionIntentResultSchema,
  connectionRequestInputSchema,
  connectionsSearchInputSchema,
  createIssueThreadInteractionSchema,
  isSatisfiedConnectionIntent,
  projectRepairedAiAuthInterruption,
} from "../index.js";

const agentId = "11111111-1111-4111-8111-111111111111";

describe("connection intent contracts", () => {
  it("accepts bounded exact access requests without caller-supplied agent identity", () => {
    expect(connectionRequestInputSchema.parse({ service: "composio", connectionId: agentId, toolNames: ["COMPOSIO_SEARCH_TOOLS"] })).toMatchObject({ connectionId: agentId });
    expect(connectionRequestInputSchema.safeParse({ service: "composio", toolNames: ["read", "read"] }).success).toBe(false);
    expect(connectionRequestInputSchema.safeParse({ service: "composio", toolNames: Array.from({ length: 21 }, (_, i) => `tool-${i}`) }).success).toBe(false);
    expect(connectionRequestInputSchema.safeParse({ service: "composio", agentId }).success).toBe(false);
  });
  it("accepts the versioned server-authored payload and safe phases", () => {
    expect(connectionIntentPayloadSchema.parse({
      version: 1,
      serviceSlug: "notion",
      serviceName: "Notion",
      serviceLogoUrl: "https://example.test/notion.svg",
      requestingAgentId: agentId,
      requestingAgentName: "Researcher",
      phase: "requested",
    })).toMatchObject({ serviceSlug: "notion", phase: "requested" });
  });

  it("rejects credentials, authorization URLs, and unknown phases in thread payloads", () => {
    const base = {
      version: 1,
      serviceSlug: "notion",
      serviceName: "Notion",
      requestingAgentId: agentId,
      requestingAgentName: "Researcher",
      phase: "requested",
    };
    expect(connectionIntentPayloadSchema.safeParse({ ...base, credential: "secret" }).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse({ ...base, authorizationUrl: "https://oauth.test" }).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse({ ...base, phase: "connected" }).success).toBe(false);
  });

  it("keeps queued agent setup markers server-owned and limited to AI cards", () => {
    const payload = { version: 1, serviceSlug: "openrouter", serviceName: "OpenRouter", requestingAgentId: agentId,
      requestingAgentName: "Reviewer", phase: "requested", agentSetup: true };
    expect(connectionIntentPayloadSchema.safeParse({ ...payload, purpose: "ai" }).success).toBe(true);
    expect(connectionIntentPayloadSchema.safeParse({ ...payload, purpose: "ai", agentSetupOperationId: agentId }).success).toBe(true);
    expect(connectionIntentPayloadSchema.safeParse({ ...payload, agentSetup: undefined, purpose: "ai", agentSetupOperationId: agentId }).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse(payload).success).toBe(false);
    expect(connectionRequestInputSchema.safeParse({ service: "openrouter", agentSetup: true }).success).toBe(false);
    expect(connectionRequestInputSchema.safeParse({ service: "openrouter", agentSetupOperationId: agentId }).success).toBe(false);
  });

  it("validates terminal outcomes independently from payload state", () => {
    expect(connectionIntentResultSchema.parse({
      version: 1,
      outcome: "connected",
      connectionId: "22222222-2222-4222-8222-222222222222",
    }).outcome).toBe("connected");
    expect(connectionIntentResultSchema.parse({ version: 1, outcome: "declined" }).outcome).toBe("declined");
  });

  it("bounds the server-authored grant and rejects duplicate or unreviewable tools", () => {
    const tool = { catalogEntryId: agentId, toolName: "search", versionHash: "v1", permission: "allowed" };
    const base = { version: 1, serviceSlug: "composio", serviceName: "Composio", requestingAgentId: agentId,
      requestingAgentName: "CEO", phase: "requested" };
    const payload = (tools: unknown[]) => ({ ...base, accessRequest: { connectionId: agentId, connectionName: "Account", tools } });
    expect(connectionIntentPayloadSchema.safeParse(payload([tool])).success).toBe(true);
    const catalog = Array.from({ length: 46 }, (_, i) => ({ ...tool,
      catalogEntryId: `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`, toolName: `tool_${i}` }));
    expect(connectionIntentPayloadSchema.safeParse(payload(catalog)).success).toBe(true);
    expect(connectionIntentPayloadSchema.safeParse(payload([])).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse(payload([tool, tool])).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse(payload([{ ...tool, versionHash: "" }])).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse(payload([{ ...tool, permission: "allow_all" }])).success).toBe(false);
  });

  it("binds a saved OAuth audience to a connection without accepting credentials", () => {
    const base = { version: 1, serviceSlug: "github", serviceName: "GitHub", requestingAgentId: agentId,
      requestingAgentName: "Onboarding", phase: "authorizing" };
    const setupAccess = { connectionId: agentId, access: "all_agents" };
    expect(connectionIntentPayloadSchema.parse({ ...base, setupAccess }).setupAccess).toEqual(setupAccess);
    expect(connectionIntentPayloadSchema.safeParse({ ...base, setupAccess: { ...setupAccess, token: "secret" } }).success).toBe(false);
    expect(connectionIntentPayloadSchema.safeParse({ ...base, setupAccess: { access: "all_agents" } }).success).toBe(false);
  });

  it("keeps generic interaction creation closed to the server-owned kind", () => {
    expect(createIssueThreadInteractionSchema.safeParse({
      kind: "connection_intent",
      payload: {
        version: 1,
        serviceSlug: "notion",
        serviceName: "Notion",
        requestingAgentId: agentId,
        requestingAgentName: "Researcher",
        phase: "requested",
      },
    }).success).toBe(false);
  });

  it("normalizes canonical search and request tool inputs", () => {
    expect(connectionsSearchInputSchema.parse({ query: "  notion  " })).toEqual({ query: "notion" });
    expect(connectionRequestInputSchema.parse({ service: " notion " })).toEqual({ service: "notion" });
  });
  it("accepts long natural-language searches while bounding input size", () => {
    const query = "Please help me find a connection. ".repeat(30) + "AgentMail inbox";
    expect(connectionsSearchInputSchema.parse({ query }).query).toBe(query);
    expect(connectionsSearchInputSchema.safeParse({ query: "x".repeat(4001) }).success).toBe(false);
  });

  it("classifies satisfied AI connection intents and clears repaired authentication projections", () => {
    expect(isSatisfiedConnectionIntent(
      { status: "accepted", payload: { purpose: "ai" } },
      { purpose: "ai", excludeAgentSetup: true },
    )).toBe(true);
    expect(isSatisfiedConnectionIntent(
      { status: "expired", payload: { purpose: "ai" }, result: { outcome: "expired", connectionId: agentId } },
      { purpose: "ai", excludeAgentSetup: true },
    )).toBe(true);
    expect(isSatisfiedConnectionIntent(
      { status: "accepted", payload: { purpose: "ai", agentSetup: true } },
      { purpose: "ai", excludeAgentSetup: true },
    )).toBe(false);
    expect(isSatisfiedConnectionIntent(
      { status: "expired", payload: { purpose: "ai" }, result: { outcome: "expired" } },
      { purpose: "ai", excludeAgentSetup: true },
    )).toBe(false);

    const baseInterruption = {
      intentId: null,
      responsibility: "user" as const,
      state: "waiting_for_user" as const,
      nextRetryAt: null,
      canRetry: false,
      userAction: "reconnect" as const,
      sourceRunIds: [agentId],
      observedRunId: agentId,
      providerFailure: {
        schema: "paperclip.provider-failure.v1" as const,
        provider: "anthropic",
        phase: "turn" as const,
        category: "authentication" as const,
        retryability: "requires_action" as const,
        message: "Not logged in",
      },
    };
    expect(projectRepairedAiAuthInterruption(baseInterruption)).toMatchObject({
      responsibility: "system",
      state: "resolved",
      userAction: null,
      canRetry: false,
    });
    expect(projectRepairedAiAuthInterruption(baseInterruption).providerFailure).toBeUndefined();
    expect(projectRepairedAiAuthInterruption({
      ...baseInterruption,
      recoveryStep: "saving_previous_files",
    })).toMatchObject({
      responsibility: "system",
      state: "failed",
      userAction: null,
      recoveryStep: "saving_previous_files",
    });
  });
});
