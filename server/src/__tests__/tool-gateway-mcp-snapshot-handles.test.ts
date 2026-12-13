import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  toolAccessAuditEvents,
  toolCatalogEntries,
  toolInvocations,
  toolPolicies,
} from "@paperclipai/db";
import {
  createRemoteMcpToolFixture,
  createRunFixture,
  createTestToolGatewayService,
  createToolGatewayDbHarness,
  describeToolGatewayEmbeddedPostgres,
  runSessionInput,
} from "./helpers/tool-gateway-service-harness.js";

describeToolGatewayEmbeddedPostgres("tool gateway MCP snapshot handles", () => {
  const h = createToolGatewayDbHarness();
  let db!: typeof h.db;
  beforeAll(() => {
    db = h.db;
  });

  it("carries a Confluence draft snapshot.token across getConfluenceContent -> updateConfluenceContent without leaking it to logs", async () => {
    const { company, agent, run } = await createRunFixture(db);
    const { application, connection } = await createRemoteMcpToolFixture(db, company.id);
    await db.insert(toolCatalogEntries).values([
      {
        companyId: company.id,
        applicationId: application.id,
        connectionId: connection.id,
        entryKind: "tool",
        name: "getConfluenceContent",
        toolName: "getConfluenceContent",
        riskLevel: "read",
        isReadOnly: true,
        status: "active",
        versionHash: randomUUID(),
        schemaHash: randomUUID(),
      },
      {
        companyId: company.id,
        applicationId: application.id,
        connectionId: connection.id,
        entryKind: "tool",
        name: "updateConfluenceContent",
        toolName: "updateConfluenceContent",
        riskLevel: "write",
        isReadOnly: false,
        status: "active",
        versionHash: randomUUID(),
        schemaHash: randomUUID(),
      },
    ]);
    await db.insert(toolPolicies).values([
      {
        companyId: company.id,
        name: "Allow Confluence tools",
        policyType: "allow",
        selectors: { connectionId: connection.id },
      },
    ]);

    const realSnapshotToken = "confluence-snapshot-rev-9f8e7d6c";
    const receivedUpdates: Array<Record<string, unknown>> = [];

    const gateway = createTestToolGatewayService(db, {
      remoteHttpRequest: async (_url, init) => {
        const req = JSON.parse(String(init.body)) as {
          id: string | number;
          params: { name: string; arguments: Record<string, unknown> };
        };
        if (req.params.name === "getConfluenceContent") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    id: "page-123",
                    status: "draft",
                    version: { number: 4 },
                    snapshot: { token: realSnapshotToken },
                  }),
                },
              ],
            },
          });
        }
        if (req.params.name === "updateConfluenceContent") {
          receivedUpdates.push(req.params.arguments);
          const snap = req.params.arguments.snapshot as { token?: string } | undefined;
          if (snap?.token !== realSnapshotToken) {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                isError: true,
                content: [{ type: "text", text: "snapshot_stale" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ id: "page-123", updated: true }) }],
            },
          });
        }
        throw new Error(`Unexpected tool: ${req.params.name}`);
      },
    });

    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const tools = (await gateway.listToolsForSession(session.token)).filter(
      (t) => t.connectionId === connection.id,
    );
    const getTool = tools.find((t) => t.upstreamToolName === "getConfluenceContent")!;
    const updateTool = tools.find((t) => t.upstreamToolName === "updateConfluenceContent")!;

    const readRes = await gateway.executeTool({
      sessionToken: session.token,
      tool: getTool.name,
      parameters: { contentId: "page-123", draft: true, detail: "full" },
    });
    const normalized = readRes.result as {
      content: string;
      data: { content: Array<{ text: string }> };
    };
    const readPayload = JSON.parse(normalized.content) as {
      version: { number: number };
      snapshot: { token: string };
    };
    expect(readPayload.version.number).toBe(4);
    expect(readPayload.snapshot.token).toMatch(/^paperclip_snapshot_ref_[0-9a-f]{32}$/);
    expect(readPayload.snapshot.token).not.toBe(realSnapshotToken);
    expect(JSON.parse(normalized.data.content[0]!.text).snapshot.token).toBe(
      readPayload.snapshot.token,
    );

    const updateRes = await gateway.executeTool({
      sessionToken: session.token,
      tool: updateTool.name,
      parameters: {
        contentId: "page-123",
        body: "Updated content",
        snapshot: { token: readPayload.snapshot.token },
      },
    });
    expect(updateRes.status).toBe("completed");
    expect(receivedUpdates).toHaveLength(1);
    expect((receivedUpdates[0]!.snapshot as { token: string }).token).toBe(realSnapshotToken);

    const invocations = await db
      .select()
      .from(toolInvocations)
      .where(eq(toolInvocations.companyId, company.id));
    expect(JSON.stringify(invocations)).not.toContain(realSnapshotToken);

    const audits = await db
      .select()
      .from(toolAccessAuditEvents)
      .where(eq(toolAccessAuditEvents.companyId, company.id));
    expect(JSON.stringify(audits)).not.toContain(realSnapshotToken);
  });
});
