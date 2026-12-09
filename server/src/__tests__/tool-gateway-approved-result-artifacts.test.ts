import { eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  createDb,
  toolActionRequests,
  toolInvocationResultArtifacts,
  toolInvocations,
  toolPolicies,
} from "@paperclipai/db";
import {
  createRunFixture,
  createTestToolGatewayService,
  createToolGatewayDbHarness,
  describeToolGatewayEmbeddedPostgres,
  reviewNotePolicyRow,
  runSessionInput,
} from "./helpers/tool-gateway-service-harness.js";

describeToolGatewayEmbeddedPostgres("tool gateway service: approved result artifacts", () => {
  const h = createToolGatewayDbHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });

  it("replays the full redacted result of an approved action once, then falls back to the audit summary", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values(reviewNotePolicyRow(company));
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const noteId = `${"n".repeat(6000)}-preview-tail`;
    const parameters = { noteId, body: "large result" };
    const call = () => gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters });

    await expect(call()).rejects.toMatchObject({ reasonCode: "approval_required" });
    const [actionRequest] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, company.id));
    const now = new Date();
    await db.update(toolActionRequests).set({ status: "approved", decidedAt: now, resolvedAt: now })
      .where(eq(toolActionRequests.id, actionRequest.id));

    const executed = await call();
    const [invocation] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, actionRequest.invocationId));
    expect(invocation.resultSummary?.summary).toHaveLength(4000);
    expect(invocation.resultArtifactId).toEqual(expect.any(String));
    const [artifact] = await db.select().from(toolInvocationResultArtifacts)
      .where(eq(toolInvocationResultArtifacts.companyId, company.id));
    expect(artifact).toMatchObject({ id: invocation.resultArtifactId, invocationId: invocation.id, companyId: company.id });
    expect(artifact.content).toContain("-preview-tail");

    const replayed = await call();
    expect(replayed.result).toEqual(executed.result);
    expect((replayed.result as { data: { noteId: string } }).data.noteId).toBe(noteId);
    expect(await db.select().from(toolInvocationResultArtifacts)
      .where(eq(toolInvocationResultArtifacts.companyId, company.id))).toHaveLength(0);
    const [consumed] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, invocation.id));
    expect(consumed.resultArtifactId).toBeNull();

    const fallback = await call();
    expect(fallback.result).toBe(invocation.resultSummary?.summary);
  });

  it("keeps no artifact when the approved result fits in the audit summary", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values(reviewNotePolicyRow(company));
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const parameters = { noteId: "n1", body: "small result" };
    const call = () => gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters });

    await expect(call()).rejects.toMatchObject({ reasonCode: "approval_required" });
    const [actionRequest] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, company.id));
    const now = new Date();
    await db.update(toolActionRequests).set({ status: "approved", decidedAt: now, resolvedAt: now })
      .where(eq(toolActionRequests.id, actionRequest.id));

    const executed = await call();
    const [invocation] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, actionRequest.invocationId));
    expect(invocation.resultArtifactId).toBeNull();
    expect((await call()).result).toEqual(executed.result);
  });
});
