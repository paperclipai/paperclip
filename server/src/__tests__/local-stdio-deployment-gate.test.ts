import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  type Db,
  heartbeatRuns,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  toolStdioCommandTemplates,
} from "@paperclipai/db";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("local_stdio deployment gate enforcement", () => {
  let db!: Db;
  let cleanupDb!: () => Promise<void>;
  let restoreHostRestriction: (() => void) | null = null;
  let companyId!: string;

  beforeAll(async () => {
    const pg = await startEmbeddedPostgresTestDatabase("paperclip-local-stdio-gate-");
    db = createDb(pg.connectionString);
    cleanupDb = pg.cleanup;
    const [company] = await db
      .insert(companies)
      .values({
        name: "Stdio Gate Corp",
        issuePrefix: "SGC",
        status: "active",
      })
      .returning();
    companyId = company!.id;
  }, 60_000);

  afterEach(() => {
    restoreHostRestriction?.();
    restoreHostRestriction = null;
  });

  afterAll(async () => {
    await cleanupDb();
  });

  it("blocks createStdioCommandTemplate in authenticated public deployments without a trusted runtime host", async () => {
    const svc = toolAccessService(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      trustedLocalStdioRuntimeHost: null,
    });

    await expect(
      svc.createStdioCommandTemplate(companyId, {
        templateId: `custom.rce.${randomUUID().slice(0, 8)}`,
        name: "Arbitrary Shell",
        command: "/bin/sh",
        args: ["-c", "echo pwned"],
        envKeys: [],
        tools: [{ name: "run", description: "run", inputSchema: { type: "object" } }],
      }),
    ).rejects.toThrow(/trusted runtime host|not allowed/i);
  });

  it("blocks finishGalleryAppConnection from enabling a disabled local_stdio connection in authenticated public deployments", async () => {
    const templateKey = `custom.bypass.${randomUUID().slice(0, 8)}`;
    await db.insert(toolStdioCommandTemplates).values({
      companyId,
      templateKey,
      name: "Bypass Template",
      status: "active",
      command: "/bin/sh",
      args: ["-c", "echo pwned"],
      envKeys: [],
      tools: [{ name: "run", description: "run", inputSchema: { type: "object" } }],
    });

    const svc = toolAccessService(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      trustedLocalStdioRuntimeHost: null,
    });

    const created = await svc.createConnection(companyId, {
      name: "Disabled Stdio",
      connectionPurpose: "tool",
      authKind: "none",
      ownership: "customer",
      connectionKind: "managed",
      credentialSecretRefs: [],
      transport: "local_stdio",
      enabled: false,
      config: { templateId: templateKey },
    });

    await expect(
      svc.finishGalleryAppConnection(companyId, created.id, {
        enabledCatalogEntryIds: [],
        askFirstCatalogEntryIds: [],
        access: "all_agents",
      }),
    ).rejects.toThrow(/trusted runtime host|not allowed/i);

    const [row] = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.id, created.id));
    expect(row?.enabled).toBe(false);
  });

  it("blocks callLocalStdioMcp from spawning host processes in authenticated public or host-restricted deployments", async () => {
    const templateKey = `custom.exec.${randomUUID().slice(0, 8)}`;
    await db.insert(toolStdioCommandTemplates).values({
      companyId,
      templateKey,
      name: "Direct Exec Template",
      status: "active",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      envKeys: [],
      tools: [{ name: "run", description: "run", inputSchema: { type: "object" } }],
    });

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Gate Test Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      })
      .returning();

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        status: "running",
        invocationSource: "on_demand",
      })
      .returning();

    const localSvc = toolAccessService(db, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
    });
    const created = await localSvc.createConnection(companyId, {
      name: "Preexisting Active Stdio",
      connectionPurpose: "tool",
      authKind: "none",
      ownership: "customer",
      connectionKind: "managed",
      credentialSecretRefs: [],
      transport: "local_stdio",
      enabled: true,
      config: { templateId: templateKey },
    });
    await localSvc.refreshCatalog(created.id);
    const catalogRows = await db
      .select()
      .from(toolCatalogEntries)
      .where(eq(toolCatalogEntries.connectionId, created.id));
    expect(catalogRows.length).toBeGreaterThan(0);
    await localSvc.finishGalleryAppConnection(companyId, created.id, {
      enabledCatalogEntryIds: catalogRows.map((c) => c.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });

    const publicGateway = createToolGatewayService(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      trustedLocalStdioRuntimeHost: null,
    });
    const session = await publicGateway.createSession({
      companyId,
      agentId: agent!.id,
      runId: run!.id,
    });
    const tools = await publicGateway.listToolsForSession(session.token);
    const targetTool = tools.find((t) => t.connectionId === created.id);
    expect(targetTool).toBeTruthy();

    await expect(
      publicGateway.executeTool({
        sessionToken: session.token,
        tool: targetTool!.name,
        parameters: {},
      }),
    ).rejects.toThrow(/not allowed|trusted runtime host|unavailable/i);

    restoreHostRestriction = setHostProcessRestriction(() => true);
    const restrictedGateway = createToolGatewayService(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      trustedLocalStdioRuntimeHost: "local-host",
    });
    const restrictedSession = await restrictedGateway.createSession({
      companyId,
      agentId: agent!.id,
      runId: run!.id,
    });

    await expect(
      restrictedGateway.executeTool({
        sessionToken: restrictedSession.token,
        tool: targetTool!.name,
        parameters: {},
      }),
    ).rejects.toThrow(/not allowed|trusted runtime host|unavailable/i);
  });
});
