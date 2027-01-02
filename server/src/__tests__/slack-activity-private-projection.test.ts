import { describe, expect, it, vi } from "vitest";
vi.mock("@paperclipai/db", () => Object.fromEntries(["chatActions", "chatConversations", "chatDeliveries", "chatPublications", "chatTeamsFileTransfers", "issues"].map(name => [name, new Proxy({}, { get: (_t, key) => `${name}.${String(key)}` })])));
vi.mock("drizzle-orm", () => ({ and: (...v: unknown[]) => v, desc: (v: unknown) => v, eq: (...v: unknown[]) => v, inArray: (...v: unknown[]) => v, sql: () => "sql" }));
vi.mock("drizzle-orm/pg-core", () => ({ alias: (v: unknown) => v }));
vi.mock("../services/connection-management.js", () => ({ connectionManagementService: () => ({ capability: async () => ({ allowed: false }) }) }));
vi.mock("../services/chat-channels/provider-effects.js", () => ({ providerEffectPayload: () => null }));
vi.mock("../services/chat-channels/slack/task-start.js", () => ({ slackSlashTaskRecoveryPayload: () => null, slackTaskStartActivityStatus: (row: any) => row.status }));
vi.mock("../services/chat-channels/github/activity.js", () => ({ githubRecoveryActivity: async () => [] }));
vi.mock("../services/chat-teams-file-transfers.js", () => ({ teamsFileTransferService: () => ({}) }));
vi.mock("../services/chat-publication-batches.js", () => ({ projectChatFileTransfer: (row: unknown) => row, chatFileTransferResolutionActions: () => [] }));
vi.mock("../services/chat-provider-links.js", () => ({ chatProviderConversationUrl: () => null }));
vi.mock("../services/chat-channels/microsoft-teams/file-transfer-projection.js", () => ({ fileTransferProjectionColumns: {} }));
import { createChatActivity } from "../services/chat-channels/activity.js";

const canary = "synthetic-private-provider-canary";
const now = new Date("2026-01-01T00:00:00.000Z");
function harness(provider = "slack", missingEndpoint = false) {
  const results = [
    [{ id: "delivery-id", eventKind: canary, state: "failed", normalizedEvent: {}, redactedError: `${canary} invalid_auth ${canary}`, createdAt: now, conversationId: "conversation-id" }],
    [{ id: "publication-id", state: "delivery_unknown", payload: { progressState: canary }, redactedError: canary, createdAt: now, conversationId: "conversation-id", companyId: "company-id" }],
    [], [], [], [], [], // action source queries
    [], // unresolved provider effects
    [], // Teams transfers
    [], // visible conversations for a restricted agent
  ];
  const select = vi.fn(() => {
    const result = results.shift() ?? [];
    const chain: any = { then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve) };
    for (const name of ["from", "where", "orderBy", "limit", "leftJoin", "innerJoin"]) chain[name] = () => chain;
    return chain;
  });
  const endpointRecord = vi.fn(async () => missingEndpoint ? null : ({ endpoint: { provider } }));
  const service = createChatActivity({ select } as any, { endpointRecord: endpointRecord as any, teamsTransferProtocol: () => ({ canCancelConflict: async () => false }) });
  return { service, select, endpointRecord };
}
describe("Slack activity read boundary", () => {
  it("removes source prose and keeps identifiers, states, replay flags and explicit actions", async () => {
    const rows = await harness().service.listActivity("endpoint-id");
    expect(JSON.stringify(rows)).not.toContain(canary);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "delivery-id", kind: "delivery", status: "failed", summary: "Slack message delivery", detail: "Slack error: invalid_auth", replayable: true, resolutionActions: [] }),
      expect.objectContaining({ id: "publication-id", kind: "publication", status: "delivery_unknown", summary: "Slack message publication", detail: "Connector reported an error; protected details omitted", replayable: false, resolutionActions: ["mark_delivered", "retry_anyway", "cancel"] }),
    ]));
  });
  it("also projects the paged activity result", async () => {
    const page = await harness().service.listActivityPage("endpoint-id", 1);
    expect(JSON.stringify(page)).not.toContain(canary);
    expect(page.items).toHaveLength(1);
  });
  it("leaves the other provider format unchanged", async () => {
    expect(JSON.stringify(await harness("github").service.listActivity("endpoint-id"))).toContain(canary);
  });
  it("preserves the existing per-task access filter", async () => {
    const rows = await harness().service.listActivity("endpoint-id", undefined, { actor: { type: "agent" }, resource: { companyId: "company-id" } } as any);
    expect(rows).toEqual([]);
  });
  it("rejects a missing endpoint before it reads activity sources", async () => {
    const { service, select } = harness("slack", true);
    await expect(service.listActivity("endpoint-id")).rejects.toThrow("Chat endpoint not found");
    expect(select).not.toHaveBeenCalled();
  });
});
