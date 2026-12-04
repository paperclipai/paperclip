import { afterEach, describe, expect, it, vi } from "vitest";
import { TelemetryClient, type TelemetryTransport } from "./client.js";
import {
  trackAgentTaskCompleted,
  trackAgentTaskRun,
  trackArtifactCreated,
  trackInteractionCreated,
  trackModelConnected,
  trackPlanApproved,
  trackPlanCreated,
  trackTaskBlocked,
  trackTaskCompleted,
  trackTaskCreated,
} from "./events.js";
import { PAPERCLIP_EVENTS } from "./generated/paperclip-telemetry.js";
import { EVENT_RETENTION_CLASS } from "./retention.js";
import type { TelemetryState } from "./types.js";

const TEST_STATE: TelemetryState = {
  installId: "test-install",
  salt: "test-salt",
  createdAt: "2026-01-01T00:00:00Z",
  firstSeenVersion: "0.0.0",
};

const NEW_EVENTS = [
  "model.connected",
  "task.created",
  "task.completed",
  "task.blocked",
  "plan.created",
  "plan.approved",
  "artifact.created",
] as const;

function makeClient() {
  return new TelemetryClient({ enabled: true, endpoint: "http://localhost:9999/ingest" }, () => TEST_STATE, "0.0.0-test", () => 0.5);
}

function emitAll(client: TelemetryClient) {
  trackModelConnected(client, { provider: "openrouter", connectionMethod: "api_key", ownership: "shared", routingKind: "openrouter", firstForCompany: true });
  trackModelConnected(client, { provider: "anthropic", connectionMethod: "subscription", ownership: "personal", routingKind: null, firstForCompany: false });
  trackTaskCreated(client, { createdByKind: "onboarding", isSubtask: false });
  trackTaskCompleted(client, { completedByKind: "agent", isSubtask: true });
  trackTaskBlocked(client, { blockedReason: "waiting_on_task", blockedByKind: "user" });
  trackPlanCreated(client, { createdByKind: "agent", atTaskCreation: false });
  trackPlanApproved(client, { approvedByKind: "user", startsExecution: true });
  trackArtifactCreated(client, { artifactType: "pull_request", provider: "github", creationFlow: "direct" });
  trackAgentTaskRun(client, { agentId: "agent-1", state: "failed", failureCause: "provider_limit" });
  trackAgentTaskRun(client, { agentId: "agent-1", state: "succeeded" });
}

describe("product lifecycle telemetry helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("registers every new event in the generated contract with enum/count retention", () => {
    for (const name of NEW_EVENTS) {
      expect(Object.hasOwn(PAPERCLIP_EVENTS, name)).toBe(true);
      expect(EVENT_RETENTION_CLASS[name]).toBe("operational_enum_count");
    }
  });

  it("maps helper input to the registered dimension names and omits absent optional values", () => {
    const client = makeClient();
    const track = vi.spyOn(client, "track");
    emitAll(client);
    expect(track.mock.calls).toEqual([
      ["model.connected", { provider: "openrouter", connection_method: "api_key", ownership: "shared", routing_kind: "openrouter", first_for_company: true }],
      ["model.connected", { provider: "anthropic", connection_method: "subscription", ownership: "personal", first_for_company: false }],
      ["task.created", { created_by_kind: "onboarding", is_subtask: false }],
      ["task.completed", { completed_by_kind: "agent", is_subtask: true }],
      ["task.blocked", { blocked_reason: "waiting_on_task", blocked_by_kind: "user" }],
      ["plan.created", { created_by_kind: "agent", at_task_creation: false }],
      ["plan.approved", { approved_by_kind: "user", starts_execution: true }],
      ["artifact.created", { artifact_type: "pull_request", provider: "github", creation_flow: "direct" }],
      ["agent.task_run", { agent_id: "agent-1", state: "failed", failure_cause: "provider_limit" }],
      ["agent.task_run", { agent_id: "agent-1", state: "succeeded" }],
    ]);
  });

  it("emits task_id on the nudge events only on Cloud direct delivery (raw), never on the collector path", () => {
    const taskId = "00000000-0000-4000-8000-0000000000a1";
    const emitNudges = (client: TelemetryClient) => {
      trackTaskCompleted(client, { completedByKind: "agent", isSubtask: false, taskId });
      trackTaskBlocked(client, { blockedReason: "waiting_for_person", blockedByKind: "agent", taskId });
      trackPlanCreated(client, { createdByKind: "agent", atTaskCreation: false, taskId });
      trackArtifactCreated(client, { artifactType: "pull_request", provider: "github", creationFlow: "direct", taskId });
      trackInteractionCreated(client, { interactionKind: "ask_user_questions", usedDeprecatedResolverPolicyAlias: false, taskId });
    };
    const eventNames = ["task.completed", "task.blocked", "plan.created", "artifact.created", "interaction.created"];

    const collector = makeClient();
    const collectorTrack = vi.spyOn(collector, "track");
    emitNudges(collector);
    expect(collectorTrack.mock.calls.map(([name]) => name)).toEqual(eventNames);
    for (const [, dimensions] of collectorTrack.mock.calls) {
      expect(dimensions).not.toHaveProperty("task_id");
    }
    // agent.task_completed keeps its existing hashed private ref on the collector path.
    trackAgentTaskCompleted(collector, { agentRole: "engineer", agentId: "agent-1", adapterType: "claude_local", taskId });
    expect(collectorTrack.mock.calls.at(-1)?.[1]).toMatchObject({ task_id: collector.hashPrivateRef(taskId) });

    const transport: TelemetryTransport = {
      hashesPrivateRefs: false,
      captureEventContext: () => undefined,
      send: async () => ({ kind: "ok" }),
    };
    const direct = new TelemetryClient({ enabled: true, endpoint: "http://localhost:9999/ingest" }, () => TEST_STATE, "0.0.0-test", () => 0.5, transport);
    const directTrack = vi.spyOn(direct, "track");
    emitNudges(direct);
    expect(directTrack.mock.calls.map(([name]) => name)).toEqual(eventNames);
    for (const [, dimensions] of directTrack.mock.calls) {
      expect((dimensions as Record<string, unknown>).task_id).toBe(taskId);
    }
  });

  it("sends a collector envelope with only the registered dimensions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
    const client = makeClient();
    emitAll(client);
    await client.flush();
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body));
    expect(body.events.map((event: { name: string }) => event.name)).toEqual([
      "model.connected", "model.connected", "task.created", "task.completed", "task.blocked",
      "plan.created", "plan.approved", "artifact.created", "agent.task_run", "agent.task_run",
    ]);
    for (const event of body.events as Array<{ dimensions: Record<string, unknown> }>) {
      for (const value of Object.values(event.dimensions)) {
        expect(["string", "boolean", "number"]).toContain(typeof value);
      }
      expect(Object.keys(event.dimensions).every((key) => /^[a-z_]+$/.test(key))).toBe(true);
    }
    expect(body.events[2].dimensions).toEqual({ created_by_kind: "onboarding", is_subtask: false });
  });
});
