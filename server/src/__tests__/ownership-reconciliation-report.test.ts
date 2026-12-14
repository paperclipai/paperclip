import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { agents, companies, createDb, issues, issueThreadInteractions } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  createOwnershipReportState,
  runOwnershipReconciliationPass,
  type OwnershipReport,
} from "../services/recovery/ownership-invariant-report.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_HISTORY_TEST_DATABASE_URL");

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const i7Violations = (report: OwnershipReport) =>
  report.violations.filter(violation => violation.rule === "I7_visible_next_action");

describe("report-only ownership reconciliation: pending human interaction", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  let home: string;

  beforeAll(async () => {
    // The reconciler reads the instance root; never let a test read a real instance.
    home = await mkdtemp(join(tmpdir(), "ownership-interaction-home-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    if (!external) database = await startEmbeddedPostgresTestDatabase("ownership-interaction-");
    db = createDb(external ?? database!.connectionString, { maxConnections: 4, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, 120_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 }); await database?.cleanup();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.execute(sql`truncate companies, agents, issues cascade`);
    companyId = randomUUID(); agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Interaction fixture", issuePrefix: "INT" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", role: "engineer", adapterType: "codex_local" });
  });

  /** Agent-assigned, in progress, past the 5-minute next-action grace window,
   * with no run, wake request, recovery action or monitor deadline: only a
   * thread interaction can still be the issue's visible next action. */
  const stalledIssue = async (title: string) => {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title, status: "in_progress",
      assigneeAgentId: agentId, updatedAt: minutesAgo(30) });
    return issueId;
  };
  const interaction = (issueId: string, extra: Record<string, unknown>) => db.insert(issueThreadInteractions).values({
    companyId, issueId, kind: "request_confirmation", continuationPolicy: "wake_assignee",
    requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only",
    title: "Go?", payload: { version: 1, prompt: "Approve this change?" }, ...extra });
  const pass = () => runOwnershipReconciliationPass(db, { state: createOwnershipReportState(), record: false });

  it("counts a pending human interaction as a visible next action", async () => {
    const issueId = await stalledIssue("Waiting for the board");
    await interaction(issueId, { status: "pending" });
    expect(i7Violations(await pass())).toEqual([]);
  });

  it("reports the issue again once the interaction is answered", async () => {
    const issueId = await stalledIssue("Answered wait");
    await interaction(issueId, { status: "answered", resolvedAt: minutesAgo(10), resolvedByUserId: "board" });
    const reported = i7Violations(await pass());
    expect(reported.map(violation => violation.recordId)).toEqual([issueId]);
    expect(reported.every(violation => violation.reason === "no_owner_no_wake")).toBe(true);
  });

  it("reports the issue when the interaction is dismissed", async () => {
    const issueId = await stalledIssue("Dismissed wait");
    await interaction(issueId, { status: "pending", dismissedAt: minutesAgo(10), dismissedByUserId: "board" });
    const reported = i7Violations(await pass());
    expect(reported.map(violation => violation.recordId)).toEqual([issueId]);
    expect(reported.every(violation => violation.reason === "no_owner_no_wake")).toBe(true);
  });
});
