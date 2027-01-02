import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";

const mockCaptureRunFailure = vi.hoisted(() => vi.fn());

vi.mock("../../error-reporter.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../error-reporter.js")>(),
  reportServerRunFailure: mockCaptureRunFailure,
}));

import { reportRunFailure } from "../run-failure-report.js";
import { LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE } from "../low-trust-external-provider-reason.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("reportRunFailure low-trust external-provider refusals", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let agentId!: string;
  let inheritedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      await applyPendingMigrations(testDatabaseUrl);
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-failure-low-trust-external-");
      db = createDb(tempDb.connectionString);
    }
  }, 20_000);

  beforeEach(async () => {
    inheritedEnv = process.env;
    process.env = Object.fromEntries(
      ["PATH", "HOME", "USER", "USERNAME", "LOGNAME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]
        .flatMap((key) => inheritedEnv[key] === undefined ? [] : [[key, inheritedEnv[key]]]),
    );
    process.env.PAPERCLIP_SENTRY_RUN_FAILURES = "unexpected";
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Grok QA",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "grok_bot" },
      runtimeConfig: {},
      permissions: {},
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    process.env = inheritedEnv;
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (testDatabaseUrl) await closeRegisteredClients(testDatabaseUrl);
    await tempDb?.cleanup();
  });

  function externalProviderRefusalRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: "Low-trust execution is not available for agents that run on an external provider.",
      errorCode: LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE,
      executionStage: "preparing",
      nativeIssueId: randomUUID(),
      contextSnapshot: null,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps a low-trust external-provider refusal before dispatch on the task", async () => {
    await reportRunFailure(db, externalProviderRefusalRun(), { phase: "setup" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    { status: "timed_out" }, { errorCode: "low_trust_isolation_unavailable" }, { errorCode: "setup_failed" },
    { executionStage: "executing" }, { exitCode: 1 }, { signal: "SIGTERM" },
    { resultJson: {} },
    { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
  ])("reports refusals without the exact pre-dispatch outcome: %j", async (overrides) => {
    await reportRunFailure(db, externalProviderRefusalRun(overrides), { phase: "setup" });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "execute"] as const)("reports the refusal outside the setup report: %s", async (phase) => {
    await reportRunFailure(db, externalProviderRefusalRun(), { phase });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });

  it("reports the refusal when every run failure is reported", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, externalProviderRefusalRun(), { phase: "setup" });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });
});
