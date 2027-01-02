import { beforeEach, describe, expect, it, vi } from "vitest";

const { resolveResponsibleUserIdForActivity } = vi.hoisted(() => ({ resolveResponsibleUserIdForActivity: vi.fn() }));
vi.mock("../services/activity-log.js", () => ({ resolveResponsibleUserIdForActivity }));

const { createGatewaySessionAttribution, GATEWAY_SESSION_ATTRIBUTION_TTL_MS } = await import("../services/tool-gateway-session-attribution.js");

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const activity = (overrides: Record<string, unknown> = {}) => ({
  companyId: "company-1", actorType: "agent" as const, actorId: "agent-1", action: "tool_gateway.call_allowed",
  entityType: "issue", entityId: "issue-1", agentId: "agent-1", runId: RUN_ID, issueId: "issue-1", ...overrides,
});
const rows = { run: { id: RUN_ID, companyId: "company-1", agentId: "agent-1", issueId: "issue-1", projectId: null, routineId: null } };

describe("gateway session attribution", () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    clock = 1_000;
    resolveResponsibleUserIdForActivity.mockReset();
    resolveResponsibleUserIdForActivity.mockImplementation(async () => "resolved-user");
  });

  it("answers from the authenticated run user only while it is fresh", async () => {
    const attribution = createGatewaySessionAttribution<object>({} as never, now);
    const session = {};
    attribution.recordAuthentication(session, rows, " run-user ");
    expect(await attribution.responsibleUserId(session, activity())).toBe("run-user");
    expect(attribution.verifiedRows(session)).toBe(rows);
    expect(resolveResponsibleUserIdForActivity).not.toHaveBeenCalled();

    clock += GATEWAY_SESSION_ATTRIBUTION_TTL_MS;
    expect(attribution.verifiedRows(session)).toBeUndefined();
    expect(await attribution.responsibleUserId(session, activity())).toBe("resolved-user");
    expect(resolveResponsibleUserIdForActivity).toHaveBeenCalledTimes(1);
  });

  it("memoizes per attribution, ignores the action name and expires the memo", async () => {
    const attribution = createGatewaySessionAttribution<object>({} as never, now);
    const session = {};
    await attribution.responsibleUserId(session, activity());
    await attribution.responsibleUserId(session, activity({ action: "tool_gateway.call_completed" }));
    expect(resolveResponsibleUserIdForActivity).toHaveBeenCalledTimes(1);
    // Any field the resolver may read is part of the key.
    await attribution.responsibleUserId(session, activity({ agentApiKeyId: "key-1" }));
    await attribution.responsibleUserId(session, activity({ issueId: "issue-2" }));
    expect(resolveResponsibleUserIdForActivity).toHaveBeenCalledTimes(3);
    clock += GATEWAY_SESSION_ATTRIBUTION_TTL_MS;
    await attribution.responsibleUserId(session, activity());
    expect(resolveResponsibleUserIdForActivity).toHaveBeenCalledTimes(4);
  });

  it("never applies the run user to user actors, overrides, other runs or other sessions", async () => {
    const attribution = createGatewaySessionAttribution<object>({} as never, now);
    const session = {};
    attribution.recordAuthentication(session, rows, "run-user");
    expect(await attribution.responsibleUserId(session, activity({ actorType: "user", actorId: "user-1" }))).toBe("resolved-user");
    expect(await attribution.responsibleUserId(session, activity({ responsibleUserIdOverride: "override" }))).toBe("resolved-user");
    expect(await attribution.responsibleUserId(session, activity({ runId: "22222222-2222-4222-8222-222222222222" }))).toBe("resolved-user");
    expect(await attribution.responsibleUserId({}, activity())).toBe("resolved-user");
    expect(resolveResponsibleUserIdForActivity).toHaveBeenCalledTimes(4);
  });

  it("does not memoize a failed resolution", async () => {
    const attribution = createGatewaySessionAttribution<object>({} as never, now);
    const session = {};
    resolveResponsibleUserIdForActivity.mockRejectedValueOnce(new Error("read failed"));
    await expect(attribution.responsibleUserId(session, activity())).rejects.toThrow("read failed");
    expect(await attribution.responsibleUserId(session, activity())).toBe("resolved-user");
    expect(resolveResponsibleUserIdForActivity).toHaveBeenCalledTimes(2);
  });
});
