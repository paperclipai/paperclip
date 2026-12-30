import { randomUUID } from "node:crypto";
import * as childProcess from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { RETIRED_GOOGLE_SHEETS_ROBOT_MESSAGE } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";

// Node builtins do not allow property redefinition, so the spawn recorder is
// a module mock that delegates to the real spawn (embedded Postgres keeps
// working). The assertion filters for the robot command specifically.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

/**
 * PAP-58 / remediation G-2: a Google Sheets robot connection saved before the
 * `local` method retirement must be rejected at the gateway with an
 * operator-readable reason before any stdio robot process is spawned.
 */
describeEmbeddedPostgres("Google Sheets robot spawn gate", () => {
  let db!: Db;
  let cleanupDb!: () => Promise<void>;
  let companyId!: string;
  let agentId!: string;
  let runId!: string;

  beforeAll(async () => {
    const pg = await startEmbeddedPostgresTestDatabase("paperclip-sheets-robot-gate-");
    db = createDb(pg.connectionString);
    cleanupDb = pg.cleanup;
    const [company] = await db
      .insert(companies)
      .values({
        name: "Sheets Robot Gate Corp",
        issuePrefix: "SRG",
        status: "active",
      })
      .returning();
    companyId = company!.id;
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Robot Gate Test Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      })
      .returning();
    agentId = agent!.id;
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        status: "running",
        invocationSource: "on_demand",
      })
      .returning();
    runId = run!.id;
  }, 60_000);

  afterAll(async () => {
    await cleanupDb();
  });

  async function insertSavedRobotConnection(allowedSpreadsheetIds: string[]) {
    const [application] = await db
      .insert(toolApplications)
      .values({
        companyId,
        name: "Google Sheets",
        type: "mcp_stdio",
        status: "active",
      })
      .returning();
    const [connection] = await db
      .insert(toolConnections)
      .values({
        companyId,
        applicationId: application!.id,
        name: "Saved robot sheets",
        uid: `google-sheets/robot/${randomUUID()}`,
        transport: "local_stdio",
        authKind: "none",
        status: "active",
        enabled: true,
        // Healthy before the retirement; the gateway discovery filter only
        // lists active, enabled connections with ok/healthy health status.
        healthStatus: "ok",
        config: {
          sourceTemplateKey: "google-sheets",
          connectionMethodKey: "local",
          templateId: "paperclip.google-sheets",
          allowedSpreadsheetIds,
          robotEmail: "robot@example.iam.gserviceaccount.com",
          env: {
            GOOGLE_SHEETS_ALLOWED_SPREADSHEET_IDS: allowedSpreadsheetIds.join(","),
          },
        },
        transportConfig: {},
      })
      .returning();
    const entries = await db
      .insert(toolCatalogEntries)
      .values(
        ["list_spreadsheets", "read_values"].map((toolName) => ({
          companyId,
          applicationId: application!.id,
          connectionId: connection!.id,
          name: toolName,
          toolName,
          description: `${toolName} description`,
          inputSchema: { type: "object", properties: {} },
          versionHash: `v-${randomUUID()}`,
        })),
      )
      .returning();
    return { connection: connection!, entries };
  }

  it("rejects a saved robot connection at the gateway before any stdio process spawns", async () => {
    const { connection, entries } = await insertSavedRobotConnection(["sheet-a"]);

    const localSvc = toolAccessService(db, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
    });
    await localSvc.finishGalleryAppConnection(companyId, connection.id, {
      enabledCatalogEntryIds: entries.map((entry) => entry.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });

    // A permissive deployment: without the retirement gate the call would fall
    // through to a real `paperclip-google-sheets-mcp-server` spawn.
    const spawnSpy = vi.mocked(childProcess.spawn);
    spawnSpy.mockClear();
    const gateway = createToolGatewayService(db, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
    });
    const session = await gateway.createSession({
      companyId,
      agentId,
      runId,
    });
    const tools = await gateway.listToolsForSession(session.token);
    const targetTool = tools.find((tool) => tool.connectionId === connection.id);
    expect(targetTool).toBeTruthy();

    await expect(
      gateway.executeTool({
        sessionToken: session.token,
        tool: targetTool!.name,
        parameters: {},
      }),
    ).rejects.toThrow(/retired/i);
    const robotSpawns = spawnSpy.mock.calls.filter(
      ([command]) => command === "paperclip-google-sheets-mcp-server",
    );
    expect(robotSpawns).toHaveLength(0);
  });
});