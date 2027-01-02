import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { closeRegisteredClients, createDb } from "../../packages/db/src/client";
import { heartbeatRuns } from "../../packages/db/src/schema/heartbeat_runs";
import { createLocalAgentJwt } from "../../server/src/agent-auth-jwt";

const targetRepository = "paperclipai/paperclip";
const readAdvisories = "list_repository_security_advisories";
type Agent = { id: string; name: string; permissions: { trustPreset?: string } };
type Catalog = { catalog: Array<{ id: string; toolName: string; status: string }> };
type GatewayAction = { connectionId: string; name: string; upstreamToolName: string };

async function json<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.url()} failed ${response.status()}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

async function createAgent(request: APIRequestContext, companyId: string, name: string) {
  return json<Agent>(await request.post(`/api/companies/${companyId}/agents`, {
    data: {
      name,
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    },
  }));
}

async function connectGitHubApp(request: APIRequestContext, companyId: string, agents: Agent[]) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const base = `/api/companies/${companyId}/tools/apps`;
  const connected = await json<Catalog & { connectionId: string }>(await request.post(`${base}/connect`, {
    data: {
      galleryKey: "github",
      connectionMethodKey: "github-app",
      name: "Paperclip Support Bot",
      configValues: { appId: "991700122", installationId: "991700123" },
      credentialValues: { "credentials.privateKey": privateKey.export({ type: "pkcs8", format: "pem" }) },
    },
  }));
  expect(connected.catalog.map(({ toolName }) => toolName)).toEqual(["list_issues"]);
  await json(await request.post(`${base}/${connected.connectionId}/finish`, {
    data: {
      enabledCatalogEntryIds: connected.catalog.map(({ id }) => id),
      askFirstCatalogEntryIds: [],
      access: { agentIds: agents.map(({ id }) => id) },
    },
  }));
  return connected.connectionId;
}

async function seedActiveChatRuns(companyId: string, chatId: string, support: Agent, other: Agent) {
  const configPath = process.env.PAPERCLIP_E2E_SERVER_CONFIG;
  if (!configPath) throw new Error("Missing the disposable Playwright server configuration");
  const { database: { connectionString } } = JSON.parse(await readFile(configPath, "utf-8")) as {
    database: { connectionString: string };
  };
  const db = createDb(connectionString);
  try {
    return await db.insert(heartbeatRuns).values([{
      companyId,
      agentId: support.id,
      issueId: chatId,
      scopeKind: "issue",
      invocationSource: "on_demand",
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId: chatId },
    }, {
      companyId,
      agentId: other.id,
      invocationSource: "on_demand",
      status: "running",
      startedAt: new Date(),
    }]).returning({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId });
  } finally {
    await closeRegisteredClients(connectionString);
  }
}

async function createRunSession(request: APIRequestContext, companyId: string, run: { agentId: string; id: string }) {
  const token = createLocalAgentJwt(run.agentId, companyId, "process", run.id);
  expect(token).toBeTruthy();
  const session = await json<{ token: string }>(await request.post("/api/tool-gateway/sessions", {
    headers: { Authorization: `Bearer ${token}`, "x-paperclip-run-id": run.id },
    data: { runId: run.id, ttlMs: 60_000 },
  }));
  return { "x-paperclip-tool-gateway-token": session.token };
}

test("expands an existing GitHub App and lets only Low Trust Plain Support read the selected repository advisories", async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const company = await json<{ id: string; issuePrefix: string }>(await request.post("/api/companies", {
    data: { name: `GitHub Toolsets ${Date.now()}` },
  }));
  const support = await createAgent(request, company.id, "Plain Support");
  const other = await createAgent(request, company.id, "Community Manager");
  const chatPath = `/api/companies/${company.id}/chats/${support.id}`;
  const chat = await json<{ id: string }>(await request.post(chatPath));
  await json(await request.patch(`/api/agents/${support.id}/permissions`, {
    data: {
      canCreateAgents: false,
      canAssignTasks: false,
      trustPreset: "low_trust_review",
      authorizationPolicy: {
        trustBoundary: { mode: "low_trust_review", companyId: company.id, rootIssueId: chat.id },
      },
    },
  }));
  const connectionId = await connectGitHubApp(request, company.id, [support, other]);
  const url = `/${company.issuePrefix}/apps/${connectionId}/permissions`;

  await page.goto(url);
  await page.getByRole("button", { name: "Manage toolsets", exact: true }).click();
  const toolsets = page.getByRole("dialog", { name: "GitHub toolsets", exact: true });
  await expect(toolsets.getByRole("radio", { name: /^Basic\b/ })).toBeChecked();
  await toolsets.getByRole("radio", { name: /^Custom\b/ }).click();
  await toolsets.getByRole("checkbox", { name: /^Security advisories\b/ }).check();
  await toolsets.getByRole("button", { name: "Save and discover", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/apps/${connectionId}/review$`));

  const connectionPath = `/api/tool-connections/${connectionId}`;
  const discovered = await json<Catalog>(await request.get(`${connectionPath}/catalog`));
  expect(discovered.catalog).toEqual(expect.arrayContaining([
    expect.objectContaining({ toolName: "list_issues", status: "active" }),
    expect.objectContaining({ toolName: readAdvisories, status: "quarantined" }),
    expect.objectContaining({ toolName: "list_global_security_advisories", status: "quarantined" }),
  ]));
  expect(discovered.catalog.map(({ toolName }) => toolName)).not.toContain("list_org_repository_security_advisories");
  await expect(page.getByRole("article", { name: "List organization repository security advisories", exact: true })).toHaveCount(0);
  const advisoryEntry = discovered.catalog.find(({ toolName }) => toolName === readAdvisories)!;
  const grantPath = `${connectionPath}/catalog/${advisoryEntry.id}/github-advisory-access`;
  expect(await json(await request.get(grantPath))).toEqual({ grant: null });

  const advisory = page.getByRole("article", { name: "List repository security advisories", exact: true });
  await advisory.getByRole("button", { name: "Configure access", exact: true }).click();
  const access = page.getByRole("dialog", { name: "Configure action access", exact: true });
  await expect(access.getByText("List repository security advisories", { exact: true })).toBeVisible();
  await access.getByRole("radio", { name: "Allowed", exact: true }).click();
  await access.getByRole("radio", { name: /^Plain Support\b/ }).click();
  await access.getByRole("textbox", { name: "Repository", exact: true }).fill(targetRepository);
  await access.getByRole("button", { name: "Save access", exact: true }).click();
  await expect(access).toBeHidden();
  expect(await json(await request.get(grantPath))).toEqual({
    grant: { mode: "allowed", agentId: support.id, repository: targetRepository },
  });
  await expect(advisory.getByText("Allowed", { exact: true })).toBeVisible();
  await expect(advisory.getByText(`Plain Support · ${targetRepository}`, { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("github-advisory-access.png") });

  const testAction = async (agentId: string, repo: string) => json<{ decision: string }>(
    await request.post(`${connectionPath}/test-calls`, {
      data: { agentId, toolName: readAdvisories, parameters: { owner: "paperclipai", repo } },
    }),
  );
  expect(await testAction(other.id, "paperclip")).toMatchObject({ decision: "off" });
  expect(await testAction(support.id, "paperclip-cloud")).toMatchObject({ decision: "off" });

  await advisory.getByRole("button", { name: "Test as Plain Support", exact: true }).click();
  const actionTest = page.getByRole("dialog", { name: /Test .*repository security advisories/i });
  await expect(actionTest.getByRole("textbox", { name: "Owner", exact: true })).toHaveValue("paperclipai");
  await expect(actionTest.getByRole("textbox", { name: "Repo", exact: true })).toHaveValue("paperclip");
  const browserTestResult = page.waitForResponse((response) => (
    new URL(response.url()).pathname === `${connectionPath}/test-calls` && response.request().method() === "POST"
  ));
  await actionTest.getByRole("button", { name: "Run", exact: true }).click();
  const result = await browserTestResult;
  expect(result.status()).toBe(200);
  expect(await result.json()).toMatchObject({ decision: "allowed", result: expect.any(Object) });
  await expect(actionTest.getByText(/Private repository advisory fixture/).first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("github-advisory-test.png") });

  const runs = await seedActiveChatRuns(company.id, chat.id, support, other);
  const supportHeaders = await createRunSession(request, company.id, runs.find(({ agentId }) => agentId === support.id)!);
  const otherHeaders = await createRunSession(request, company.id, runs.find(({ agentId }) => agentId === other.id)!);
  const listActions = async (headers: Record<string, string>) => {
    const tools = await json<GatewayAction[]>(await request.get("/api/tool-gateway/tools", { headers }));
    return tools.filter((tool) => tool.connectionId === connectionId);
  };
  const supportActions = await listActions(supportHeaders);
  const scopedAction = supportActions.find(({ upstreamToolName }) => upstreamToolName === readAdvisories);
  expect(scopedAction).toBeDefined();
  expect(supportActions.map(({ upstreamToolName }) => upstreamToolName)).not.toContain("list_global_security_advisories");
  expect(supportActions.map(({ upstreamToolName }) => upstreamToolName)).not.toContain("list_org_repository_security_advisories");
  const otherActions = await listActions(otherHeaders);
  expect(otherActions.map(({ upstreamToolName }) => upstreamToolName)).not.toContain(readAdvisories);

  const call = (headers: Record<string, string>, repo: string) => request.post("/api/tool-gateway/tools/call", {
    headers,
    data: { tool: scopedAction!.name, parameters: { owner: "paperclipai", repo } },
  });
  expect((await call(supportHeaders, "paperclip-cloud")).status()).toBe(403);
  expect([403, 404]).toContain((await call(otherHeaders, "paperclip")).status());
  const gatewayResult = await json(await call(supportHeaders, "paperclip"));
  expect(gatewayResult).toEqual(expect.objectContaining({ result: expect.anything() }));
  expect(JSON.stringify(gatewayResult)).toContain("Private repository advisory fixture");
  expect((await json<Agent>(await request.get(`/api/agents/${support.id}`))).permissions.trustPreset).toBe("low_trust_review");
});
