import { expect, test, type Page, type Response } from "@playwright/test";
import { privateIdentityBrowser } from "./identity-private-browser.js";
import { pollUntil } from "../api.js";
import type { AiConnectionList } from "../../../packages/shared/src/ai-connections.js";
import type { ConnectionGrantsResponse, ToolConnectionInstall } from "../../../packages/shared/src/types/tool-access.js";
import { NEW_COMPANY_MODEL, NativeProofFailure, nativeProbeCause, nativeProbeFailureReason, nativeSetupRequest, requireNativeFirstAgentProof,
  type NativeCompany, type NativeFirstAgent, type NativeSetupProbe, type NativeSetupRequest, type NewCompanyNativeReceipt } from "./identity-new-company-native-proof.js";
import type { IdentityPrivateStep } from "./identity-private-browser-steps.js";
export type { NewCompanyNativeReceipt } from "./identity-new-company-native-proof.js";
interface Input {
  page: Page; origin: string; companyName: string; agentName: string; credential: string; deadlineAt: number;
  onCompany(id: string): void; onConnection(companyId: string, connectionId: string, grantId: string): void;
  evidence(name: string, value: unknown): Promise<void>;
}
export async function finishNativeNewCompany(input: Input): Promise<NewCompanyNativeReceipt> {
  const receipt = await privateIdentityBrowser({ kind: "new-company-native", origin: input.origin, startPath: input.page.url(),
    cookies: await input.page.context().cookies(input.origin), companyName: input.companyName, agentName: input.agentName,
    credential: input.credential, deadlineAt: input.deadlineAt }, { company: input.onCompany, connection: input.onConnection });
  if (!receipt.newCompany) throw new Error("Private new-company setup returned no closed result");
  await input.page.goto(new URL(receipt.newCompany.readyConversationPath, input.origin).href, { waitUntil: "domcontentloaded" });
  await input.evidence("identity-public-new-company-native-result.json", receipt.newCompany); return receipt.newCompany;
}
/** Only the existing standalone private credential worker may call this. */
export async function runNativeNewCompanyInPrivateBrowser(input: Input & {
  registerCompany(company: NativeCompany): Promise<void>;
  registerConnection(companyId: string, connectionId: string, grantId: string): Promise<void>;
  /** Names the fixed step in progress, for the child's closed failure record. */
  step?(name: IdentityPrivateStep): void;
}): Promise<NewCompanyNativeReceipt> {
  const step = (name: IdentityPrivateStep) => input.step?.(name);
  let attached = false; try { test.info(); attached = true; } catch { /* standalone only */ }
  if (attached) throw new Error("Credential-bearing company setup requires the private child");
  const { page, origin } = input;
  const remaining = () => Math.max(1, Math.min(180_000, input.deadlineAt - Date.now()));
  const get = async <T>(endpoint: string): Promise<T> => {
    const response = await page.context().request.get(origin + endpoint, { timeout: Math.min(30_000, remaining()) });
    if (!response.ok()) throw new Error(`Public company setup read returned HTTP ${response.status()}`); return response.json() as Promise<T>;
  };
  step("new-company-create"); const session = await get<{ user: { id: string } }>("/api/auth/get-session");
  const before = await get<NativeCompany[]>("/api/companies");
  await page.getByRole("button", { name: /^Open .+ (?:organization|workspace|company) switcher$/i }).click();
  await page.getByRole("menuitem", { name: "Create organization", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What is the name of your organization?", exact: true })).toBeVisible();
  await page.locator("#onboarding-company-name").fill(input.companyName);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator("#onboarding-agent-name")).toBeVisible();
  const company = await pollUntil({ label: "actual saved new company", deadlineAt: input.deadlineAt,
    load: () => get<NativeCompany[]>("/api/companies"), accept: rows => rows.filter(row => !before.some(old => old.id === row.id) && row.name === input.companyName).length === 1 })
    .then(rows => rows.find(row => !before.some(old => old.id === row.id) && row.name === input.companyName)!);
  await input.registerCompany(company); input.onCompany(company.id);
  step("new-company-draft"); await page.locator("#onboarding-agent-name").fill(input.agentName);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Connect a model", exact: true })).toBeVisible();
  const setupAgents = await pollUntil({ label: "wizard-saved first-agent draft", deadlineAt: input.deadlineAt,
    load: () => get<NativeFirstAgent[]>(`/api/companies/${company.id}/agents`), accept: rows => rows.length > 0 && rows.every(row => row.name === input.agentName) });
  const provisional = setupAgents[0]!;
  if (setupAgents.length !== 1 || provisional.pauseReason !== "setup" || provisional.lifecycleState === "ready")
    throw new Error("The wizard did not hold exactly one unfinished first-agent draft before the account step");
  const environments = await get<Array<{ id: string; driver: string }>>(`/api/companies/${company.id}/environments?driver=local`);
  if (environments.length !== 1 || environments[0]?.driver !== "local") throw new Error("Company setup requires the actual available local target");
  const environment = environments[0]!;
  let connection: { connectionId: string; grantId: string } | undefined; let responseSequence = 0;
  const probes: NativeSetupProbe[] = [], hires: Array<NativeSetupRequest & { httpStatus: number; resultAgentId: string }> = [];
  const reads = new Set<Promise<void>>(), errors: unknown[] = [];
  const onResponse = (response: Response) => {
    const url = new URL(response.url()); if (url.origin !== origin || response.request().method() !== "POST") return;
    const account = url.pathname === `/api/companies/${company.id}/ai-connections`;
    const probe = url.pathname.match(new RegExp(`^/api/companies/${company.id}/adapters/([^/]+)/test-environment$`));
    const hire = url.pathname === `/api/companies/${company.id}/agent-hires`;
    if (!account && !probe && !hire) return;
    const sequence = ++responseSequence;
    const pending = (async () => {
      const body = response.request().postDataJSON() as Record<string, unknown>;
      const result = await response.json() as Record<string, unknown>;
      if (account) {
        if (response.status() !== 201 || typeof result.connectionId !== "string" || typeof result.grantId !== "string") throw new Error("Public account creation receipt missing");
        await input.registerConnection(company.id, result.connectionId, result.grantId);
        if (connection || body.provider !== "openrouter" || body.method !== "api_key" || body.ownership !== "personal"
          || body.allAgents !== false || !Array.isArray(body.agentIds) || body.agentIds.length !== 1 || body.agentIds[0] !== provisional.id)
          throw new Error("Public account creation did not preserve exact personal first-agent access");
        connection = { connectionId: result.connectionId, grantId: result.grantId };
        return;
      }
      const request = nativeSetupRequest({ companyId: company.id, adapterType: probe ? decodeURIComponent(probe[1]!) : String(body.adapterType ?? ""), body, sequence }, input.credential);
      if (probe) probes.push({ ...request, httpStatus: response.status(), resultAdapterType: String(result.adapterType ?? ""), status: String(result.status ?? ""),
        checks: Array.isArray(result.checks) ? result.checks.map(row => ({ code: String(row.code ?? ""), level: String(row.level ?? "") })) : [], cause: nativeProbeCause(result.checks) });
      else hires.push({ ...request, httpStatus: response.status(), resultAgentId: String((result.agent as { id?: string } | undefined)?.id ?? "") });
    })(); reads.add(pending); void pending.catch(error => errors.push(error)).finally(() => reads.delete(pending));
  };
  page.on("response", onResponse);
  const settleReads = async () => { await Promise.all([...reads].map(read => read.catch(() => {}))); if (errors.length) throw new Error("Public company setup response identity check failed"); };
  try {
    step("new-company-account"); await page.getByRole("button", { name: /^Use .*Bedrock.* another model gateway$/ }).click();
    const providerDialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Connect a model provider", exact: true }) });
    await providerDialog.getByRole("button", { name: "OpenRouter", exact: true }).click();
    await providerDialog.getByRole("button", { name: "Change", exact: true }).click();
    await expect(providerDialog.getByRole("radio", { name: "Just me", exact: true })).toBeChecked();
    await expect(providerDialog.getByRole("radio", { name: "Just agents I pick", exact: true })).toBeChecked();
    await providerDialog.getByRole("textbox", { name: "Model IDs", exact: true }).fill(NEW_COMPANY_MODEL);
    await providerDialog.getByLabel("API key", { exact: true }).fill(input.credential);
    await providerDialog.getByRole("button", { name: "Save connection", exact: true }).click();
    await expect(providerDialog).not.toBeVisible({ timeout: remaining() }); await settleReads();
    if (!connection) throw new Error("Public new-company account creation receipt missing");
    step("new-company-model"); await page.getByRole("combobox", { name: "Model", exact: true }).selectOption(NEW_COMPANY_MODEL);
    step("new-company-connect"); await page.getByRole("button", { name: "Connect", exact: true }).click();
    const started = page.getByRole("button", { name: "Get started", exact: true });
    await pollUntil({ label: "first-agent model test result", deadlineAt: Date.now() + remaining(),
      load: async () => errors.length > 0 || probes.some(probe => nativeProbeFailureReason(probe)) || await started.isVisible(), accept: settled => settled });
    await settleReads();
    const failed = probes.map(probe => nativeProbeFailureReason(probe)).find(reason => reason !== undefined);
    if (failed) step(`new-company-test-${failed}`);
    if (probes.length !== 1 || probes[0]?.status !== "pass") throw new Error("The selected native account/model test did not pass");
  } finally { page.off("response", onResponse); }
  step("new-company-readback"); const agents = await get<NativeFirstAgent[]>(`/api/companies/${company.id}/agents`);
  if (agents.length !== 1 || agents[0]?.id !== provisional.id) throw new Error("Public setup duplicated or replaced the first agent");
  const agent = await pollUntil({ label: "wizard first agent independently ready", deadlineAt: input.deadlineAt,
    load: () => get<NativeFirstAgent>(`/api/agents/${provisional.id}`), accept: row => row.lifecycleState === "ready" && ["idle", "active"].includes(row.status) });
  const responsibleCompany = await get<NativeCompany>(`/api/companies/${company.id}`);
  const accounts = await get<AiConnectionList>(`/api/companies/${company.id}/ai-connections?agentId=${agent.id}`);
  const grants = await get<ConnectionGrantsResponse>(`/api/tool-connections/${connection!.connectionId}/grants`);
  const installs = await get<{ installs: ToolConnectionInstall[] }>(`/api/tool-connections/${connection!.connectionId}/installs`);
  try { requireNativeFirstAgentProof({ company: responsibleCompany, agent, humanId: session.user.id, environment, savedSetupAgentId: provisional.id, probes, hires, connection: connection!, accounts, grants, installs: installs.installs }); }
  catch (error) { if (error instanceof NativeProofFailure) step(`new-company-proof-${error.reason}`); throw error; }
  step("new-company-credential-scan");
  if (JSON.stringify(agent).includes(input.credential)) throw new Error("The public first-agent record exposes a credential; values withheld");
  const draftContainsCredential = await page.evaluate(secret => Object.values(localStorage).some(value => String(value).includes(secret)), input.credential);
  if (draftContainsCredential) throw new Error("The public setup draft exposes a credential; values withheld");
  step("new-company-chat"); const settings = await get<{ enableAgentChat: boolean }>("/api/instance/settings/experimental");
  if (!settings.enableAgentChat) throw new Error("The actual new-company chat entry is unavailable");
  await page.getByRole("button", { name: "Get started", exact: true }).click();
  await expect(page).toHaveURL(new URL(`/${company.issuePrefix}/chats/${agent.id}`, origin).href);
  await expect(page.getByTestId("task-chat-composer-input").or(page.getByTestId("task-chat-composer-takeover")).first()).toBeVisible();
  const heartbeatRunIds = (await get<Array<{ id: string }>>(`/api/companies/${company.id}/heartbeat-runs?limit=100`)).map(row => row.id);
  const after = await get<NativeCompany[]>("/api/companies"), account = accounts.connections.find(row => row.id === connection!.connectionId && row.grantId === connection!.grantId)!;
  return { companyId: company.id, companyPrefix: company.issuePrefix, firstAgentId: agent.id, companyName: company.name, agentName: agent.name,
    requestedHarness: "codex_local", actualHarness: "codex_local", model: NEW_COMPANY_MODEL, environmentId: environment.id, environmentDriver: "local", actualProbeEnvironmentId: probes[0]!.environmentId,
    beforeCompanyIds: before.map(row => row.id), afterCompanyIds: after.map(row => row.id), beforeReadyAgents: 0, afterAgentIds: agents.map(row => row.id),
    setupDraftHeldBeforeConnection: true, savedSetupAgentId: provisional.id, hello: probes[0]!, helloCount: probes.length, hiredThroughWizard: true, hireCount: hires.length,
    firstAgentReady: true, chatComposerVisible: true, heartbeatRunIds, readyConversationPath: new URL(page.url()).pathname,
    account: { id: account.id, grantId: account.grantId, provider: "openrouter", method: "api_key", status: "connected", ownership: "personal", ownerUserId: account.ownerUserId!, currentUserId: session.user.id, responsibleUserId: responsibleCompany.defaultResponsibleUserId!, bindingMode: "delegated" },
    exactPublicGrantAndAgentInstall: true, draftContainsCredential: false, publicAgentContainsCredential: false, verificationKind: "public-native-hello-probe", firstWorkExecuted: false, probeUsage: "unavailable-outside-heartbeat-accounting" };
}
