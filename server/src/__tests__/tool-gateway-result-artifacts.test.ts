import { eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  createDb,
  toolActionRequests,
  toolInvocationResultArtifacts,
  toolInvocations,
  toolPolicies,
} from "@paperclipai/db";
import { takeToolInvocationResultArtifact } from "../services/tool-invocation-result-artifacts.js";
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

  it("keeps a long approved result for the agent's replay when approval callers race, then falls back to the summary", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values(reviewNotePolicyRow(company));
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const noteId = `${"n".repeat(6000)}-preview-tail`;
    const call = () => gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters: { noteId, body: "large" } });
    await expect(call()).rejects.toMatchObject({ reasonCode: "approval_required" });
    const [actionRequest] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, company.id));
    const now = new Date();
    await db.update(toolActionRequests).set({ status: "approved", decidedAt: now, resolvedAt: now }).where(eq(toolActionRequests.id, actionRequest.id));

    const approve = () => gateway.approveActionRequest({ companyId: company.id, actionRequestId: actionRequest.id, actor: { userId: "reviewer" } });
    await Promise.all([approve(), approve()]);
    const [invocation] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, actionRequest.invocationId));
    expect(invocation.resultSummary?.summary).toHaveLength(4000);
    const artifacts = () => db.select().from(toolInvocationResultArtifacts).where(eq(toolInvocationResultArtifacts.invocationId, invocation.id));
    const [artifact] = await artifacts();
    expect(artifact).toMatchObject({ id: invocation.resultArtifactId, companyId: company.id });
    expect(artifact.content).toContain("-preview-tail");

    expect((await call()).result).toMatchObject({ data: { noteId } });
    expect(await artifacts()).toEqual([]);
    const [consumed] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, invocation.id));
    expect(consumed.resultArtifactId).toBeNull();
    expect((await call()).result).toBe(invocation.resultSummary?.summary);
  });

  it("keeps no result copy when the agent's own repeat runs the approved action", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values(reviewNotePolicyRow(company));
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const noteId = `${"n".repeat(6000)}-agent-tail`;
    const call = () => gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters: { noteId, body: "large" } });
    await expect(call()).rejects.toMatchObject({ reasonCode: "approval_required" });
    const [actionRequest] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, company.id));
    const now = new Date();
    await db.update(toolActionRequests).set({ status: "approved", decidedAt: now, resolvedAt: now }).where(eq(toolActionRequests.id, actionRequest.id));

    expect((await call()).result).toMatchObject({ data: { noteId } });
    const [invocation] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, actionRequest.invocationId));
    expect(invocation.resultArtifactId).toBeNull();
    expect(await db.select().from(toolInvocationResultArtifacts).where(eq(toolInvocationResultArtifacts.invocationId, invocation.id))).toEqual([]);
    expect((await call()).result).toBe(invocation.resultSummary?.summary);
  });

  it("keeps the saved result when deleting it fails, so the retry still returns it", async () => {
    const { company, agent, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values(reviewNotePolicyRow(company));
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession(runSessionInput(company, agent, run));
    const noteId = `${"n".repeat(6000)}-retry-tail`;
    await expect(gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters: { noteId, body: "large" } })).rejects.toMatchObject({ reasonCode: "approval_required" });
    const [actionRequest] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, company.id));
    await gateway.approveActionRequest({ companyId: company.id, actionRequestId: actionRequest.id, actor: { userId: "reviewer" } });
    const [invocation] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, actionRequest.invocationId));
    expect(invocation.resultArtifactId).not.toBeNull();

    const failingDelete = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => Promise<unknown>) => target.transaction((tx) => fn(new Proxy(tx, {
          get(txTarget, txProp, txReceiver) {
            if (txProp === "delete") return () => { throw new Error("artifact delete failed"); };
            return Reflect.get(txTarget, txProp, txReceiver);
          },
        })));
      },
    }) as typeof db;
    await expect(takeToolInvocationResultArtifact(failingDelete, invocation)).rejects.toThrow("artifact delete failed");

    const retry = await takeToolInvocationResultArtifact(db, invocation);
    expect(retry).toMatchObject({ found: true, value: { data: { noteId } } });
  });
});
