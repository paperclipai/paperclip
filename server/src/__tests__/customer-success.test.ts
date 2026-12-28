import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm, symlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import * as schema from "@paperclipai/db";
import {
  INSPECTION_RESOURCES,
  inspectionReadPath,
  parseInspectionQuery,
  type InspectionQuery,
} from "@paperclipai/shared";
import {
  readCustomerSuccessResource,
  inspectionReaders,
  RUN_SUMMARY_COLUMNS,
  primaryKeyColumns,
} from "../services/customer-success-inspection.js";
import {
  customerSuccessRoutes,
  fitInspectionResponse,
} from "../routes/customer-success.js";
import { agentIdentityService } from "../services/agent-identity.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { INSPECTION_AUTHORITY_CAPABILITY } from "../services/inspection-authority-plugin.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { errorHandler } from "../middleware/error-handler.js";
import { redactAgentAdapterConfig } from "../redaction.js";
import type { StorageService } from "../storage/types.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("customer-success inspection catalog and routes", () => {
  let db: schema.Db;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let directory: string;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  const storage: StorageService = {
    provider: "local_disk",
    putFile: async () => {
      throw new Error("write forbidden");
    },
    deleteObject: async () => {
      throw new Error("write forbidden");
    },
    headObject: async () => ({ exists: true }),
    getObject: async (_companyId, _objectKey, opts) => ({
      stream: Readable.from([
        Buffer.from([0, 1, 2, 3, 4]).subarray(
          opts?.range?.start ?? 0,
          opts?.range ? opts.range.end + 1 : undefined,
        ),
      ]),
      contentType: "application/octet-stream",
    }),
  };
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "inspection-test-"));
    vi.stubEnv("PAPERCLIP_HOME", directory);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "inspection-home");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "inspection-local-fixture");
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(directory, "master.key"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "");
    database = await startEmbeddedPostgresTestDatabase("inspection-db-");
    db = schema.createDb(database.connectionString);
    const companies = await db
      .insert(schema.companies)
      .values([
        { name: "Customer", issuePrefix: "CUS" },
        { name: "Other", issuePrefix: "OTH" },
      ])
      .returning();
    companyId = companies[0].id;
    otherCompanyId = companies[1].id;
    const [agent] = await db
      .insert(schema.agents)
      .values({ companyId, name: "Managed inspection fixture", adapterType: "process" })
      .returning();
    agentId = agent.id;
    await agentIdentityService(db).ensureAgentIdentity(companyId, agentId);
  });
  afterAll(async () => {
    await database?.cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  it("every catalog reader is company scoped, paginated, and leaves the complete database unchanged", async () => {
    const snapshot = async () => {
      const tables = await db.execute(
        sql`select tablename from pg_tables where schemaname = 'public' order by tablename`,
      );
      const data: Record<string, unknown> = {};
      for (const table of tables) {
        const name = String(table.tablename).replaceAll('"', '""');
        data[name] = await db.execute(
          sql.raw(
            `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM "${name}" t`,
          ),
        );
      }
      return JSON.stringify(data);
    };
    const before = await snapshot();
    for (const resource of INSPECTION_RESOURCES) {
      const result = (await readCustomerSuccessResource(db, storage, {
        operation: "list",
        resource,
        companyId,
        limit: 1,
      })) as { items: unknown[] };
      expect(result.items.length).toBeLessThanOrEqual(1);
    }
    expect(await snapshot()).toEqual(before);
    await expect(
      db.transaction(
        (tx) =>
          tx.update(schema.agents).set({ name: "forbidden" }).where(eq(schema.agents.id, agentId)),
        { accessMode: "read only" },
      ),
    ).rejects.toThrow();
    expect(inspectionReaders.agentIdentities.omit).toContain("privateKeyMaterial");
    const identity = (await readCustomerSuccessResource(db, storage, {
      operation: "get",
      resource: "agentIdentities",
      companyId,
      resourceId: agentId,
    })) as Record<string, unknown>;
    expect(identity).not.toHaveProperty("privateKeyMaterial");
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "get",
        resource: "agentIdentities",
        companyId: otherCompanyId,
        resourceId: agentId,
      }),
    ).rejects.toThrow("not found");
  });
  it("returns tasks/documents verbatim and uses existing adapter config redaction", async () => {
    await db
      .update(schema.agents)
      .set({
        adapterConfig: {
          env: { API_KEY: "hidden", NOTE: "same existing env policy" },
          promptTemplate: "Do useful work",
        },
      })
      .where(eq(schema.agents.id, agentId));
    const agent = (await readCustomerSuccessResource(db, storage, {
      operation: "get",
      resource: "agents",
      companyId,
      resourceId: agentId,
    })) as { adapterConfig: { env: Record<string, unknown>; promptTemplate: string } };
    expect(JSON.stringify(agent)).not.toContain("hidden");
    expect(agent.adapterConfig.promptTemplate).toEqual("Do useful work");
    const [task] = await db
      .insert(schema.issues)
      .values({
        companyId,
        title: "A pasted instruction",
        description: "Keep prose unchanged: arbitrary pasted material",
      })
      .returning();
    const taskResult = (await readCustomerSuccessResource(db, storage, {
      operation: "get",
      resource: "tasks",
      companyId,
      resourceId: task.id,
    })) as { description: string };
    expect(taskResult.description).toEqual(task.description);
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "get",
        resource: "tasks",
        companyId: otherCompanyId,
        resourceId: task.id,
      }),
    ).rejects.toThrow("not found");
  });
  it("reads existing instruction files without recovery, adoption, or filesystem writes", async () => {
    const file = join(directory, "AGENTS.md");
    await writeFile(file, "# Investigate carefully\n");
    await db
      .update(schema.agents)
      .set({ adapterConfig: { instructionsFilePath: file } })
      .where(eq(schema.agents.id, agentId));
    const before = await stat(file);
    const count = (await db.select().from(schema.agentInstructionRevisions)).length;
    const result = (await readCustomerSuccessResource(db, storage, {
      operation: "instructions.file",
      companyId,
      resourceId: agentId,
    })) as { content: string };
    expect(Buffer.from(result.content, "base64").toString()).toEqual("# Investigate carefully\n");
    expect((await stat(file)).mtimeMs).toEqual(before.mtimeMs);
    expect((await db.select().from(schema.agentInstructionRevisions)).length).toEqual(count);
    await writeFile(join(directory, ".env"), "CREDENTIAL=do-not-return");
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "instructions.file",
        companyId,
        resourceId: agentId,
        path: ".env",
      }),
    ).rejects.toThrow("denied by policy");
    await symlink(file, join(directory, "linked.md"));
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "instructions.file",
        companyId,
        resourceId: agentId,
        path: "linked.md",
      }),
    ).rejects.toThrow("symlink");
  });
  it("reuses environment redaction for project and routine configuration and revisions", async () => {
    const env = {
      CONFIG: { type: "plain" as const, value: "configuration-credential" },
      REFERENCE: {
        type: "secret_ref" as const,
        secretId: randomUUID(),
        version: "latest" as const,
      },
    };
    const [project] = await db
      .insert(schema.projects)
      .values({ companyId, name: "Configured project", env })
      .returning();
    const [routine] = await db
      .insert(schema.routines)
      .values({ companyId, title: "Configured routine", env })
      .returning();
    const [revision] = await db
      .insert(schema.routineRevisions)
      .values({
        companyId,
        routineId: routine.id,
        revisionNumber: 1,
        title: routine.title,
        snapshot: {
          version: 1,
          routine: { ...routine },
          triggers: [],
        } as typeof schema.routineRevisions.$inferInsert.snapshot,
      })
      .returning();
    const expected = redactAgentAdapterConfig({ env }).env;
    for (const [resource, resourceId] of [
      ["projects", project.id],
      ["routines", routine.id],
      ["routineRevisions", revision.id],
    ] as const) {
      const row = (await readCustomerSuccessResource(db, storage, {
        operation: "get",
        resource,
        companyId,
        resourceId,
      })) as { env?: unknown; snapshot?: { routine: { env: unknown } } };
      expect(row.snapshot?.routine.env ?? row.env).toEqual(expected);
      expect(JSON.stringify(row)).not.toContain("configuration-credential");
    }
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "get",
        resource: "users",
        companyId,
        resourceId: "missing",
      }),
    ).rejects.toThrow("not found");
  });
  it("asset bytes and bounded byte ranges are company scoped, without bypass URLs", async () => {
    const [asset] = await db
      .insert(schema.assets)
      .values({
        companyId,
        provider: "local_disk",
        objectKey: "test/object",
        contentType: "application/octet-stream",
        byteSize: 5,
        sha256: "fixture",
      })
      .returning();
    const result = (await readCustomerSuccessResource(db, storage, {
      operation: "assets.content",
      companyId,
      resourceId: asset.id,
      range: { start: 1, end: 3 },
    })) as { content: string; bytes: number };
    expect(Buffer.from(result.content, "base64")).toEqual(Buffer.from([1, 2, 3]));
    expect(result.bytes).toEqual(3);
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "assets.content",
        companyId: otherCompanyId,
        resourceId: asset.id,
      }),
    ).rejects.toThrow("not found");
  });
  it("fails closed without an authority plugin and fits an oversized list page when plugin-authorized", async () => {
    const noPluginApp = express();
    noPluginApp.use(express.json());
    noPluginApp.use("/api/customer-success/v1", customerSuccessRoutes(db, storage));
    noPluginApp.use(errorHandler);
    expect(
      (
        await request(noPluginApp)
          .post("/api/customer-success/v1/read")
          .send({ operation: "get", resource: "companies", companyId, resourceId: companyId })
      ).status,
    ).toEqual(403);
    expect((await request(noPluginApp).get("/api/customer-success/v1/run-authority")).status).toEqual(404);
    expect((await request(noPluginApp).post("/api/customer-success/v1/unknown").send({})).status).toEqual(404);

    const catalogKey = "managed-pagination-authority";
    const pluginKey = "operator.pagination-authority-test";
    const catalogRoot = await mkdtemp(join(directory, "pagination-plugin-"));
    const bundleDir = join(catalogRoot, "distribution", catalogKey);
    await mkdir(join(bundleDir, "dist"), { recursive: true });
    await writeFile(
      join(bundleDir, "package.json"),
      JSON.stringify({
        version: "0.1.0",
        paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
      }),
    );
    await writeFile(join(bundleDir, "dist/manifest.js"), "export default {};");
    await writeFile(join(bundleDir, "dist/worker.js"), "export {};");
    await writeFile(
      join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key: catalogKey,
            pluginKey,
            version: "0.1.0",
            directory: catalogKey,
            digest: distributionBundleDigest(bundleDir),
          },
        ],
      }),
    );
    const [pluginRow] = await db
      .insert(schema.plugins)
      .values({
        pluginKey,
        packageName: "@example/pagination-authority",
        version: "0.1.0",
        status: "ready",
        manifestJson: {
          id: pluginKey,
          apiVersion: 1,
          version: "0.1.0",
          displayName: "Pagination Inspection Authority",
          description: "Test inspection authority plugin",
          author: "Tests",
          categories: ["connector"],
          capabilities: [INSPECTION_AUTHORITY_CAPABILITY],
          entrypoints: { worker: "./worker.js" },
        },
      })
      .returning();

    const managedEnv: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: catalogRoot,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [catalogKey] },
      }),
    };
    const workerManager = {
      isRunning: (id: string) => id === pluginRow.id,
      getWorker: (id: string) =>
        id === pluginRow.id
          ? { processToken: Symbol("worker"), supportedMethods: ["authorizeInspectionRead"] }
          : undefined,
      call: vi.fn(async () => ({ allowed: true })),
    } as unknown as PluginWorkerManager;

    try {
      const [bulky] = await db
        .insert(schema.companies)
        .values({ name: "Bulky", issuePrefix: "BLK" })
        .returning();
      await db.insert(schema.issues).values(
        Array.from({ length: 40 }, (_, index) => ({
          companyId: bulky.id,
          title: `Large task ${index}`,
          description: "x".repeat(200 * 1024),
        })),
      );
      const app = express();
      app.use(express.json());
      app.use(
        "/api/customer-success/v1",
        customerSuccessRoutes(db, storage, {
          pluginWorkerManager: workerManager,
          inspectionAuthorityEnv: managedEnv,
        }),
      );
      app.use(errorHandler);
      async function page(offset: number) {
        const query: InspectionQuery = {
          operation: "list",
          resource: "tasks",
          companyId: bulky.id,
          limit: 25,
          offset,
        };
        return request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "valid-permit")
          .send(query);
      }
      const ordered = (
        await db
          .select({ id: schema.issues.id })
          .from(schema.issues)
          .where(eq(schema.issues.companyId, bulky.id))
          .orderBy(schema.issues.id)
      ).map((row) => row.id);

      const first = await page(5);
      expect(first.status).toEqual(200);
      expect(first.headers["cache-control"]).toEqual("no-store");
      expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(2 * 1024 * 1024);
      const count = first.body.items.length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(20);
      expect(first.body.nextOffset).toEqual(5 + count);
      expect(first.body.items.map((item: { id: string }) => item.id)).toEqual(ordered.slice(5, 5 + count));

      const second = await page(first.body.nextOffset);
      expect(second.status).toEqual(200);
      const next = second.body.items.map((item: { id: string }) => item.id);
      expect(next).toEqual(ordered.slice(5 + count, 5 + count + next.length));
    } finally {
      await db.delete(schema.plugins).where(eq(schema.plugins.id, pluginRow.id));
      await rm(catalogRoot, { recursive: true, force: true });
    }
  });

  it("returns null only when a single item cannot fit, and fits only list pages", () => {
    const files = { kind: "files", truncated: true, items: ["a".repeat(40), "b".repeat(40), "c".repeat(40)] };
    expect(fitInspectionResponse(files, "files.list", 0, 120)).toBeNull();
    const small = { items: [1, 2, 3], nextOffset: null };
    expect(fitInspectionResponse(small, "list", 0, 1024)).toEqual(JSON.stringify(small));
    const big = { items: ["a".repeat(40), "b".repeat(40), "c".repeat(40)], nextOffset: 3 };
    expect(JSON.parse(fitInspectionResponse(big, "list", 10, 120)!)).toEqual({
      items: ["a".repeat(40), "b".repeat(40)],
      nextOffset: 12,
    });
    expect(fitInspectionResponse({ items: ["a".repeat(200), "b"], nextOffset: null }, "list", 0, 100)).toBeNull();
    expect(fitInspectionResponse({ content: "a".repeat(200) }, "get", 0, 100)).toBeNull();
  });

  it("reads assigned repository URLs, snapshotted skill files, and workspace downloads with existing file restrictions", async () => {
    const root = await mkdtemp(join(directory, "workspace-"));
    await writeFile(join(root, "result.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
    await writeFile(join(root, "empty.txt"), "");
    await writeFile(join(root, ".env"), "TOKEN=fixture");
    await symlink(join(root, "result.bin"), join(root, "link.bin"));
    const [project] = await db
      .insert(schema.projects)
      .values({ companyId, name: "Onboarding repo" })
      .returning();
    const [workspace] = await db
      .insert(schema.projectWorkspaces)
      .values({
        companyId,
        projectId: project.id,
        name: "Local checkout",
        cwd: root,
        repoUrl: "https://github.com/example/onboarding",
      })
      .returning();
    const [issue] = await db
      .insert(schema.issues)
      .values({ companyId, projectId: project.id, title: "Workspace outputs" })
      .returning();
    const base = {
      companyId,
      resourceId: issue.id,
      context: { projectId: project.id, workspaceId: workspace.id },
    };
    const repo = (await readCustomerSuccessResource(db, storage, {
      operation: "get",
      resource: "projectWorkspaces",
      companyId,
      resourceId: workspace.id,
    })) as { repoUrl: string };
    expect(repo.repoUrl).toEqual("https://github.com/example/onboarding");
    const before = await stat(join(root, "result.bin"));
    const result = (await readCustomerSuccessResource(db, storage, {
      ...base,
      operation: "files.download",
      path: "result.bin",
      range: { start: 2, end: 7 },
    })) as { content: string; bytes: number };
    expect(Buffer.from(result.content, "base64")).toEqual(Buffer.alloc(6, 7));
    expect(result.bytes).toEqual(6);
    expect((await stat(join(root, "result.bin"))).mtimeMs).toEqual(before.mtimeMs);
    for (const path of [".env", "../result.bin", "link.bin"])
      await expect(
        readCustomerSuccessResource(db, storage, { ...base, operation: "files.download", path }),
      ).rejects.toThrow();
    await expect(
      readCustomerSuccessResource(db, storage, {
        ...base,
        operation: "files.download",
        path: "result.bin",
      }),
    ).rejects.toThrow("bounded byte range");
    const listed = await readCustomerSuccessResource(db, storage, {
      ...base,
      operation: "files.list",
      limit: 5,
    });
    expect(JSON.stringify(listed)).toContain("result.bin");
    expect(
      await readCustomerSuccessResource(db, storage, {
        ...base,
        operation: "files.download",
        path: "empty.txt",
      }),
    ).toMatchObject({ available: true, bytes: 0, content: "" });
    const [unassigned] = await db
      .insert(schema.issues)
      .values({ companyId, title: "No workspace" })
      .returning();
    expect(
      await readCustomerSuccessResource(db, storage, {
        companyId,
        resourceId: unassigned.id,
        operation: "files.read",
        path: "result.txt",
      }),
    ).toMatchObject({ available: false });
    const [skill] = await db
      .insert(schema.companySkills)
      .values({
        companyId,
        key: "example",
        slug: "example",
        name: "Example",
        markdown: "# Example",
        fileInventory: [{ path: "SKILL.md", kind: "markdown", sizeBytes: 9 }],
      })
      .returning();
    const [version] = await db
      .insert(schema.companySkillVersions)
      .values({
        companyId,
        companySkillId: skill.id,
        revisionNumber: 1,
        fileInventory: [{ path: "SKILL.md", kind: "markdown", content: "# Example" }],
      })
      .returning();
    await db
      .update(schema.companySkills)
      .set({ currentVersionId: version.id })
      .where(eq(schema.companySkills.id, skill.id));
    const snapshot = (await readCustomerSuccessResource(db, storage, {
      operation: "skills.file",
      companyId,
      resourceId: skill.id,
    })) as { content: string };
    expect(Buffer.from(snapshot.content, "base64").toString()).toEqual("# Example");
    await expect(
      readCustomerSuccessResource(db, storage, {
        operation: "skills.file",
        companyId,
        resourceId: skill.id,
        path: ".env",
      }),
    ).rejects.toThrow("denied by policy");
    const versions = (await readCustomerSuccessResource(db, storage, {
      operation: "list",
      resource: "skillVersions",
      companyId,
      parentId: skill.id,
    })) as { items: unknown[] };
    expect(versions.items).toHaveLength(1);
  });
  it("counts by status, orders newest first, and returns lean run summaries, company scoped", async () => {
    const [company, other] = await db
      .insert(schema.companies)
      .values([
        { name: "Counted", issuePrefix: "CNT" },
        { name: "Elsewhere", issuePrefix: "ELS" },
      ])
      .returning();
    const [countedAgent] = await db
      .insert(schema.agents)
      .values({ companyId: company.id, name: "Counted agent", adapterType: "process" })
      .returning();
    const [otherAgent] = await db
      .insert(schema.agents)
      .values({ companyId: other.id, name: "Other agent", adapterType: "process" })
      .returning();
    const heavy = { transcript: "x".repeat(200_000) };
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
    const runs = await db
      .insert(schema.heartbeatRuns)
      .values([
        { companyId: company.id, agentId: countedAgent.id, status: "succeeded", createdAt: at(1), startedAt: at(1), finishedAt: at(3), resultJson: heavy, contextSnapshot: heavy },
        { companyId: company.id, agentId: countedAgent.id, status: "failed", createdAt: at(5), startedAt: at(5), finishedAt: at(6), errorCode: "adapter_failed", resultJson: heavy },
        { companyId: company.id, agentId: countedAgent.id, status: "failed", createdAt: at(9), startedAt: at(9), resultJson: heavy },
        { companyId: other.id, agentId: otherAgent.id, status: "failed", createdAt: at(20) },
      ])
      .returning();
    await db.insert(schema.issues).values([
      { companyId: company.id, title: "Open", status: "todo" },
      { companyId: company.id, title: "Shipped", status: "done" },
      { companyId: other.id, title: "Not ours", status: "done" },
    ]);

    expect(
      await readCustomerSuccessResource(db, storage, { operation: "count", resource: "runs", companyId: company.id }),
    ).toEqual({ total: 3, byStatus: { succeeded: 1, failed: 2 } });
    expect(
      await readCustomerSuccessResource(db, storage, { operation: "count", resource: "tasks", companyId: company.id }),
    ).toEqual({ total: 2, byStatus: { todo: 1, done: 1 } });
    expect(
      await readCustomerSuccessResource(db, storage, {
        operation: "count",
        resource: "comments",
        companyId: company.id,
      }),
    ).toEqual({ total: 0, byStatus: null });

    const latest = (await readCustomerSuccessResource(db, storage, {
      operation: "list",
      resource: "runs",
      companyId: company.id,
      order: "newest",
      view: "summary",
      limit: 1,
    })) as { items: Array<Record<string, unknown>>; nextOffset: number | null };
    expect(latest.items.map((r) => r.id)).toEqual([runs[2].id]);
    expect(latest.nextOffset).toEqual(1);
    expect(Object.keys(latest.items[0]).sort()).toEqual([...RUN_SUMMARY_COLUMNS, "diagnostics", "durationMs"].sort());
    expect(latest.items[0].durationMs).toBeNull();
    expect(latest.items[0].diagnostics).toEqual([]);
    expect(JSON.stringify(latest).length).toBeLessThan(2_000);

    const page = (await readCustomerSuccessResource(db, storage, {
      operation: "list",
      resource: "runs",
      companyId: company.id,
      order: "newest",
      view: "summary",
      limit: 2,
      offset: 1,
    })) as { items: Array<Record<string, unknown>> };
    expect(page.items.map((r) => [r.id, r.durationMs])).toEqual([
      [runs[1].id, 60_000],
      [runs[0].id, 120_000],
    ]);
    const oldest = (await readCustomerSuccessResource(db, storage, {
      operation: "list",
      resource: "runs",
      companyId: company.id,
      order: "oldest",
      limit: 1,
    })) as { items: Array<Record<string, unknown>> };
    expect(oldest.items[0].id).toEqual(runs[0].id);
    expect(oldest.items[0]).toHaveProperty("resultJson");

    const one = (await readCustomerSuccessResource(db, storage, {
      operation: "get",
      resource: "runs",
      companyId: company.id,
      resourceId: runs[1].id,
      view: "summary",
    })) as Record<string, unknown>;
    expect(one).toMatchObject({ id: runs[1].id, status: "failed", errorCode: "adapter_failed", durationMs: 60_000 });
    expect(one).not.toHaveProperty("resultJson");
    expect(one).not.toHaveProperty("contextSnapshot");
  });
  it("ordered pages cover rows that share a creation time exactly once", async () => {
    for (const resource of INSPECTION_RESOURCES)
      expect(primaryKeyColumns(inspectionReaders[resource].table).length, resource).toBeGreaterThan(0);
    const [company] = await db
      .insert(schema.companies)
      .values({ name: "Labelled", issuePrefix: "LBL" })
      .returning();
    const [issue] = await db.insert(schema.issues).values({ companyId: company.id, title: "Tagged" }).returning();
    const labels = await db
      .insert(schema.labels)
      .values(Array.from({ length: 5 }, (_, i) => ({ companyId: company.id, name: `label-${i}`, color: "#000000" })))
      .returning();
    const createdAt = new Date(Date.UTC(2026, 0, 2));
    await db
      .insert(schema.issueLabels)
      .values(labels.map((label) => ({ companyId: company.id, issueId: issue.id, labelId: label.id, createdAt })));
    for (const order of ["newest", "oldest"] as const) {
      const seen: string[] = [];
      for (let offset = 0; offset < labels.length; offset += 2) {
        const page = (await readCustomerSuccessResource(db, storage, {
          operation: "list",
          resource: "taskLabels",
          companyId: company.id,
          order,
          limit: 2,
          offset,
        })) as { items: Array<{ labelId: string }> };
        seen.push(...page.items.map((row) => row.labelId));
      }
      expect(seen.sort()).toEqual(labels.map((label) => label.id).sort());
    }
  });
  it("count, order, view, and runs.search are bounded and take their versioned read paths", () => {
    expect(inspectionReadPath(parseInspectionQuery({ operation: "list", resource: "runs", companyId }))).toEqual("/read");
    for (const value of [
      { operation: "count", resource: "runs", companyId },
      { operation: "list", resource: "runs", companyId, order: "newest" },
      { operation: "get", resource: "runs", companyId, resourceId: agentId, view: "summary" },
    ])
      expect(inspectionReadPath(parseInspectionQuery(value))).toEqual("/read-v2");
    for (const value of [
      { operation: "count", resource: "runs" },
      { operation: "runs.search", patterns: ["paperclip_git_storage_limit"] },
      { operation: "runs.search", companyId, patterns: ["paperclip_git_storage_limit"], includeExcerpts: true },
    ])
      expect(inspectionReadPath(parseInspectionQuery(value))).toEqual("/read-v3");
    for (const value of [
      { operation: "count", companyId },
      { operation: "list", resource: "runs" },
      { operation: "count", resource: "runs", companyId, resourceId: agentId },
      { operation: "get", resource: "runs", companyId, resourceId: agentId, order: "newest" },
      { operation: "list", resource: "runs", companyId, order: "random" },
      { operation: "list", resource: "tasks", companyId, view: "summary" },
      { operation: "list", resource: "runs", companyId, view: "full" },
      { operation: "runs.log", companyId, resourceId: agentId, view: "summary" },
      { operation: "runs.search", patterns: [] },
      { operation: "runs.search", patterns: ["a", "b", "c", "d", "e", "f"] },
      { operation: "runs.search", patterns: ["dup", "DUP"] },
      { operation: "runs.search", patterns: ["paperclip_git_storage_limit"], includeExcerpts: true },
      { operation: "runs.search", patterns: ["ok"], resource: "runs" },
      {
        operation: "runs.search",
        patterns: ["ok"],
        createdAfter: "2026-11-25T00:00:00Z",
        createdBefore: "2026-11-24T00:00:00Z",
      },
      { operation: "list", resource: "runs", companyId, patterns: ["nope"] },
    ])
      expect(() => parseInspectionQuery(value)).toThrow();
  });
  it("the operation contract has no writes, credentials or unknown parameters", () => {
    for (const value of [
      { operation: "write", companyId },
      { operation: "list", resource: "secrets", companyId },
      { operation: "get", resource: "agents", companyId, resourceId: agentId, key: "replacement" },
      {
        operation: "assets.content",
        companyId,
        resourceId: agentId,
        range: { start: 0, end: 1048576 },
      },
    ])
      expect(() => parseInspectionQuery(value)).toThrow();
  });
});
