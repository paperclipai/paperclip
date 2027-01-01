import { createHash, createHmac } from "node:crypto";
import { expect, vi } from "vitest";
import { PaperclipCloudConnectorError } from "../../services/oauth-broker-types.js";
import * as webhookBrokerPlugin from "../../services/webhook-broker-plugin.js";
import type { WebhookBrokerConnector } from "../../services/webhook-broker-plugin.js";

export function createSlackCloudConnectorFixture(instanceId: string, companyId: string, subject: string) {
  const config = {
    baseUrl: "http://127.0.0.1:1",
    instanceId,
    environment: "test" as const,
  };
  const calls: { operation: string; enrollment?: Record<string, unknown> }[] = [];
  const acknowledged: string[] = [];
  const events: Array<{
    id: string;
    provider: "slack";
    event: string;
    action: string | null;
    installationId: string;
    repositoryId: string | null;
    createdAt: string;
    bindingIds: string[];
    payload: Record<string, unknown>;
  }> = [];
  let unavailable = false;
  let beforeEnrollmentReceipt: (() => Promise<void>) | undefined;
  let wakeVersion: 1 | null = null;
  const requestErrors: unknown[] = [];

  const request: typeof fetch = vi.fn(async (): Promise<Response> => {
    if (unavailable) return Response.json({ error: "fixture_broker_unavailable" }, { status: 503 });
    return Response.json({ ok: true });
  });

  const connector: WebhookBrokerConnector = {
    pluginId: "test-slack-webhook-broker-plugin",
    pluginKey: "test.slack-webhook-broker",
    processToken: null,
    managed: true,
    instanceIdentity: () => ({ instanceId, environment: "test" }),
    ensureIdentity: async () => ({ instanceId, environment: "test" }),
    ensureIdentityStatus: async () => ({
      identity: { instanceId, environment: "test" },
      transientFailure: false,
    }),
    eventWakeVersion: () => wakeVersion,
    setWebhookBinding: async () => {
      throw new PaperclipCloudConnectorError("setWebhookBinding not stubbed in fixture", "CONNECTOR_UNAVAILABLE", 501);
    },
    slackEventsAvailable: async () => {
      await request(`${config.baseUrl}/v1/connector/instance-status`, { method: "POST" });
      if (unavailable) throw new PaperclipCloudConnectorError("fixture_broker_unavailable", "CONNECTOR_UNAVAILABLE", 503);
      return true;
    },
    photonReceiverAvailable: async () => false,
    githubAppsAvailable: async () => false,
    slackEventEnrollment: async (values) => {
      await request(`${config.baseUrl}/v1/connector/slack-events`, { method: "POST" });
      expect(values.subject).toBe(subject);
      expect(values.companyId).toBe(companyId);
      if (unavailable) throw new PaperclipCloudConnectorError("fixture_broker_unavailable", "CONNECTOR_UNAVAILABLE", 503);
      const enrollment = values.enrollment as Record<string, unknown>;
      calls.push({ operation: "slack-events", enrollment: { ...enrollment, signingSecret: undefined } });
      await beforeEnrollmentReceipt?.();
      const { active, signingSecret: _secret, ...identity } = enrollment;
      if (active === false) {
        return {
          version: 1,
          instanceId,
          companyId: String(identity.companyId),
          endpointId: String(identity.endpointId),
          publicId: String(identity.publicId),
          connectionId: String(identity.connectionId),
          runtimeGeneration: Number(identity.runtimeGeneration),
          teamId: String(identity.teamId),
          appId: String(identity.appId),
        };
      }
      const bindingId = `slack-event:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
      return {
        version: 1,
        instanceId,
        companyId: String(identity.companyId),
        endpointId: String(identity.endpointId),
        publicId: String(identity.publicId),
        connectionId: String(identity.connectionId),
        runtimeGeneration: Number(identity.runtimeGeneration),
        teamId: String(identity.teamId),
        appId: String(identity.appId),
        bindingId,
      };
    },
    slackFormOperation: async () => {
      throw new PaperclipCloudConnectorError("slackFormOperation not stubbed in fixture", "CONNECTOR_UNAVAILABLE", 501);
    },
    githubApp: async () => {
      throw new PaperclipCloudConnectorError("githubApp not stubbed in fixture", "CONNECTOR_UNAVAILABLE", 501);
    },
    claimGitHubApp: async () => {
      throw new PaperclipCloudConnectorError("claimGitHubApp not stubbed in fixture", "CONNECTOR_UNAVAILABLE", 501);
    },
    photonReceiverOperation: async () => {
      throw new PaperclipCloudConnectorError("photonReceiverOperation not stubbed in fixture", "CONNECTOR_UNAVAILABLE", 501);
    },
    leaseEvents: async (values) => {
      await request(`${config.baseUrl}/v1/connector/events/lease`, { method: "POST" });
      expect(values.subject).toBe("github-bot-events");
      expect(values.companyId).toBe(companyId);
      if (unavailable) throw new PaperclipCloudConnectorError("fixture_broker_unavailable", "CONNECTOR_UNAVAILABLE", 503);
      calls.push({ operation: "event-lease" });
      wakeVersion = 1;
      if (!events.length) return null;
      const leased = events.splice(0);
      return { leaseId: "fixture-lease", events: leased };
    },
    acknowledgeEvents: async (values) => {
      await request(`${config.baseUrl}/v1/connector/events/ack`, { method: "POST" });
      expect(values.subject).toBe("github-bot-events");
      expect(values.companyId).toBe(companyId);
      if (unavailable) throw new PaperclipCloudConnectorError("fixture_broker_unavailable", "CONNECTOR_UNAVAILABLE", 503);
      calls.push({ operation: "event-ack" });
      acknowledged.push(...values.deliveryIds);
      return values.deliveryIds.length;
    },
    acknowledgeEventsWithReceipts: async (values) => {
      const count = await connector.acknowledgeEvents(values);
      return { acknowledged: count, formReceipts: [] };
    },
  };

  function install() {
    const pluginRef = { pluginId: connector.pluginId, pluginKey: connector.pluginKey, managed: true } as never;
    vi.spyOn(webhookBrokerPlugin, "hasRegisteredWebhookBrokerManager").mockReturnValue(true);
    vi.spyOn(webhookBrokerPlugin, "resolveAuthorizedWebhookBrokerPlugin").mockResolvedValue(pluginRef);
    vi.spyOn(webhookBrokerPlugin, "resolveAuthorizedWebhookBrokersForCompanies").mockImplementation(async (_db, companyIds) =>
      new Map(companyIds.map((id) => [id, pluginRef])),
    );
    vi.spyOn(webhookBrokerPlugin, "resolveCompanyWebhookBrokerConnector").mockResolvedValue(connector);
    vi.spyOn(webhookBrokerPlugin, "resolveInstanceWebhookBrokerConnector").mockResolvedValue(connector);
    vi.spyOn(webhookBrokerPlugin, "probeWebhookBrokerPluginIdentityStatus").mockImplementation(async () => ({
      identity: { instanceId, environment: "test" },
      transientFailure: false,
    }));
  }

  function enqueue(identity: Record<string, unknown>, signingSecret: string, eventId: string) {
    const acceptedAt = new Date().toISOString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = Buffer.from(JSON.stringify({
      type: "event_callback",
      team_id: identity.teamId,
      api_app_id: identity.appId,
      event_id: eventId,
      event: {
        type: "app_mention",
        text: "<@UBOT> fixture callback",
        user: "UOPERATOR",
        channel: "CTEST",
        ts: `${Date.now() / 1000}`,
        event_ts: `${Date.now() / 1000}`,
      },
    }));
    const id = `slack_${String(identity.bindingId).slice("slack-event:".length)}_${createHash("sha256").update(eventId).digest("hex")}`;
    const packet = {
      version: 1,
      instanceId,
      environment: "test",
      ...identity,
      eventId,
      acceptedAt,
      rawBody: body.toString("base64"),
      timestamp,
      signature: `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:`).update(body).digest("hex")}`,
    };
    events.push({
      id,
      provider: "slack",
      event: "event_callback",
      action: null,
      installationId: String(identity.bindingId),
      repositoryId: null,
      createdAt: acceptedAt,
      bindingIds: [String(identity.bindingId)],
      payload: { slackEvent: packet },
    });
    return { id, packet, body };
  }

  return {
    config,
    request,
    requestErrors,
    calls,
    acknowledged,
    events,
    install,
    enqueue,
    connector,
    setUnavailable(value: boolean) { unavailable = value; },
    beforeReceipt(work: (() => Promise<void>) | undefined) { beforeEnrollmentReceipt = work; },
  };
}
