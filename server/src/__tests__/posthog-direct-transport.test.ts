import { describe, expect, it, vi } from "vitest";
import { createPostHogDirectTransport, type PostHogNodeClient } from "../services/posthog-direct/transport.js";
import type { CloudPostHogConfig } from "../services/cloud-posthog-config.js";

const config: CloudPostHogConfig = {
  token: "phc_test",
  host: "http://127.0.0.1:1",
  environment: "staging",
  stackId: "stack-123",
  directEnabled: true,
  browserEnabled: false,
  replayEnabled: false,
  replayWorkContentEnabled: false,
  cloudTrialInferenceEnabled: false,
};

const startup = {
  stackSlug: "acme",
  primaryHost: "acme.paperclip.app",
  app: "paperclip",
  schemaVersion: "1",
  version: "1.0.0",
  installId: "install-1",
  installHash: "hash-1",
};

function fakeClient() {
  const captured: Array<Parameters<PostHogNodeClient["capture"]>[0]> = [];
  const groups: string[] = [];
  const client: PostHogNodeClient = {
    capture: (message) => void captured.push(message),
    groupIdentify: (message) => void groups.push(message.groupKey),
    flush: async () => {},
    shutdown: async () => {},
  };
  return { client, captured, groups };
}

describe("PostHog direct transport", () => {
  it("re-sends the startup announcement with the first batch after the client failed to load", async () => {
    const fake = fakeClient();
    const factory = vi
      .fn<() => Promise<PostHogNodeClient>>()
      .mockRejectedValueOnce(new Error("import failed"))
      .mockResolvedValue(fake.client);
    const transport = createPostHogDirectTransport(config, { factory });

    await expect(transport.announceWorkspace(startup)).rejects.toThrow("import failed");
    expect(fake.captured).toEqual([]);

    const result = await transport.send({
      app: "paperclip",
      schemaVersion: "1",
      installId: "install-1",
      version: "1.0.0",
      batchId: "batch-1",
      events: [{ event: { name: "routine.created", occurredAt: "2026-11-17T12:00:00.000Z", dimensions: {} }, context: undefined }],
    });

    expect(result).toEqual({ kind: "ok" });
    expect(fake.captured.map((message) => message.event)).toEqual([
      "$groupidentify",
      "cloud.workspace_started",
      "routine.created",
    ]);

    // Sent once only.
    await transport.send({
      app: "paperclip",
      schemaVersion: "1",
      installId: "install-1",
      version: "1.0.0",
      batchId: "batch-2",
      events: [{ event: { name: "routine.created", occurredAt: "2026-11-17T12:00:01.000Z", dimensions: {} }, context: undefined }],
    });
    expect(fake.captured.filter((message) => message.event === "cloud.workspace_started")).toHaveLength(1);
  });

  it("preserves config.stackUrl over startup.primaryHost on announcement and later events", async () => {
    const fake = fakeClient();
    const transport = createPostHogDirectTransport(
      { ...config, stackUrl: "https://custom.paperclip.app" },
      { factory: async () => fake.client },
    );

    await transport.announceWorkspace({
      ...startup,
      primaryHost: "fallback.staging.paperclip.app",
    });
    await transport.send({
      app: "paperclip",
      schemaVersion: "1",
      installId: "install-1",
      version: "1.0.0",
      batchId: "batch-custom-url",
      events: [
        {
          event: {
            name: "agent.task_run",
            occurredAt: "2026-12-10T15:39:09.184Z",
            dimensions: { agent_id: "agent-1", state: "failed" },
          },
          context: { companyId: "co-1", runId: "run-1" },
        },
      ],
    });

    await transport.captureCloudEvent({
      event: "cloud_trial.started",
      occurredAt: "2026-12-10T15:39:10.000Z",
    });

    const groupIdentify = fake.captured.find((message) => message.event === "$groupidentify");
    const started = fake.captured.find((message) => message.event === "cloud.workspace_started");
    const run = fake.captured.find((message) => message.event === "agent.task_run");
    const cloudEvent = fake.captured.find((message) => message.event === "cloud_trial.started");
    expect(groupIdentify?.properties?.$group_set).toMatchObject({
      primary_host: "fallback.staging.paperclip.app",
      stack_url: "https://custom.paperclip.app",
    });
    expect(started?.properties).toMatchObject({ stack_url: "https://custom.paperclip.app" });
    expect(run?.properties).toMatchObject({
      stack_url: "https://custom.paperclip.app",
      run_id: "run-1",
    });
    expect(cloudEvent?.properties).toMatchObject({ stack_url: "https://custom.paperclip.app" });
  });

  it("derives stack_url consistently from startup.primaryHost when config.stackUrl is absent", async () => {
    const fake = fakeClient();
    const transport = createPostHogDirectTransport(config, { factory: async () => fake.client });

    await transport.announceWorkspace({
      ...startup,
      primaryHost: "fallback.staging.paperclip.app",
    });
    await transport.send({
      app: "paperclip",
      schemaVersion: "1",
      installId: "install-1",
      version: "1.0.0",
      batchId: "batch-fallback-url",
      events: [
        {
          event: {
            name: "agent.task_run",
            occurredAt: "2026-12-10T15:39:09.184Z",
            dimensions: { agent_id: "agent-1", state: "failed" },
          },
          context: { companyId: "co-1", runId: "run-2" },
        },
      ],
    });
    await transport.captureCloudEvent({
      event: "cloud_trial.started",
      occurredAt: "2026-12-10T15:39:10.000Z",
    });

    const groupIdentify = fake.captured.find((message) => message.event === "$groupidentify");
    const started = fake.captured.find((message) => message.event === "cloud.workspace_started");
    const run = fake.captured.find((message) => message.event === "agent.task_run");
    const cloudEvent = fake.captured.find((message) => message.event === "cloud_trial.started");
    expect(groupIdentify?.properties?.$group_set).toMatchObject({
      primary_host: "fallback.staging.paperclip.app",
      stack_url: "https://fallback.staging.paperclip.app",
    });
    expect(started?.properties).toMatchObject({ stack_url: "https://fallback.staging.paperclip.app" });
    expect(run?.properties).toMatchObject({
      stack_url: "https://fallback.staging.paperclip.app",
      run_id: "run-2",
    });
    expect(cloudEvent?.properties).toMatchObject({ stack_url: "https://fallback.staging.paperclip.app" });
  });
});
