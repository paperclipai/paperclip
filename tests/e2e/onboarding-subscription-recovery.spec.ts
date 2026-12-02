import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function setup(page: Page) {
  const response = await page.request.post("/api/companies", { data: { name: `Subscription recovery ${randomUUID()}` } });
  expect(response.ok()).toBe(true);
  const company = await response.json();
  const accounts = ["Primary Claude", "Backup Claude", "Personal Codex"].map((name, index) => ({
    id: randomUUID(), grantId: randomUUID(), companyId: company.id, provider: index === 2 ? "openai" : "anthropic",
    method: "subscription", name, ownership: "personal", ownerUserId: "local-board", status: "connected", isDefault: index !== 1,
  }));
  const candidates = { claude_local: ["claude-opus-5-5", "claude-sonnet-5-5"], codex_local: ["gpt-6.1-sol", "gpt-6-luna"] };
  const probes: Array<{ provider: string; model: string; grantId?: string }> = [];
  const hires: Array<Record<string, any>> = [];
  const removed: string[] = [];
  let agent: Record<string, any> | undefined;
  let outcome: "quota" | "models" | "fallback" | "pass" = "quota";
  await page.addInitScript(({ company }) => localStorage.setItem("paperclip-onboarding-state", JSON.stringify({
    step: 3, companyName: company.name, createdCompanyId: company.id, createdCompanyPrefix: company.issuePrefix,
    agentName: "Recovery lead", agentRole: "general",
  })), { company });
  await page.route("**/api/health", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), onboardingModels: candidates } });
  });
  await page.route("**/api/adapters**", async route => {
    const response = await route.fetch();
    const rows = await response.json();
    await route.fulfill({ response, json: rows.map((row: any) => ({ ...row, defaultRunner: "legacy", supportedRunners: ["legacy"] })) });
  });
  await page.route(`**/companies/${company.id}/ai-connections`, route => route.fulfill({ json: {
    currentUserId: "local-board", canManageConnections: true, connections: accounts.filter(account => !removed.includes(account.id)),
  } }));
  await page.route(`**/companies/${company.id}/ai-connections/default`, async route => {
    const { grantId } = route.request().postDataJSON();
    const selected = accounts.find(account => account.grantId === grantId)!;
    for (const account of accounts.filter(account => account.provider === selected.provider)) account.isDefault = account === selected;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/tool-connections/*", async route => {
    if (route.request().method() !== "DELETE") return route.continue();
    removed.push(new URL(route.request().url()).pathname.split("/").at(-1)!);
    await route.fulfill({ json: { removal: { providerAccess: "revoked" } } });
  });
  await page.route("**/ai-connections/local/attempts", route => route.fulfill({ json: { sessionId: "new-login", expiresAt: "2099-01-01T00:00:00Z" } }));
  await page.route("**/ai-connections/local/attempts/*", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/ai-connections/local/check", route => route.fulfill({ json: {
    status: "sign_in_required", error: "Sign in to your replacement account", authorizationUrl: "https://claude.ai/login",
  } }));
  await page.route("**/api/agents/*", async route => {
    if (!agent || !route.request().url().includes(agent.id)) return route.continue();
    if (route.request().method() === "PATCH") agent = { ...agent, ...route.request().postDataJSON() };
    await route.fulfill({ json: agent });
  });
  await page.route(`**/companies/${company.id}/agent-hires`, async route => {
    hires.push(route.request().postDataJSON());
    await route.fulfill({ json: { agent: { ...agent, ...hires.at(-1), status: "idle" }, approval: null } });
  });
  await page.route("**/adapters/*/test-environment", async route => {
    const request = route.request().postDataJSON();
    const provider = route.request().url().includes("claude_local") ? "anthropic" : "openai";
    const model = request.adapterConfig.model;
    probes.push({ provider, model, grantId: accounts.find(account => account.provider === provider && account.isDefault)?.grantId });
    const fail = outcome === "quota" || outcome === "models" || (outcome === "fallback" && model === candidates.claude_local[0]);
    await route.fulfill({ json: { adapterType: "paperclip_runner", testedAt: "2099-01-01", status: fail ? "fail" : "pass",
      checks: [{ code: fail ? `runner_hello_probe_${outcome === "quota" ? "quota_exhausted" : "model_unavailable"}` : "runner_hello_probe_passed",
        level: fail ? "error" : "info", message: fail ? "This subscription cannot complete the model check." : "Verified" }] } });
  });
  await page.goto("/onboarding");
  await page.locator("#onboarding-agent-name").fill("Recovery lead");
  const created = page.waitForResponse(response => response.request().method() === "POST"
    && response.url().endsWith(`/companies/${company.id}/agents`));
  await page.getByRole("button", { name: "Next", exact: true }).click();
  agent = await (await created).json();
  await page.getByRole("radio", { name: /Claude/ }).click();
  await expect(page.getByRole("button", { name: "Use another subscription" })).toBeVisible();
  return { accounts, candidates, probes, hires, removed, company, setOutcome: (value: typeof outcome) => { outcome = value; } };
}

test("onboarding verifies a replacement subscription, saves its working model, and keeps agent details", async ({ page }) => {
  const fixture = await setup(page);
  expect(fixture.probes).toHaveLength(1);
  fixture.setOutcome("fallback");
  await page.getByRole("button", { name: "Use another subscription" }).click();
  await page.getByRole("button", { name: "Use Backup Claude", exact: true }).click();
  await expect.poll(() => fixture.hires.length).toBe(1);
  expect(fixture.probes.slice(1)).toEqual(fixture.candidates.claude_local.map(model => ({
    provider: "anthropic", model, grantId: fixture.accounts[1]!.grantId,
  })));
  expect(fixture.hires[0]).toMatchObject({ name: "Recovery lead", adapterConfig: { model: "claude-sonnet-5-5" } });
  expect(fixture.removed).toEqual([]);
});

test("onboarding can delete a refused subscription, request fresh sign-in and switch providers", async ({ page }) => {
  const fixture = await setup(page);
  fixture.setOutcome("models");
  await page.getByRole("button", { name: "Use another subscription" }).click();
  await page.getByRole("button", { name: "Use Backup Claude", exact: true }).click();
  await expect.poll(() => fixture.probes.length).toBe(3);
  await page.getByRole("button", { name: "Remove this connection", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Backup Claude");
  expect(fixture.removed).toEqual([]);
  await page.getByRole("button", { name: "Remove connection", exact: true }).click();
  await expect.poll(() => fixture.removed).toEqual([fixture.accounts[1]!.id]);
  await expect(page.getByText("Sign in to your replacement account", { exact: true })).toBeVisible();
  expect(fixture.probes).toHaveLength(3);
  await page.getByRole("button", { name: "Change provider", exact: true }).click();
  fixture.setOutcome("pass");
  await page.getByRole("radio", { name: /OpenAI/ }).click();
  await expect.poll(() => fixture.hires.length).toBe(1);
  expect(fixture.probes.at(-1)).toMatchObject({ provider: "openai", model: "gpt-6.1-sol", grantId: fixture.accounts[2]!.grantId });
  expect(fixture.hires[0]).toMatchObject({ name: "Recovery lead", adapterType: "codex_local", adapterConfig: { model: "gpt-6.1-sol" } });
});
