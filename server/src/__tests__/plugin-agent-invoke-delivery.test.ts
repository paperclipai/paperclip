import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const gate = vi.hoisted(() => {
  let release: () => void = () => {};
  let opened = new Promise<void>((resolve) => { release = resolve; });
  return {
    wait: () => opened,
    open: () => release(),
    reset: () => { opened = new Promise<void>((resolve) => { release = resolve; }); },
  };
});

const deliveredPrompts = vi.hoisted(() => [] as string[]);

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (ctx: { context?: Record<string, unknown> }) => {
    const message = ctx.context?.paperclipAgentMessage as { text?: string } | undefined;
    if (message?.text) deliveredPrompts.push(message.text);
    await gate.wait();
    return {
      exitCode: 0, signal: null, timedOut: false, errorMessage: null,
      summary: "Answered.", provider: "test", model: "test-model",
    };
  }),
);

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn(), hashPrivateRef: (value: string) => value }),
}));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { buildHostServices } from "../services/plugin-host-services.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() };
    },
  } as any;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition not reached in time");
}

describeEmbeddedPostgres("agents.invoke prompt delivery", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let sequence = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-invoke-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    gate.open();
    await heartbeatService(db).drainActiveRunExecutions();
    gate.reset();
    deliveredPrompts.length = 0;
    mockAdapterExecute.mockClear();
  });

  afterAll(async () => {
    gate.open();
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedAgent(maxConcurrentRuns: number) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Invoke Co", issuePrefix: `INV${++sequence}`, requireBoardApprovalForNewAgents: false,
    });
    const ownerUserId = randomUUID();
    await db.insert(authUsers).values({ id: ownerUserId, name: "Owner", email: `${ownerUserId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: ownerUserId, membershipRole: "owner", status: "active",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Sven", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns } }, permissions: {},
    });
    return { companyId, agentId };
  }

  it("delivers a second prompt that arrives while the first run is running", async () => {
    const { companyId, agentId } = await seedAgent(2);
    const services = buildHostServices(db, "plugin-record-id", "mention-extension", createEventBusStub());
    try {
      const first = await services.agents.invoke({ companyId, agentId, prompt: "first prompt" });
      await waitFor(() => deliveredPrompts.length === 1);
      const second = await services.agents.invoke({ companyId, agentId, prompt: "second prompt" });

      expect(second.runId).not.toBe(first.runId);
      gate.open();
      await waitFor(() => deliveredPrompts.length === 2);
      expect(deliveredPrompts).toEqual(["first prompt", "second prompt"]);
    } finally { services.dispose(); }
  });

  it("keeps both prompts when two invokes arrive before the agent has a free slot", async () => {
    const { companyId, agentId } = await seedAgent(1);
    const services = buildHostServices(db, "plugin-record-id", "mention-extension", createEventBusStub());
    try {
      await services.agents.invoke({ companyId, agentId, prompt: "first prompt" });
      await waitFor(() => deliveredPrompts.length === 1);
      const second = await services.agents.invoke({ companyId, agentId, prompt: "second prompt" });
      const third = await services.agents.invoke({ companyId, agentId, prompt: "third prompt" });

      expect(third.runId).not.toBe(second.runId);
      gate.open();
      await waitFor(() => deliveredPrompts.length === 3);
      expect(deliveredPrompts).toEqual(["first prompt", "second prompt", "third prompt"]);
    } finally { services.dispose(); }
  });

  it("records one wake request with its own run for every invoke", async () => {
    const { companyId, agentId } = await seedAgent(2);
    const services = buildHostServices(db, "plugin-record-id", "mention-extension", createEventBusStub());
    try {
      await services.agents.invoke({ companyId, agentId, prompt: "first prompt" });
      await waitFor(() => deliveredPrompts.length === 1);
      await services.agents.invoke({ companyId, agentId, prompt: "second prompt" });
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
      expect(wakes.map((wake) => wake.status)).not.toContain("coalesced");
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      expect(runs).toHaveLength(2);
    } finally { services.dispose(); }
  });
});
