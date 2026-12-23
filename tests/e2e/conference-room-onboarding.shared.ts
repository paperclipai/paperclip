import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { mockOnboardingLocalAiConnection } from "./helpers/onboarding-ai-connection";

export async function installLaunchIntercepts(page: Page, baseURL?: string, scriptedReplies = false) {
  await mockOnboardingLocalAiConnection(page);
  await installAgentFixture(page, baseURL, scriptedReplies);
}

export async function installAgentFixture(page: Page, baseURL?: string, scriptedReplies = false) {
  const modelCwd = scriptedReplies ? await mkdtemp(join(tmpdir(), "paperclip-welcome-model-")) : undefined;
  await page.route("**/test-environment", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ status: "pass", checks: [] }),
    }),
  );

  await page.route("**/agent-hires", async (route) => {
    const req = route.request();
    const body = JSON.parse(req.postData() || "{}");
    const auth = req.headers().authorization;
    const real = await fetch(new URL(req.url(), baseURL).toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
      },
      body: JSON.stringify({
        setupAgentId: body.setupAgentId,
        onboardingFirstAgent: body.onboardingFirstAgent,
        appearance: body.appearance,
        name: body.name,
        role: body.role,
        adapterType: scriptedReplies ? "process" : "http",
        adapterConfig: scriptedReplies ? {
          command: process.execPath,
          cwd: modelCwd,
          args: ["-e", scriptedReplyFixture()],
        } : { url: "http://127.0.0.1:1/dead" },
        runtimeConfig: { heartbeat: { enabled: false } },
      }),
    });
    await route.fulfill({
      status: real.status,
      contentType: "application/json",
      body: await real.text(),
    });
  });
}

const welcomeText = (name: string) => `Welcome to Paperclip! I’m ${name}, your first agent teammate.`;
export const fixtureAgentName = "Robin";
export const welcomeFixtureText = welcomeText(fixtureAgentName);
export const choiceReplies = {
  do_task: "What would success look like for this task?",
  interview: "Let’s start with one question: what would you most like to accomplish?",
  show_capabilities: "You can give an agent a task and review what it produces. For example, share customer notes and ask for a one-page brief. In Tasks you can see who owns the work, follow progress, and give feedback on the draft.",
};
export const typedFixtureReply = "Thanks for sharing that. In this scripted walkthrough, what would success look like for you?";

function scriptedReplyFixture() {
  return `
const api = process.env.PAPERCLIP_API_URL + "/api";
const runId = process.env.PAPERCLIP_RUN_ID;
const headers = {
  authorization: "Bearer " + process.env.PAPERCLIP_API_KEY,
  "x-paperclip-run-id": runId,
  "content-type": "application/json",
};
const runResponse = await fetch(api + "/heartbeat-runs/" + runId, { headers });
if (!runResponse.ok) throw new Error(await runResponse.text());
const { contextSnapshot: context } = await runResponse.json();
let reply;
if (context.interactionId) {
  const requests = await fetch(api + "/issues/" + context.issueId + "/interactions", { headers });
  if (!requests.ok) throw new Error(await requests.text());
  const interaction = (await requests.json()).find(item => item.id === context.interactionId);
  reply = ${JSON.stringify(choiceReplies)}[interaction?.result?.answers?.[0]?.optionIds?.[0]];
  if (!reply) throw new Error("The selected intent was not delivered to the chat run");
  const capabilitiesSelected = interaction.result.answers[0].optionIds.includes("show_capabilities");
  const capabilitiesPrompt = context.paperclipTaskMarkdownAssignment?.includes("The user selected “Tell me what Paperclip can do.”");
  if (Boolean(capabilitiesPrompt) !== capabilitiesSelected) throw new Error("The model instructions did not match the selected starting point");
  if (interaction.result.answers[0].optionIds.includes("do_task")) {
    const description = interaction.result.answers.find(answer => answer.questionId === "task_description")?.otherText;
    if (!description) throw new Error("The task description was missing from the delivered answer");
    reply = description + " — " + reply;
  }
} else if (context.wakeCommentId || context.commentId) {
  reply = ${JSON.stringify(typedFixtureReply)};
} else {
  throw new Error("Unexpected fixture invocation");
}
const response = await fetch(api + "/issues/" + context.issueId + "/comments", {
  method: "POST", headers, body: JSON.stringify({ body: reply }),
});
if (!response.ok) throw new Error(await response.text());
`;
}

/** Drive the wizard from the /onboarding route through to "Get started". */
export async function runOnboardingWizard(
  page: Page,
  companyName: string,
  signIn?: { source: RegExp; complete: () => Promise<void> },
  beforeFinish?: () => Promise<void>,
) {
  await page.goto("/onboarding");

  // Launcher card path (existing companies) — enter the wizard if the
  // route shows a launcher instead of opening the wizard directly.
  const startBtn = page.getByRole("button", { name: /Start Onboarding/i });
  if (await startBtn.count()) await startBtn.first().click();

  // Step 0: front door (skipped when the wizard opens on the create path).
  const frontDoor = page.getByText("Build a new organization");
  if (await frontDoor.count()) await frontDoor.first().click();

  // Step 1: company name.
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(companyName);
  await page.getByRole("button", { name: /^Continue/ }).click();

  // Step 1's "Next" creates the company; the mission step no longer runs.

  // Step 3: name the agent. The role picker is gone — the arc asks for a
  // name and hires under the neutral `general` role.
  await page.waitForSelector("#onboarding-agent-name", { timeout: 30_000 });
  await page.locator("#onboarding-agent-name").fill(fixtureAgentName);
  await page.getByRole("button", { name: /^Next$/ }).click();

  // Step 4: pick a model source, then advance. Nothing is selected on arrival
  // — the row is a question, not a confirmation — so the CTA is disabled until
  // a tile is pressed. By role rather than by label: which adapters the tiles
  // offer depends on the registry this environment reports.
  const source = signIn ? page.getByRole("radio", { name: signIn.source }) : page.getByRole("radio").first();
  await source.waitFor({ timeout: 30_000 });
  await source.click();

  // A verified account, or pasting its authorization code, continues
  // automatically through the environment check and hire.
  if (signIn) await signIn.complete();

  // Step 5: review → Get started opens the standing chat.
  const getStarted = page.getByRole("button", { name: /Get started/ });
  await getStarted.waitFor({ timeout: 20_000 });
  await beforeFinish?.();
  await getStarted.click();
}

export async function assertOnlyChatExists(page: Page, companyName: string) {
  const companiesRes = await page.request.get("/api/companies");
  expect(companiesRes.ok()).toBe(true);
  const companies = await companiesRes.json();
  const company = companies.find(
    (candidate: { name: string }) => candidate.name === companyName,
  );
  expect(company).toBeTruthy();

  const issuesRes = await page.request.get(`/api/companies/${company.id}/issues`);
  expect(issuesRes.ok()).toBe(true);
  const issues = await issuesRes.json();
  expect(issues).toEqual([]);
  const projectsRes = await page.request.get(`/api/companies/${company.id}/projects`);
  expect(projectsRes.ok()).toBe(true);
  expect(await projectsRes.json()).toEqual([]);
  const chatsRes = await page.request.get(`/api/companies/${company.id}/chats`);
  expect(chatsRes.ok()).toBe(true);
  const chats = await chatsRes.json();
  expect(chats).toHaveLength(1);
  expect(chats[0]).toMatchObject({ originKind: "onboarding_chat", projectId: null });
  const agentsRes = await page.request.get(`/api/companies/${company.id}/agents`);
  expect(agentsRes.ok()).toBe(true);
  expect(await agentsRes.json()).toEqual([
    expect.objectContaining({ id: chats[0].conversationAgentId, name: fixtureAgentName }),
  ]);
  const contacts = page.getByRole("navigation", { name: "Agent conversations" });
  const chatLinks = contacts.getByRole("link", { name: /^Open chat with / });
  await expect(chatLinks).toHaveCount(1);
  await expect(contacts.getByText(fixtureAgentName, { exact: true })).toBeVisible();
  await expect(chatLinks).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
}

export async function expectWelcomeCardAboveComposer(page: Page) {
  await expect(page.getByText("Respond to the pending question to continue.", { exact: true })).toHaveCount(0);
  const greeting = page.getByTestId("task-chat-agent-bubble").first();
  const card = page.getByTestId("task-chat-composer-takeover");
  const composer = page.locator(".paperclip-task-chat-composer");
  await expect(page.getByTestId("task-chat-composer-dock").getByTestId("task-chat-composer-takeover")).toHaveCount(1);
  const options = card.getByTestId("task-chat-composer-takeover-body").getByRole("radio").and(card.locator(".tc-question-option"));
  await expect(options).toHaveCount(4);
  await expect.poll(async () => {
    const [message, choices, input] = await Promise.all([greeting.boundingBox(), card.boundingBox(), composer.boundingBox()]);
    if (!message || !choices || !input) return false;
    const gap = input.y - (choices.y + choices.height);
    return message.y + message.height <= choices.y && gap >= 0 && gap <= 40;
  }, { message: "The welcome precedes the card, and the card sits directly above the composer" }).toBe(true);
}
