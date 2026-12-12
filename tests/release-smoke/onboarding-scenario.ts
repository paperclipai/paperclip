import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

const AGENT_ROLE = "general";
const ONBOARDING_CHAT_ORIGIN_KIND = "onboarding_chat";

async function getJson<T>(page: Page, url: string): Promise<T> {
  const response = await page.request.get(url);
  expect(response.ok()).toBe(true);
  return (await response.json()) as T;
}
const ONBOARDING_DRAFT_STORAGE_KEY = "paperclip-onboarding-state";

export async function openOnboarding(page: Page, existingCompanyRoute: string | null = null) {
  // Clear any interrupted onboarding draft before the first document loads.
  // sessionStorage keeps the reset one-shot across navigation in this page.
  await page.addInitScript(({ draftKey, resetKey }) => {
    if (window.sessionStorage.getItem(resetKey)) return;
    window.localStorage.removeItem(draftKey);
    window.sessionStorage.setItem(resetKey, "done");
  }, {
    draftKey: ONBOARDING_DRAFT_STORAGE_KEY,
    resetKey: `paperclip-release-smoke-onboarding-reset:${randomUUID()}`,
  });

  if (existingCompanyRoute) {
    // The dashboard auto-opens onboarding for an agentless company. Use the
    // company's organization list instead, where the explicit New Organization
    // action opens a fresh wizard without racing the auto-open overlay.
    await page.goto(existingCompanyRoute);
    await page.getByRole("button", {
      name: "New Organization",
      exact: true,
    }).click();
  } else {
    await page.goto("/onboarding");
  }

  const companyNameField = page.locator("#onboarding-company-name");
  const agentNameField = page.locator("#onboarding-agent-name");
  await expect(companyNameField).toBeVisible({ timeout: 20_000 });
  return { companyNameField, agentNameField };
}

export async function completeOnboarding(page: Page, {
  companyName,
  agentName,
  anthropicApiKey,
}: {
  companyName: string;
  agentName: string;
  anthropicApiKey: string;
}) {
  const baseUrl = new URL(page.url()).origin;
  const companiesBefore = await getJson<Array<{
    id: string;
    issuePrefix: string;
    status?: string;
  }>>(
    page,
    `${baseUrl}/api/companies`,
  );
  const existingCompanyIds = new Set(companiesBefore.map((entry) => entry.id));
  const previousSelectedCompanyId = await page.evaluate(
    () => window.localStorage.getItem("paperclip.selectedCompanyId"),
  );
  const entryCompany = companiesBefore.find(
    (entry) => entry.id === previousSelectedCompanyId && entry.status !== "archived",
  ) ?? companiesBefore.find((entry) => entry.status !== "archived");
  const existingCompanyRoute = entryCompany
    ? `/${entryCompany.issuePrefix}/companies`
    : null;
  const { companyNameField, agentNameField } = await openOnboarding(
    page,
    existingCompanyRoute,
  );
  await companyNameField.fill(companyName);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(agentNameField).toBeVisible({ timeout: 20_000 });
  await agentNameField.fill(agentName);

  const nextButton = page.getByRole("button", { name: "Next", exact: true });
  await expect(nextButton).toBeEnabled({ timeout: 10_000 });
  // The next step also renders a disabled "Next" button. Send one keyboard
  // activation so a click retry cannot retarget that replacement button.
  await nextButton.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Connect a model" })
  ).toBeVisible({ timeout: 20_000 });

  const companies = await getJson<Array<{ id: string; name: string }>>(
    page,
    `${baseUrl}/api/companies`,
  );
  const selectedCompanyId = await page.evaluate(
    () => window.localStorage.getItem("paperclip.selectedCompanyId"),
  );
  const company = companies.find(
    (entry) => entry.name === companyName && !existingCompanyIds.has(entry.id),
  );
  expect(company).toBeTruthy();
  expect(selectedCompanyId).toBe(company!.id);
  const agentsUrl = `${baseUrl}/api/companies/${company!.id}/agents`;
  await expect.poll(
    () => getJson<Array<{ id: string }>>(page, agentsUrl),
    { message: "Connect a model must retain one paused setup record" },
  ).toEqual([
    expect.objectContaining({
      name: agentName,
      status: "paused",
      pauseReason: "setup",
      metadata: expect.objectContaining({ setupAdapterPending: true }),
      runtimeConfig: expect.objectContaining({
        heartbeat: expect.objectContaining({ enabled: false }),
      }),
    }),
  ]);
  const [setupAgent] = await getJson<Array<{ id: string }>>(page, agentsUrl);
  for (const resource of ["issues", "heartbeat-runs"]) {
    expect(
      await getJson<Array<{ id: string }>>(
        page,
        `${baseUrl}/api/companies/${company!.id}/${resource}`,
      ),
    ).toEqual([]);
  }

  await page
    .getByRole("button", { name: "Use API key instead", exact: true })
    .click();
  const claudeSourceTile = page
    .getByRole("radiogroup", { name: "Model source" })
    .getByRole("radio", { name: /Claude/ });
  await expect(claudeSourceTile).toBeVisible({ timeout: 10_000 });
  await claudeSourceTile.click();
  const apiKeyField = page.getByLabel("API key");
  await expect(apiKeyField).toBeVisible({ timeout: 10_000 });
  await apiKeyField.fill(anthropicApiKey);

  const connectButton = page.getByRole("button", {
    name: "Connect",
    exact: true,
  });
  await expect(connectButton).toBeVisible({ timeout: 10_000 });
  await expect(connectButton).toBeEnabled({ timeout: 30_000 });
  await connectButton.click();
  const getStartedButton = page.getByRole("button", {
    name: "Get started",
    exact: true,
  });
  await expect(getStartedButton).toBeVisible({ timeout: 60_000 });
  await expect(getStartedButton).toBeEnabled({ timeout: 10_000 });
  await getStartedButton.click();
  await expect(page).toHaveURL(/\/chats\/[^/]+$/, { timeout: 30_000 });

  const agents = await getJson<
    Array<{ id: string; name: string; role: string; adapterType: string; pauseReason: string | null }>
  >(page, `${baseUrl}/api/companies/${company!.id}/agents`);
  expect(agents).toHaveLength(1);
  const leadAgent = agents.find((entry) => entry.name === agentName);
  expect(leadAgent).toBeTruthy();
  expect(leadAgent!.id).toBe(setupAgent!.id);
  expect(leadAgent!.pauseReason).not.toBe("setup");
  expect(leadAgent!.role).toBe(AGENT_ROLE);
  expect(leadAgent!.adapterType).not.toBe("process");
  const goals = await getJson<Array<{ id: string }>>(
    page,
    `${baseUrl}/api/companies/${company!.id}/goals`
  );
  expect(goals).toEqual([]);
  expect(new URL(page.url()).pathname.endsWith(`/chats/${leadAgent!.id}`)).toBe(
    true
  );
  for (const resource of ["issues", "projects"]) {
    expect(
      await getJson<Array<{ id: string }>>(
        page,
        `${baseUrl}/api/companies/${company!.id}/${resource}`,
      ),
    ).toEqual([]);
  }
  const chats = await getJson<
    Array<{
      originKind: string;
      projectId: string | null;
      conversationAgentId: string | null;
    }>
  >(page, `${baseUrl}/api/companies/${company!.id}/chats`);
  expect(chats).toEqual([
    expect.objectContaining({
      originKind: ONBOARDING_CHAT_ORIGIN_KIND,
      projectId: null,
      conversationAgentId: leadAgent!.id,
    }),
  ]);
  await expect(page.getByTestId("task-chat-composer-add")).toBeVisible({
    timeout: 20_000,
  });

  await expect(
    page.getByText(
      `Welcome to Paperclip! I’m ${agentName}, your first agent teammate.`,
      { exact: true },
    ),
  ).toBeVisible({ timeout: 20_000 });
  const choices = page.getByTestId("task-chat-composer-takeover");
  await expect(choices).toBeVisible({ timeout: 20_000 });
  await expect(choices.getByRole("radio")).toHaveCount(4);
  for (const label of [
    "Interview me about my goals",
    "Tell me what Paperclip can do",
    "Help me accomplish a task",
    "Other",
  ]) {
    await expect(choices.getByRole("radio", { name: label, exact: true })).toBeVisible();
  }
  const runsUrl = `${baseUrl}/api/companies/${company!.id}/heartbeat-runs?agentId=${leadAgent!.id}`;
  expect(await getJson<Array<{ id: string }>>(page, runsUrl)).toEqual([]);
}
