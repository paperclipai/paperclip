import { readFileSync } from "node:fs";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const migration = readFileSync(
  new URL("./migrations/0530_fold_default_project_workspace_into_primary.sql", import.meta.url),
  "utf8",
);

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describeEmbeddedPostgres("fold defaultProjectWorkspaceId into is_primary", () => {
  it("makes a valid override primary and strips the key everywhere", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-default-project-workspace-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => sql.end());

    const [company] = await sql`INSERT INTO companies (name, issue_prefix) VALUES ('Fixture', 'DPW') RETURNING id`;
    const project = async (name: string) =>
      (await sql`INSERT INTO projects (company_id, name) VALUES (${company.id}, ${name}) RETURNING id`)[0].id as string;
    const workspace = async (projectId: string, name: string, isPrimary: boolean) =>
      (await sql`INSERT INTO project_workspaces (company_id, project_id, name, is_primary)
        VALUES (${company.id}, ${projectId}, ${name}, ${isPrimary}) RETURNING id`)[0].id as string;
    const setPolicy = (projectId: string, policy: Record<string, unknown>) =>
      sql`UPDATE projects SET execution_workspace_policy = ${sql.json(policy as never)} WHERE id = ${projectId}`;

    const diverged = await project("diverged");
    await workspace(diverged, "first", true);
    const divergedTarget = await workspace(diverged, "second", false);
    await setPolicy(diverged, { enabled: true, defaultProjectWorkspaceId: divergedTarget });

    const aligned = await project("aligned");
    const alignedPrimary = await workspace(aligned, "first", true);
    await workspace(aligned, "second", false);
    await setPolicy(aligned, { enabled: true, defaultProjectWorkspaceId: alignedPrimary });

    const dangling = await project("dangling");
    const danglingPrimary = await workspace(dangling, "first", true);
    const otherProject = await project("other");
    const foreignWorkspace = await workspace(otherProject, "foreign", true);
    await setPolicy(dangling, { enabled: true, defaultProjectWorkspaceId: foreignWorkspace });

    const noKey = await project("no-key");
    const noKeyPrimary = await workspace(noKey, "first", true);
    await setPolicy(noKey, { enabled: true });

    await sql.unsafe(migration);

    const primaries = await sql`SELECT project_id, id FROM project_workspaces WHERE is_primary`;
    const primaryByProject = new Map(primaries.map((row) => [row.project_id as string, row.id as string]));
    expect(primaries).toHaveLength(5);
    expect(primaryByProject.get(diverged)).toBe(divergedTarget);
    expect(primaryByProject.get(aligned)).toBe(alignedPrimary);
    expect(primaryByProject.get(dangling)).toBe(danglingPrimary);
    expect(primaryByProject.get(otherProject)).toBe(foreignWorkspace);
    expect(primaryByProject.get(noKey)).toBe(noKeyPrimary);

    const [{ count }] = await sql`SELECT count(*)::int AS count FROM projects
      WHERE execution_workspace_policy ? 'defaultProjectWorkspaceId'`;
    expect(count).toBe(0);
    const [noKeyRow] = await sql`SELECT execution_workspace_policy FROM projects WHERE id = ${noKey}`;
    expect(noKeyRow.execution_workspace_policy).toEqual({ enabled: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
