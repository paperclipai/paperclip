import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { chatSlackRegistrations, toolConnections } from "@paperclipai/db";
import type { EndpointRow, InternalSetupState, RuntimeContext } from "../runtime-types.js";

const activityMock = vi.hoisted(() => ({ logActivity: vi.fn(async () => ({ id: "activity-1" })) }));
const notificationMock = vi.hoisted(() => ({ notifyChatVerificationWork: vi.fn(async () => {}) }));

vi.mock("../../activity-log.js", () => ({ logActivity: activityMock.logActivity }));
vi.mock("../../chat-work-notifications.js", () => notificationMock);

import { createSlackWebhookCallbacks } from "./webhook-callbacks.js";

const PUBLIC_BASE_URL = "https://paperclip.example";
const PUBLIC_ID = "a".repeat(43);
const CALLBACK_URL = `${PUBLIC_BASE_URL}/api/chat-webhooks/${PUBLIC_ID}/slack`;
const SIGNING_SECRET = "synthetic-signing-secret";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Fixture = ReturnType<typeof fixture>;

function eventBody(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "event_callback",
    team_id: "T-EXPECTED",
    api_app_id: "A-APP",
    event_id: "Ev-1",
    event: { type: "message", text: "hello" },
    ...overrides,
  });
}

function fixture(initialSetup: Partial<InternalSetupState> = {}) {
  const endpoint = {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000002",
    connectionId: "00000000-0000-4000-8000-000000000003",
    publicId: PUBLIC_ID,
    provider: "slack",
    providerAccountId: "T-EXPECTED",
    botExternalId: "U-BOT",
    status: "active",
    setup: structuredClone({ step: "complete", ...initialSetup } as InternalSetupState),
  } as unknown as EndpointRow;
  let lockedEndpoint: EndpointRow = endpoint;
  let registrationRows: Array<Record<string, unknown>> = [];
  let connectionRows: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];

  const tx = {
    select: vi.fn((_fields?: unknown) => {
      let table: unknown;
      const query = {
        from: (value: unknown) => {
          table = value;
          return query;
        },
        where: () => {
          if (table === chatSlackRegistrations) return Promise.resolve(registrationRows);
          if (table === toolConnections) return Promise.resolve(connectionRows);
          return Promise.resolve([]);
        },
      };
      return query;
    }),
    update: vi.fn((_table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          updates.push(values);
          return Promise.resolve([{ id: endpoint.id }]);
        },
      }),
    })),
  };

  const transaction = vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx));
  const runtimeCallbackEndpoint = vi.fn(async () => lockedEndpoint);
  const resolveCredentials = vi.fn(async () => ({ signingSecret: SIGNING_SECRET }));
  const scheduleMessageProcessing = vi.fn((task: () => Promise<void>) => {
    void task();
  });
  const notifyVerified = vi.fn(async () => {});

  const db = { transaction } as unknown as Db;
  const callbacks = createSlackWebhookCallbacks(db, {
    resolveCredentials: resolveCredentials as unknown as Parameters<typeof createSlackWebhookCallbacks>[1]["resolveCredentials"],
    runtimeCallbackEndpoint: runtimeCallbackEndpoint as unknown as Parameters<typeof createSlackWebhookCallbacks>[1]["runtimeCallbackEndpoint"],
    getWebhookPublicBaseUrl: () => PUBLIC_BASE_URL,
    scheduleMessageProcessing,
    slackRegistration: { notifyVerified },
  });
  const runtimeContext = {
    generation: 1,
    credentialFingerprint: "fingerprint",
    localEpoch: 1,
    version: "test",
  } as RuntimeContext;

  async function send(options: { url?: string; body?: string; secret?: string } = {}) {
    const body = options.body ?? eventBody();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", options.secret ?? SIGNING_SECRET)
      .update(`v0:${timestamp}:${body}`)
      .digest("hex")}`;
    const request = new Request(options.url ?? CALLBACK_URL, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
    });
    await callbacks.recordSlackWebhookCallback(endpoint, request, request.clone(), runtimeContext);
  }

  return {
    endpoint,
    tx,
    updates,
    transaction,
    runtimeCallbackEndpoint,
    resolveCredentials,
    scheduleMessageProcessing,
    notifyVerified,
    send,
    setLockedEndpoint: (value: EndpointRow) => {
      lockedEndpoint = value;
    },
    setRegistration: (rows: Array<Record<string, unknown>>) => {
      registrationRows = rows;
    },
    setConnection: (rows: Array<Record<string, unknown>>) => {
      connectionRows = rows;
    },
  };
}

function observedSetup(observedAt: string, url = CALLBACK_URL): InternalSetupState {
  return {
    step: "complete",
    webhookVerifiedAt: "2026-12-18T00:00:00.000Z",
    slackCallbackSurfaces: { events: { url, observedAt } },
  };
}

describe("Slack webhook callback observation", () => {
  it("skips the transaction when a callback repeats a current observation", async () => {
    const f = fixture(observedSetup(new Date(Date.now() - 5 * MINUTE_MS).toISOString()));
    await f.send();
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.runtimeCallbackEndpoint).not.toHaveBeenCalled();
    expect(f.updates).toHaveLength(0);
  });

  it("refreshes an observation older than one hour", async () => {
    const oldObservedAt = new Date(Date.now() - HOUR_MS - MINUTE_MS).toISOString();
    const f = fixture(observedSetup(oldObservedAt));
    await f.send();
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.updates).toHaveLength(1);
    const setup = f.updates[0]!.setup as InternalSetupState;
    expect(setup.slackCallbackSurfaces?.events?.url).toBe(CALLBACK_URL);
    expect(Date.parse(setup.slackCallbackSurfaces!.events!.observedAt)).toBeGreaterThan(Date.parse(oldObservedAt));
  });

  it("refreshes an observation dated later than the server clock", async () => {
    const futureObservedAt = new Date(Date.now() + 10 * MINUTE_MS).toISOString();
    const f = fixture(observedSetup(futureObservedAt));
    await f.send();
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.updates).toHaveLength(1);
    const setup = f.updates[0]!.setup as InternalSetupState;
    expect(setup.slackCallbackSurfaces?.events?.observedAt).not.toBe(futureObservedAt);
    expect(Date.parse(setup.slackCallbackSurfaces!.events!.observedAt)).toBeLessThanOrEqual(Date.now());
  });

  it("records a callback at a new URL immediately", async () => {
    const previousUrl = "https://paperclip.example/api/chat-webhooks/old-public-id/slack";
    const f = fixture(observedSetup(new Date(Date.now() - MINUTE_MS).toISOString(), previousUrl));
    await f.send({ url: CALLBACK_URL });
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.updates).toHaveLength(1);
    const setup = f.updates[0]!.setup as InternalSetupState;
    expect(setup.slackCallbackSurfaces?.events?.url).toBe(CALLBACK_URL);
  });

  it("writes nothing under the lock when a concurrent callback recorded the observation after the unlocked read", async () => {
    const f = fixture({ step: "complete", webhookVerifiedAt: "2026-12-18T00:00:00.000Z" });
    const lockedEndpoint = {
      ...f.endpoint,
      setup: observedSetup(new Date(Date.now() - MINUTE_MS).toISOString()),
    } as EndpointRow;
    f.setLockedEndpoint(lockedEndpoint);
    await f.send();
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.runtimeCallbackEndpoint).toHaveBeenCalledTimes(1);
    expect(f.updates).toHaveLength(0);
  });

  it("still proves ingress under the lock when the observation is current", async () => {
    const f = fixture({
      step: "complete",
      slackSetupMethod: "automatic",
      slackCallbackSurfaces: { events: { url: CALLBACK_URL, observedAt: new Date(Date.now() - MINUTE_MS).toISOString() } },
    });
    f.setLockedEndpoint(f.endpoint);
    f.setRegistration([{
      status: "configured",
      workspaceId: "T-EXPECTED",
      botUserId: "U-BOT",
      appId: "A-APP",
    }]);
    f.setConnection([{ status: "active", enabled: true }]);
    await f.send();
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.tx.select).toHaveBeenCalledTimes(2);
    expect(f.updates).toHaveLength(1);
    const values = f.updates[0]!;
    const setup = values.setup as InternalSetupState;
    expect(setup.webhookVerifiedAt).toEqual(expect.any(String));
    expect(setup.slackVerificationSigningFingerprint).toBe(
      createHash("sha256").update(SIGNING_SECRET).digest("hex"),
    );
    expect(values.healthMessage).toBe("Slack connection confirmed by an authenticated event");
    expect(activityMock.logActivity).toHaveBeenCalledTimes(1);
    expect(f.scheduleMessageProcessing).toHaveBeenCalledTimes(1);
    expect(f.notifyVerified).toHaveBeenCalledWith(f.endpoint.id);
  });
});
