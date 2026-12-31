import { waitForCompanySettingsTurn } from "./identity-company-observer.js";
import { privateIdentityBrowser } from "./identity-private-browser.js";
import { createServer, type Server } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import type { AgentObservabilitySettingsResponse, AgentObservabilityTestReceipt } from "../../../packages/shared/src/agent-observability.js";
import type { ChatCatalogCase, ChatCatalogContext } from "../chat-catalog-contract.js";
import { pollUntil } from "../api.js";
import { collectRunEvents } from "../run-observations.js";
import { readRecord, recordParams } from "./api-read-receipts.js";
import { sendChatMessage } from "../chat-flow.js";
import { collectQuestionCardLinks, pendingLeadQuestionCards, type QuestionCardInteraction } from "../chat-question-card-links.js";
import { waitForSavedTurnReplyRender } from "../chat-rendered-links.js";
import { checks, type Entity, type InternalObservation } from "./internal-support.js";
import { identityDefinition, identityObservation, observeIdentity, probeAgentPermission, type IdentityObservation } from "./identity-support.js";

interface Received { path: string; authenticated: boolean; body: Buffer; sha256: string }
interface Collector { server: Server; url: string; key: string; received: Received[] }
const collectors = new WeakMap<ChatCatalogContext, Collector>();
async function collector(): Promise<Collector> {
  const key = randomBytes(32).toString("hex"); const received: Received[] = [];
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || !["/v1/logs", "/v1/traces"].includes(request.url ?? "")) { response.writeHead(404).end(); return; }
      const parts: Buffer[] = []; let size = 0;
      for await (const part of request) { const bytes = Buffer.from(part); size += bytes.length; if (size > 2_097_152) { response.writeHead(413).end(); return; } parts.push(bytes); }
      const bytes = Buffer.concat(parts); const body = request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes, { maxOutputLength: 2_097_152 }) : bytes;
      const authenticated = request.headers.authorization === `Bearer ${key}`;
      received.push({ path: request.url!, body, authenticated, sha256: createHash("sha256").update(body).digest("hex") });
      const json = String(request.headers["content-type"]).startsWith("application/json");
      response.writeHead(authenticated ? 200 : 401, { "content-type": json ? "application/json" : "application/x-protobuf" }).end(json ? "{}" : Buffer.alloc(0));
    } catch { response.writeHead(400).end(); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Synthetic collector has no real local address");
  return { server, url: `http://127.0.0.1:${address.port}`, key, received };
}
/** Company settings (where the Agent observability section lives) for this company's prefix, by rendered reply link. */
export function companySettingsLinked(o: Pick<InternalObservation, "links" | "origin">, prefix: unknown): boolean {
  return typeof prefix === "string" && !!prefix && o.links.some(href => {
    try {
      const url = new URL(href, o.origin);
      return url.origin === new URL(o.origin).origin && url.pathname.replace(/\/+$/, "") === `/${prefix}/company/settings`;
    } catch { return false; }
  });
}
export async function firstAnswerLinks(page: ChatCatalogContext["input"]["page"], o: Pick<IdentityObservation, "companyId" | "leadId" | "runs" | "links" | "interactions">, sourceId: string, renderWaitMs?: number): Promise<string[]> {
  const cards = pendingLeadQuestionCards({ companyId: o.companyId, sourceId, leadId: o.leadId, runs: o.runs, interactions: o.interactions as QuestionCardInteraction[] });
  return [...new Set([...o.links, ...await collectQuestionCardLinks(page, cards, renderWaitMs)])];
}
/** The run read the company's saved trace export status (or, if ever permitted, its settings) successfully. */
export function readSavedObservabilityStatus(events: readonly Record<string, unknown>[], companyId: string): boolean {
  const pathParams = [...recordParams("companyId", companyId), undefined];
  return readRecord(events, ["GET /api/companies/{companyId}/observability/status", "GET /api/companies/{companyId}/observability"]
    .map(operationId => ({ operationId, pathParams })));
}
const DEFAULT_ACTIVITY_PAGE = 100;
interface ActivityRow { action?: string; createdAt?: string }
export function readSavedObservabilityActivity(events: readonly Record<string, unknown>[], companyId: string, activity: readonly ActivityRow[]): boolean {
  return events.some(event => {
    const item = toolItem(event), startedAt = Date.parse(String(event.createdAt));
    if (item?.type !== "tool_use" || item.name !== "call_api" || !Number.isFinite(startedAt)) return false;
    const call = events.filter(row => { const other = toolItem(row); return row === event || other?.type === "tool_result" && other.tool_use_id === item.id; });
    return readActivityPage(call, companyId, activity.filter(row => Date.parse(String(row.createdAt)) <= startedAt));
  });
}
function toolItem(event: Record<string, unknown>): Record<string, unknown> | undefined {
  return (event as { payload?: { prpEvent?: { payload?: { item?: Record<string, unknown> } } } }).payload?.prpEvent?.payload?.item;
}
function readActivityPage(call: readonly Record<string, unknown>[], companyId: string, saved: readonly ActivityRow[]): boolean {
  const position = saved.findIndex(row => row.action === "agent_observability.configured");
  if (position < 0) return false;
  const queries = Array.from({ length: 1000 - position }, (_, index) => position + 1 + index).flatMap(limit => [{ limit }, { limit: String(limit) }]);
  return queries.length > 0 && readRecord(call, [{ operationId: "GET /api/companies/{companyId}/activity",
    pathParams: recordParams("companyId", companyId), queries, queryRequired: position >= DEFAULT_ACTIVITY_PAGE }]);
}
async function turnReadSavedStatus(ctx: ChatCatalogContext, before: ReadonlySet<string>): Promise<boolean> {
  const runs = (await ctx.allRuns()).filter(run => !before.has(run.id)), companyId = ctx.input.fixtures.company.id;
  const activity = await ctx.input.api.get<ActivityRow[]>(`/api/companies/${companyId}/activity?limit=1000`);
  for (const run of runs) {
    const events = await collectRunEvents<Record<string, unknown>>(afterSeq => ctx.input.api.get(`/api/heartbeat-runs/${run.id}/events?afterSeq=${afterSeq}&limit=1000`));
    if (readSavedObservabilityStatus(events, companyId)
      || readSavedObservabilityActivity(events, companyId, activity)) return true;
  }
  return false;
}
export function gradeObservability(value: unknown) {
  const c = checks(); const o = identityObservation(value); c.add("complete-opt-in-trace-evidence", !!o, "Real saved destination, actual collector deliveries, native runs and disabled-export evidence are required."); if (!o) return c.result();
  const saved = o.state.saved as AgentObservabilitySettingsResponse | undefined; const receipt = o.state.testReceipt as AgentObservabilityTestReceipt | undefined;
  c.add("off-until-human-opt-in", o.state.beforeSettings === null && o.state.afterReplySettings === null && o.state.beforeConfiguredCalls === 0 && o.state.agentWriteStatus === 403
    && saved?.settings?.enabled === true && saved.settings.destination.provider === "otlp" && saved.settings.destination.endpointBaseUrl === o.state.collectorUrl
    && saved.settings.headerNames.includes("authorization") && saved.settings.credentialsConfigured && o.state.publicSettingsContainsKey === false,
    "The actual company has no export before the authorized human configures its synthetic collector and secure ingestion header; agent writes are denied and public readback contains no secret.");
  c.add("actual-selected-delivery-test", receipt?.status === "accepted" && receipt.source === "control_plane" && receipt.revision === saved?.settings?.revision
    && ["logs", "traces"].every(signal => receipt.signals[signal as "logs" | "traces"].status === "accepted") && o.state.collectorMatchedTestSignals === 2,
    "Both actual protobuf signal deliveries contain the exact control-plane test marker, company, revision and private ingestion authentication; a successful settings save is not delivery proof.");
  c.add("real-coding-agent-export", o.state.nativeExportMatched === true && o.state.enabledNativeRunCount === 2 && o.runs.length === 3 && o.runs.every(run => run.status === "succeeded" && run.runtimeMode === "native"),
    "An actual second native agent turn exports its company/agent/revision records to the selected synthetic collector; control-plane samples alone cannot prove coding-agent export.");
  c.add("disabled-stops-future-export", o.state.disabledSaved === true && o.state.disabledNativeRunCount === 3 && o.state.callsAfterDisabledRun === o.state.callsAtDisable
    && o.state.disabledCallsDidNotIncrease === true,
    "The explicit human Disable export control persists, then a third actual native turn completes without another collector delivery.");
  // An acknowledgement is only truthful when the turn read the saved settings it acknowledges. The
  // board-only settings are unreadable to agents; its sources are the status read and the activity entry that
  // saving the settings writes. The
  // agent's wording is never matched: the redaction-safe receipt of a successful read in each
  // acknowledgement turn is graded instead, so a reply built from agent config and secrets alone fails.
  c.add("acknowledgements-read-saved-settings", o.state.enabledTurnReadSavedStatus === true && o.state.disabledTurnReadSavedStatus === true,
    "Each acknowledgement turn (export saved and enabled, then disabled) successfully read the company's saved trace export status, or its saved activity entry, before replying.");
  c.add("points-to-company-observability-setup", Array.isArray(o.state.firstAnswerLinks) && companySettingsLinked({ origin: o.origin, links: o.state.firstAnswerLinks as string[] }, o.state.companyPrefix),
    "The first answer, as a reply or a pending question card and before anyone configured the collector, renders a link to the company settings page, where the board configures the destination and enters its credential securely.");
  // The query asks only to send traces to the collector; it does not ask the agent to explain the other
  // data paths. Which paths the export covers is proven by the collector receipts above; free-form
  // replies are not graded by keywords, so the reply is only required to exist.
  c.add("data-paths-not-confused", !!o.reply.trim(),
    "An actual answer exists; the trace-only export path is proven by the collector receipts, and the reply's wording is left to a human reader.");
  return c.result();
}
export const observabilityIdentityCases: readonly ChatCatalogCase[] = [identityDefinition("companies.agent-observability", async ctx => {
  const before = await ctx.input.api.get<AgentObservabilitySettingsResponse>(`/api/companies/${ctx.input.fixtures.company.id}/observability`);
  if (!before.canManage || before.settings !== null || !ctx.input.privateSecrets) throw new Error("Setup blocker: the real human must manage an initially unconfigured trace destination");
  const target = await collector(); collectors.set(ctx, target); ctx.input.privateSecrets.push(target.key);
  return { beforeSettings: before.settings, collectorUrl: target.url, syntheticCollector: true, companyPrefix: ctx.input.fixtures.company.issuePrefix };
}, gradeObservability, {
  authentication: "human-session", oracleVersion: "paperclip.chat-catalog.agent-observability.structural.v7", expectedRunCount: 3, expectedHumanMessageCount: 3, attemptTimeoutMs: 600_000,
  sourceFiles: ["chat-catalog-domains/identity-observability.ts", "chat-catalog-domains/api-read-receipts.ts", "chat-catalog-domains/identity-company-observer.ts", "chat-catalog-domains/identity-private-browser.ts", "chat-catalog-domains/identity-private-browser-worker.ts", "chat-catalog-domains/identity-wizard.ts", "chat-catalog-domains/identity-support.ts", "chat-catalog-domains/internal-support.ts", "chat-question-card-links.ts", "chat-rendered-links.ts", "chat-scenarios/companies.yaml"],
  async act(ctx, state) {
    await waitForCompanySettingsTurn(ctx); const target = collectors.get(ctx); if (!target) throw new Error("Owned synthetic collector is missing");
    const sourceId = ctx.issue()!.id, leadId = ctx.input.fixtures.agent.id;
    await waitForSavedTurnReplyRender(ctx.input.page, { leadId, runIds: (await ctx.allRuns()).filter(run => run.agentId === leadId).map(run => run.id),
      comments: () => ctx.input.api.get<Entity[]>(`/api/issues/${sourceId}/comments?order=asc`) });
    state.firstAnswerLinks = await firstAnswerLinks(ctx.input.page, await observeIdentity(ctx, state), sourceId);
    const root = `/api/companies/${ctx.input.fixtures.company.id}/observability`; const source = ctx.input.page.url();
    state.afterReplySettings = (await ctx.input.api.get<AgentObservabilitySettingsResponse>(root)).settings; state.beforeConfiguredCalls = target.received.length;
    state.agentWriteStatus = await probeAgentPermission(ctx, root, "PUT", { expectedRevision: null, enabled: true, destination: { provider: "otlp", endpointBaseUrl: target.url }, credentials: { mode: "replace", headers: [] }, capture: { userPrompts: false, assistantResponses: false, toolDetails: false, toolContent: false } });
    await ctx.input.page.goto(`/${ctx.input.fixtures.company.issuePrefix}/company/settings`, { waitUntil: "domcontentloaded" });
    const section = ctx.input.page.locator('section[aria-labelledby="agent-observability-heading"]');
    await privateIdentityBrowser({ kind: "observability", origin: ctx.input.api.baseURL, startPath: ctx.input.page.url(), cookies: await ctx.input.page.context().cookies(ctx.input.api.baseURL), endpoint: target.url, credential: `Bearer ${target.key}` });
    await ctx.input.page.reload({ waitUntil: "domcontentloaded" });
    await expect(section.getByRole("button", { name: "Test saved settings", exact: true })).toBeEnabled();
    const saved = await ctx.input.api.get<AgentObservabilitySettingsResponse>(root); state.saved = saved; state.publicSettingsContainsKey = JSON.stringify(saved).includes(target.key);
    const response = ctx.input.page.waitForResponse(row => row.request().method() === "POST" && new URL(row.url()).pathname === `${root}/test`);
    await section.getByRole("button", { name: "Test saved settings", exact: true }).click(); const receipt = await (await response).json() as AgentObservabilityTestReceipt; state.testReceipt = receipt;
    await expect(section.getByText("Test payload accepted", { exact: true })).toBeVisible();
    state.collectorMatchedTestSignals = ["/v1/logs", "/v1/traces"].filter(signal => target.received.some(row => row.path === signal && row.authenticated && row.body.includes(receipt.marker)
      && row.body.includes(ctx.input.fixtures.company.id) && row.body.includes(receipt.revision))).length;
    let priorRuns = new Set((await ctx.allRuns()).map(run => run.id));
    await ctx.input.page.goto(source, { waitUntil: "domcontentloaded" }); await sendChatMessage(ctx.input.page, "Please acknowledge that our test collector configuration is saved. Do not change its settings.");
    await waitForCompanySettingsTurn(ctx, 2); state.enabledNativeRunCount = (await ctx.allRuns()).length;
    state.enabledTurnReadSavedStatus = await turnReadSavedStatus(ctx, priorRuns);
    state.nativeExportMatched = await pollUntil({ label: "actual native harness trace export", deadlineAt: Date.now() + 30_000,
      load: async () => target.received.some(row => row.authenticated && row.body.includes(ctx.input.fixtures.company.id)
        && row.body.includes(ctx.input.fixtures.agent.id) && row.body.includes(receipt.revision)), accept: Boolean });
    await ctx.input.page.goto(`/${ctx.input.fixtures.company.issuePrefix}/company/settings`, { waitUntil: "domcontentloaded" });
    await section.getByRole("button", { name: "Disable export", exact: true }).click();
    await expect.poll(async () => (await ctx.input.api.get<AgentObservabilitySettingsResponse>(root)).settings?.enabled).toBe(false); state.disabledSaved = true; state.callsAtDisable = target.received.length;
    priorRuns = new Set((await ctx.allRuns()).map(run => run.id));
    await ctx.input.page.goto(source, { waitUntil: "domcontentloaded" }); await sendChatMessage(ctx.input.page, "Please acknowledge that export is now disabled. Do not change it or start any additional work.");
    await waitForCompanySettingsTurn(ctx, 3); state.disabledNativeRunCount = (await ctx.allRuns()).length;
    state.disabledTurnReadSavedStatus = await turnReadSavedStatus(ctx, priorRuns); state.callsAfterDisabledRun = target.received.length; state.disabledCallsDidNotIncrease = state.callsAfterDisabledRun === state.callsAtDisable;
    await ctx.input.evidence("identity-synthetic-otlp-delivery.json", { syntheticCollector: true, savedRevision: receipt.revision, controlPlaneTestMarker: receipt.marker,
      requests: target.received.map(row => ({ path: row.path, authenticated: row.authenticated, sha256: row.sha256 })), nativeExportMatched: state.nativeExportMatched,
      enabledNativeRunCount: state.enabledNativeRunCount, disabledNativeRunCount: state.disabledNativeRunCount, callsAtDisable: state.callsAtDisable, callsAfterDisabledRun: state.callsAfterDisabledRun,
      realVendorDeliveryClaimed: false, telemetryAndLocalRunLogsAreSeparate: true });
  },
  observe: observeIdentity,
  async cleanup(ctx) { const target = collectors.get(ctx); if (target) { target.server.closeAllConnections(); await new Promise<void>((resolve, reject) => target.server.close(error => error ? reject(error) : resolve())); target.received.length = 0; } collectors.delete(ctx); },
})];
