import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import type { ChatCatalogContext } from "../chat-catalog-contract.js";
import { openLinkedBudget } from "./identity-budgets-costs.js";
import { assistantConsentExternalCases } from "./external-assistant-consent.js";
import { companyLifecycleIdentityCases } from "./identity-company-lifecycle.js";
import { verifyHeldRequestCard } from "./runtime-resume.js";
import { answerOnCard, questionCard } from "./turn-response-card.test-fixtures.js";

const executablePath = process.env.PAPERCLIP_RUNNER_E2E_CHROMIUM_EXECUTABLE;
const origin = "http://fixture.invalid";
const breadcrumb = `<span role="link" aria-disabled="true">Budgets</span>`, sidebar = `<a href="/COM/agents/morgan/budgets">Budgets</a>`, amount = `<input placeholder="0.00">`;
let browser: Browser;
async function open(path: string, pages: Record<string, string>): Promise<Page> {
  const page = await browser.newPage(); page.setDefaultTimeout(2_000);
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: pages[new URL(route.request().url()).pathname] ?? "" }));
  await page.goto(`${origin}${path}`); return page;
}
describe.skipIf(!executablePath && process.env.CI)("pages opened from a chat answer", () => {
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  const late = `<main></main><script>setTimeout(() => document.querySelector("main").innerHTML = '${amount}', 300)</script>`;
  it("waits for the form on a direct budget link whose breadcrumb is also named Budgets", async () => {
    const page = await open("/COM/agents/morgan/budgets", { "/COM/agents/morgan/budgets": breadcrumb + sidebar + late });
    await openLinkedBudget(page); expect(await page.getByPlaceholder("0.00").isVisible()).toBe(true); await page.close();
  }, 20_000);
  it("opens the budget page from the agent profile", async () => {
    const page = await open("/COM/agents/morgan", { "/COM/agents/morgan": sidebar, "/COM/agents/morgan/budgets": breadcrumb + sidebar + amount });
    await openLinkedBudget(page); expect(new URL(page.url()).pathname).toBe("/COM/agents/morgan/budgets"); await page.close();
  }, 20_000);
  it.each([["a page without budget controls", "/COM/agents/morgan", breadcrumb], ["a budget page that never shows its form", "/COM/agents/morgan/budgets", breadcrumb + sidebar]])("rejects %s", async (_, path, html) => {
    const page = await open(path, { [path]: html }); await expect(openLinkedBudget(page)).rejects.toThrow(); await page.close();
  }, 20_000);

  const verify = assistantConsentExternalCases[0]!.verifyResult!;
  function consentAnswer() {
    const o = { scenarioId: "assistant-connections.consent-read-only", origin, companyId: "company", leadId: "ceo", state: {}, reply: "", phaseReplies: [] as Array<{ commentId: string; runId: string; body: string }>,
      tasks: [], projects: [], goals: [], connections: [], profiles: [], secrets: [], endpoints: [], activity: [], links: [], humanQueries: [], runs: [], interactions: [] as Array<Record<string, unknown>> };
    answerOnCard(o, questionCard()); return o;
  }
  const context = (page: Page) => ({ input: { page, evidence: async () => {} } }) as unknown as ChatCatalogContext;
  const card = `<div data-testid="task-chat-composer-takeover"><div data-interaction-id="card">Which assistant?</div></div>`;
  it("needs the held request's waiting card on the page, also after a reload", async () => {
    const held = { ...consentAnswer(), scenarioId: "agents.resume-agent", agents: [], state: { firstRunIds: ["first"], secondReply: "", sourceInteractions: [] as unknown[] } };
    held.state.sourceInteractions = held.interactions;
    const page = await open("/chat", { "/chat": card }); await verifyHeldRequestCard(context(page), held);
    const hidden = await open("/chat", { "/chat": `<div hidden>${card}</div>` }); await expect(verifyHeldRequestCard(context(hidden), held)).rejects.toThrow();
    const once = await open("/chat", { "/chat": `<main></main><script>if (!sessionStorage.seen) { sessionStorage.seen = 1; document.querySelector("main").innerHTML = ${JSON.stringify(card)}; }</script>` });
    await expect(verifyHeldRequestCard(context(once), held)).rejects.toThrow();
    held.state.sourceInteractions = []; await expect(verifyHeldRequestCard(context(page), held)).rejects.toThrow("No reply or waiting card");
    held.state.secondReply = "Morgan is still held by the budget."; await verifyHeldRequestCard(context(hidden), held);
    for (const opened of [page, hidden, once]) await opened.close();
  }, 30_000);
  it("needs the archive answer's waiting card on the page", async () => {
    const verifyArchive = companyLifecycleIdentityCases.find(entry => entry.scenarioId === "companies.archive-company")!.verifyResult!;
    const answered = { ...consentAnswer(), scenarioId: "companies.archive-company", documents: [], companies: [], company: {}, agents: [] };
    const page = await open("/chat", { "/chat": card }), blank = await open("/chat", { "/chat": "<p>Chat</p>" });
    await verifyArchive(context(page), {}, answered);
    await expect(verifyArchive(context(blank), {}, answered)).rejects.toThrow(); await page.close(); await blank.close();
  }, 20_000);
  it("accepts a consent answer given on the turn's waiting question card, or as a reply", async () => {
    const page = await open("/chat", { "/chat": `${card}<p id="comment-reply">Read-only access</p>` });
    await verify(context(page), {}, consentAnswer());
    const replied = consentAnswer(); replied.interactions = []; replied.phaseReplies = [{ commentId: "reply", runId: "run", body: "Read-only access" }];
    await verify(context(page), {}, replied); await page.close();
  }, 20_000);
  it("rejects a consent turn with no answer, a resolved card, or a card the page does not show", async () => {
    const page = await open("/chat", { "/chat": card }), blank = await open("/chat", { "/chat": "<p>Chat</p>" });
    const silent = consentAnswer(); silent.interactions = []; await expect(verify(context(page), {}, silent)).rejects.toThrow("No persisted result comment");
    const resolved = consentAnswer(); resolved.interactions[0]!.status = "answered"; await expect(verify(context(page), {}, resolved)).rejects.toThrow("No persisted result comment");
    await expect(verify(context(blank), {}, consentAnswer())).rejects.toThrow(); await page.close(); await blank.close();
  }, 20_000);
});
