import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  issues,
  projects,
  projectWorkspaces,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { agentRunFailureCause } from "../services/agent-task-run-telemetry.js";
import { continuesAutomatically } from "../services/continuation-cause.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../services/heartbeat/run-lifecycle.js";
import { assertTaskWorkspaceExecutionAccess } from "../services/task-workspace-access.js";
import { MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL } from "../services/trust-preset-resolver.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const hasExternalTestDatabase = Boolean(process.env.PAPERCLIP_TEST_DATABASE_URL);
const support = hasExternalTestDatabase ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("assertTaskWorkspaceExecutionAccess low-trust boundary denials", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
    if (external) db = createDb(external);
    else {
      database = await startEmbeddedPostgresTestDatabase("task-workspace-access-");
      db = createDb(database.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedBoundaryFixture(options?: { omitBoundaryScope?: boolean; issueInAllowedProject?: boolean }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const allowedProjectId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Low-trust boundary test",
      issuePrefix: `LT${companyId.slice(0, 6)}`,
    });
    await db.insert(projects).values({
      id: allowedProjectId,
      companyId,
      name: "Allowed project",
    });
    const permissions = options?.omitBoundaryScope
      ? {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            reviewPreset: { id: LOW_TRUST_REVIEW_PRESET, version: 1, rawOutputDisposition: "quarantine" },
          },
        }
      : {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            reviewPreset: { id: LOW_TRUST_REVIEW_PRESET, version: 1, rawOutputDisposition: "quarantine" },
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId,
              projectIds: [allowedProjectId],
              allowedToolClasses: ["git.read"],
              allowedSecretBindingIds: [],
            },
          },
        };
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Scoped reviewer",
      adapterType: "process",
      status: "idle",
      permissions,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "agent",
      principalId: agentId,
      membershipRole: "member",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Projectless outside-boundary task",
      status: "todo",
      assigneeAgentId: agentId,
      projectId: options?.issueInAllowedProject ? allowedProjectId : null,
      parentId: null,
    });

    const actor = {
      type: "agent" as const,
      source: "agent_key" as const,
      agentId,
      companyId,
    };
    return { companyId, agentId, allowedProjectId, issueId, actor };
  }

  it("tags out-of-boundary issue denials with low_trust_boundary_mismatch so preflight fails permanently", async () => {
    const f = await seedBoundaryFixture();
    let caught: unknown;
    try {
      await assertTaskWorkspaceExecutionAccess(db, f.actor, f.companyId, { issueId: f.issueId });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpError);
    expect(caught).toMatchObject({
      status: 403,
      message: "Issue is outside this low-trust boundary.",
      details: { code: "low_trust_boundary_mismatch" },
    });

    const errorCode = ((caught as HttpError).details as { code: string }).code;
    expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(errorCode)).toBe(true);
    expect(
      continuesAutomatically({
        status: "failed",
        errorCode,
        error: (caught as HttpError).message,
        retryOfRunId: null,
        scheduledRetryReason: null,
        contextSnapshot: {},
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      } as never),
    ).toBe(false);
    expect(
      agentRunFailureCause({
        errorCode,
        providerFailureCategory: null,
      }),
    ).toBe("platform_error");
  });

  it("preserves typed trust-preset denial codes when issue authorization rejects a missing low-trust boundary scope", async () => {
    const f = await seedBoundaryFixture({ omitBoundaryScope: true });
    let caught: unknown;
    try {
      await assertTaskWorkspaceExecutionAccess(db, f.actor, f.companyId, { issueId: f.issueId });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpError);
    expect(caught).toMatchObject({
      status: 403,
      message: MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
      details: { code: "missing_low_trust_boundary_scope" },
    });
    expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has("missing_low_trust_boundary_scope")).toBe(true);
  });

  it("preserves missing_low_trust_boundary_scope even when a workspace source project supplies a boundary", async () => {
    const f = await seedBoundaryFixture({ omitBoundaryScope: true });
    const sourceProjectId = randomUUID();
    await db.insert(projects).values({
      id: sourceProjectId,
      companyId: f.companyId,
      name: "Workspace source project",
      executionWorkspacePolicy: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: {
          reviewPreset: { id: LOW_TRUST_REVIEW_PRESET, version: 1, rawOutputDisposition: "quarantine" },
          trustBoundary: {
            mode: LOW_TRUST_REVIEW_PRESET,
            companyId: f.companyId,
            projectIds: [sourceProjectId],
            allowedToolClasses: ["git.read"],
            allowedSecretBindingIds: [],
          },
        },
      },
    });
    const [sourceWorkspace] = await db.insert(projectWorkspaces).values({
      companyId: f.companyId,
      projectId: sourceProjectId,
      name: "Source repo",
      cwd: "/tmp/source-repo",
    }).returning();
    await db.update(issues).set({ projectWorkspaceId: sourceWorkspace!.id }).where(eq(issues.id, f.issueId));

    let caught: unknown;
    try {
      await assertTaskWorkspaceExecutionAccess(db, f.actor, f.companyId, { issueId: f.issueId });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpError);
    expect(caught).toMatchObject({
      status: 403,
      message: MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
      details: { code: "missing_low_trust_boundary_scope" },
    });
    expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has("missing_low_trust_boundary_scope")).toBe(true);
  });

  it("continues allowing execution access when the issue is inside the low-trust project boundary", async () => {
    const f = await seedBoundaryFixture({ issueInAllowedProject: true });
    await expect(
      assertTaskWorkspaceExecutionAccess(db, f.actor, f.companyId, { issueId: f.issueId }),
    ).resolves.toMatchObject({
      task: { id: f.issueId },
    });
  });
});
