import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { mockOnboardingLocalAiConnection } from "./helpers/onboarding-ai-connection";
import {
  expectLandsOnChatWithoutDashboardBounce,
  instrumentNavLog,
} from "./helpers/onboarding-landing";

/** Post-wizard onboarding opens the standing chat without execution work.
 * PAP-404: company page memory must not bounce the new chat to the dashboard. */

async function installLaunchIntercepts(page: Page, baseURL?: string, scriptedReplies = false) {
  await mockOnboardingLocalAiConnection(page);
  await installAgentFixture(page, baseURL, scriptedReplies);
}

async function installAgentFixture(page: Page, baseURL?: string, scriptedReplies = false) {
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
const fixtureAgentName = "Robin";
const welcomeFixtureText = welcomeText(fixtureAgentName);
const choiceReplies = {
  do_task: "What would success look like for this task?",
  interview: "Let’s start with one question: what would you most like to accomplish?",
  show_capabilities: "You can give an agent a task and review what it produces. For example, share customer notes and ask for a one-page brief. In Tasks you can see who owns the work, follow progress, and give feedback on the draft.",
};
const typedFixtureReply = "Thanks for sharing that. In this scripted walkthrough, what would success look like for you?";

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
async function runOnboardingWizard(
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

async function assertOnlyChatExists(page: Page, companyName: string) {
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

async function expectWelcomeCardAboveComposer(page: Page) {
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

async function questionCardLayout(page: Page) {
  return page.getByTestId("task-chat-composer-takeover").evaluate(panel => {
    const style = getComputedStyle(panel);
    const header = panel.querySelector('[data-testid="task-chat-composer-takeover-header"]')!;
    const options = panel.querySelectorAll('[role="radio"], input[type="radio"]');
    const rect = panel.getBoundingClientRect();
    const composer = panel.parentElement!.querySelector(".paperclip-task-chat-composer")!.getBoundingClientRect();
    return {
      border: style.border, radius: style.borderRadius, padding: style.padding, shadow: style.boxShadow,
      headerMargin: getComputedStyle(header).marginBottom,
      optionSpacing: options[1].getBoundingClientRect().top - options[0].getBoundingClientRect().top,
      width: rect.width, left: rect.left, gapAboveComposer: composer.top - rect.bottom,
    };
  });
}

test.describe("Chat launch after onboarding wizard", () => {
  test("a Cloud-provisioned company opens its first chat through the starter model", async ({ page, baseURL }) => {
    const name = `Cloud welcome ${Date.now()}`;
    const created = await page.request.post("/api/companies", { data: { name } });
    expect(created.ok()).toBe(true);
    const company = await created.json();
    await installAgentFixture(page, baseURL, true);
    await page.route("**/api/health", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), deploymentMode: "authenticated",
        cloud: { managed: true, managedBy: "paperclip-cloud", cloudBaseUrl: "https://cloud.example.test", stackSlug: "welcome" } } });
    });
    await page.route("**/api/instance/settings/experimental", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), enableManagedSandboxOnly: true, enableCloudTrialInference: true } });
    });
    await page.route("**/cloud-inference/status", route => route.fulfill({ json: { status: "not_issued" } }));
    await page.goto(`/${company.issuePrefix}/onboarding`);
    await page.locator("#onboarding-agent-name").fill(fixtureAgentName);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    const hire = page.waitForRequest(req => req.url().endsWith("/agent-hires") && req.method() === "POST");
    await page.getByRole("button", { name: "Start free" }).click();
    expect((await hire).postDataJSON()).toMatchObject({
      adapterType: "paperclip_runner", runtimeConfig: { cloudTrialInference: true },
    });
    await page.getByRole("button", { name: "Get started" }).click();
    await expect(page.getByText(welcomeFixtureText, { exact: true })).toBeVisible();
    await expectWelcomeCardAboveComposer(page);
    const card = page.getByTestId("task-chat-composer-takeover");
    const capabilities = card.getByRole("radio", { name: "Tell me what Paperclip can do" });
    await card.getByRole("radio", { name: "Interview me about my goals" }).focus();
    await page.keyboard.press("Tab");
    await expect(capabilities).toBeFocused();
    await expect(capabilities).toHaveCSS("outline-style", "solid");
    await expect(capabilities).toHaveCSS("outline-width", "2px");
    await expect(capabilities).toHaveCSS("outline-offset", "-2px");
    await expect(capabilities).not.toBeChecked();
    await page.keyboard.press("Space");
    await expect(capabilities).toBeChecked();
    const runs = () => page.request.get(`/api/companies/${company.id}/heartbeat-runs`).then(r => r.json());
    expect(await runs()).toHaveLength(0);
    await card.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText(choiceReplies.show_capabilities, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await runs()).toHaveLength(1);
    await assertOnlyChatExists(page, name);
  });

  test("pasting a Claude code connects automatically and continues onboarding", async ({ page, baseURL }) => {
    await installLaunchIntercepts(page, baseURL);
    let verified = false;
    let submissions = 0;
    let attempts = 0;
    const sessionId = "00000000-0000-4000-8000-000000000001";
    await page.route("**/ai-connections/local/attempts", route => {
      attempts++;
      return route.fulfill({ status: 201, json: { sessionId, expiresAt: "2099-01-01T00:00:00Z" } });
    });
    await page.context().route("https://claude.ai/oauth/authorize?fixture=auto-paste", route =>
      route.fulfill({ contentType: "text/html", body: "<title>Test provider</title>" }));
    await page.route("**/ai-connections/local/check", route => route.fulfill({ json: verified
      ? { status: "ready" }
      : { status: "sign_in_required", authorizationUrl: "https://claude.ai/oauth/authorize?fixture=auto-paste" },
    }));
    await page.route("**/ai-connections/local/attempts/*/code", async route => {
      expect(route.request().postDataJSON()).toEqual({ browserCode: "fixture-authorization-code" });
      submissions++;
      await route.fulfill({ json: { ok: true } });
    });
    const companyName = `E2E-ClaudePaste-${Date.now()}`;
    await runOnboardingWizard(page, companyName, { source: /Claude/, complete: async () => {
      const code = page.getByRole("textbox", { name: "Authorization code", exact: true });
      await expect(code).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
      const newTab = page.context().waitForEvent("page");
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
      const provider = await newTab;
      await provider.bringToFront();
      await page.bringToFront();
      await expect(code).toBeEditable();
      await page.reload();
      await expect(code).toBeVisible({ timeout: 10_000 });
      await expect(code).toBeEditable();
      await expect(page.getByRole("button", { name: "Waiting for code…" })).toBeDisabled();
      expect(attempts).toBe(1);
      await provider.close();
      await code.evaluate(input => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "fixture-authorization-code");
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      });
      const finishing = page.getByRole("status").filter({ hasText: "Finishing sign-in" });
      await expect(finishing.locator("svg.animate-spin")).toBeVisible();
      await expect(page.getByRole("button", { name: "Connecting…", exact: true })).toBeDisabled();
      verified = true;
    } });
    expect(submissions).toBe(1);
    await assertOnlyChatExists(page, companyName);
  });

  test("opens chat without creating a task or project", async ({ page, baseURL }) => {
    await instrumentNavLog(page);
    await installLaunchIntercepts(page, baseURL);

    const companyName = `E2E-TypingIntro-${Date.now()}`;
    await runOnboardingWizard(page, companyName);

    await expectLandsOnChatWithoutDashboardBounce(page);
    await assertOnlyChatExists(page, companyName);
    await page.screenshot({ path: test.info().outputPath("onboarding-chat.png"), fullPage: true });
  });

  test.describe("browser analytics", () => {
    test.use({ serviceWorkers: "block" });

    for (const input of ["composer", "welcome answer"] as const) {
      test(`measures the first displayed reply to the onboarding ${input}`, async ({ page, baseURL }) => {
        test.setTimeout(180_000);
        await installLaunchIntercepts(page, baseURL, true);
        const captures: { actor: string; properties: Record<string, string> }[] = [];
        await page.exposeFunction("recordChatDisplay", (actor: string, properties: Record<string, string>) => {
          captures.push({ actor, properties });
        });
        await page.addInitScript(() => {
          window.addEventListener("load", () => {
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent("paperclip:product-analytics-client", {
                detail: {
                  userId: "local-board",
                  client: {
                    capture(event: string, properties: Record<string, string>) {
                      if (event === "agent_chat_reply_displayed") {
                        (window as unknown as {
                          recordChatDisplay: (actor: string, properties: Record<string, string>) => void;
                        }).recordChatDisplay("local-board", properties);
                      }
                    },
                  },
                },
              }));
            }, 0);
          });
        });
        await runOnboardingWizard(page, `E2E-ChatDisplay-${Date.now()}`);
        await expect(page).toHaveURL(/\/chats\/[^/]+$/);
        const choices = page.getByTestId("task-chat-composer-takeover");
        const sent = page.waitForRequest(req => req.url().endsWith("/api/onboarding/telemetry")
          && req.postDataJSON()?.event === "agent_chat_message_sent");
        if (input === "composer") {
          await choices.getByRole("button", { name: /^Dismiss / }).click();
          const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
          await editor.fill("build a website");
          await page.getByTestId("task-chat-composer-send").click();
        } else {
          await choices.getByRole("radio", { name: "Interview me about my goals" }).click();
          expect(captures).toHaveLength(0);
          await choices.getByRole("button", { name: /send|submit|continue/i }).click();
        }
        const reply = input === "composer" ? typedFixtureReply : choiceReplies.interview;
        const { chatId, messageId } = (await sent).postDataJSON();
        expect(chatId).toBeTruthy();
        expect(messageId).toBeTruthy();
        await expect(page.getByText(reply, { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect.poll(() => captures).toEqual([{ actor: "local-board",
          properties: { surface: "onboarding_chat", reply_kind: "response_to_user", chat_id: chatId, message_id: messageId } }]);
        await page.reload();
        await expect(page.getByText(reply, { exact: true })).toBeVisible();
        expect(captures).toHaveLength(1);
      });
    }
  });

  test("warms the welcome during review, then animates it before showing the real choice card", async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    await installLaunchIntercepts(page, baseURL, true);
    if (process.env.PAPERCLIP_FIRST_CHAT_MANUAL === "1") {
      await page.goto("/onboarding");
      await page.pause();
      return;
    }
    const greeted = page.waitForResponse(response => response.url().endsWith("/onboarding/greeting"));
    type MotionTrace = { events: string[]; frames: string[]; prefixes: string[]; firstChoiceText?: string };
    await page.addInitScript(() => {
      const trace: MotionTrace = { events: [], frames: [], prefixes: [] };
      Object.assign(window, { welcomeTrace: trace });
      for (const event of ["animationstart", "animationend"]) {
        document.addEventListener(event, ({ target }) => {
          if (!(target instanceof HTMLElement)) return;
          const id = target.hasAttribute("data-onboarding-choices-animation") ? "onboarding-choices-animation" : target.dataset.testid;
          if (id === "onboarding-welcome-animation" || id === "onboarding-choices-animation") {
            trace.events.push(`${id}:${event}`);
          }
        }, true);
      }
      function sample() {
        const history = document.querySelector<HTMLElement>('[data-testid="task-chat-history-content"]:not([inert])');
        if (history && document.visibilityState === "visible") {
          const choices = document.querySelector('[data-testid="task-chat-composer-takeover"]');
          const bubble = history.querySelector('[data-testid="task-chat-agent-bubble"]');
          if (choices) trace.firstChoiceText ??= bubble?.textContent ?? "";
          const welcome = bubble?.closest<HTMLElement>('[data-testid="onboarding-welcome-animation"]');
          if (!choices && welcome && bubble && Number(getComputedStyle(welcome).opacity) > 0.1) {
            const rect = bubble.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            const prefix = bubble.textContent ?? "";
            if (bubble.contains(hit) && prefix && prefix !== trace.prefixes.at(-1)) trace.prefixes.push(prefix);
          }
          for (const phase of ["welcome", "choices"]) {
            const node = phase === "choices"
              ? document.querySelector<HTMLElement>("[data-onboarding-choices-animation]")
              : history.querySelector<HTMLElement>('[data-testid="onboarding-welcome-animation"]');
            if (!node) continue;
            const style = getComputedStyle(node);
            const opacity = Number(style.opacity);
            if (phase === "welcome" && !choices && opacity === 0) trace.frames.push("chat-before-welcome");
            if (style.visibility !== "visible" || opacity <= 0.05 || opacity >= 0.95) continue;
            const rect = node.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(rect.height / 2, 32));
            if (node.contains(hit) && new DOMMatrix(style.transform).m42 > 0) {
              trace.frames.push(phase);
              if (phase === "welcome" && choices) trace.frames.push("premature-choices");
            }
          }
          if (bubble && !bubble.closest('[data-testid="onboarding-welcome-animation"]') &&
              !trace.events.includes("onboarding-welcome-animation:animationend")) trace.frames.push("early-bubble");
        }
        if (!trace.events.includes("onboarding-choices-animation:animationend")) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    const name = `E2E-Welcome-${Date.now()}`;
    let chatId = "";
    let companyId = "";
    await runOnboardingWizard(page, name, undefined, async () => {
      const response = await greeted;
      expect(response.ok()).toBe(true);
      expect(await response.json()).toMatchObject({ started: true, runId: null });
      expect(new URL(page.url()).pathname).toContain("/onboarding");
      const companies = await (await page.request.get("/api/companies")).json();
      companyId = companies.find((company: { name: string }) => company.name === name).id;
      const chats = await (await page.request.get(`/api/companies/${companyId}/chats`)).json();
      chatId = chats[0].id;
      await expect.poll(async () => {
        const comments = await (await page.request.get(`/api/issues/${chatId}/comments`)).json();
        return comments.map((comment: { body: string }) => comment.body);
      }).toContain(welcomeFixtureText);
      await expect(page.getByText(welcomeFixtureText, { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("first-chat-01-review.png"), fullPage: true });
      // The trace counts rAF samples inside each entrance's mid-flight window
      // (~200 ms at real speed). A CPU-starved CI renderer can paint only one
      // frame there, so slow CSS animations for the reveal. Typing runs on a
      // timer and is unaffected; the ordering and motion assertions are unchanged.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Animation.enable");
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.25 });
    });
    await expect(page).toHaveURL(/\/chats\/[^/]+$/);
    const choices = page.getByTestId("task-chat-composer-takeover");
    await expect(choices).toBeVisible();
    const readMotion = () => page.evaluate(() => {
      const trace = (window as typeof window & { welcomeTrace?: MotionTrace }).welcomeTrace;
      if (!trace) throw new Error("The welcome trace was not initialized");
      return trace;
    });
    await expect.poll(async () => (await readMotion()).events).toEqual([
      "onboarding-welcome-animation:animationstart", "onboarding-welcome-animation:animationend",
      "onboarding-choices-animation:animationstart", "onboarding-choices-animation:animationend",
    ]);
    const { frames, prefixes, firstChoiceText } = await readMotion();
    expect(firstChoiceText).toBe(welcomeFixtureText);
    expect(prefixes.at(-1)).toBe(welcomeFixtureText);
    expect(prefixes.length).toBeGreaterThan(4);
    for (const [index, prefix] of prefixes.entries()) {
      expect(welcomeFixtureText.startsWith(prefix)).toBe(true);
      if (index > 0) expect(prefix.length).toBeGreaterThan(prefixes[index - 1].length);
    }
    expect([...new Set(frames)]).toEqual(["chat-before-welcome", "welcome", "choices"]);
    expect(frames.filter(phase => phase === "welcome").length).toBeGreaterThan(1);
    expect(frames.filter(phase => phase === "choices").length).toBeGreaterThan(1);
    await expect(page.getByText(welcomeFixtureText, { exact: true })).toHaveCount(1);
    const labels = ["Interview me about my goals Recommended", "Tell me what Paperclip can do", "Help me accomplish a task", "Other"];
    await expect(choices.getByText(/goals interview.*signup name and email/i)).toBeVisible();
    const options = choices.getByRole("radio");
    await expect(options).toHaveCount(labels.length);
    for (const [index, label] of labels.entries()) {
      await expect(options.nth(index)).toHaveAccessibleName(label);
      await expect(options.nth(index)).toBeVisible();
    }
    await expectWelcomeCardAboveComposer(page);
    await page.screenshot({ path: test.info().outputPath("first-chat-02-welcome-and-choices.png"), fullPage: true });
    await assertOnlyChatExists(page, name);
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.reload();
    await expect(choices).toBeVisible();
    await expect(page.getByTestId("onboarding-welcome-animation")).toHaveCount(0);
    await expect(page.locator("[data-onboarding-choices-animation]")).toHaveCount(0);
    expect((await readMotion()).events).toEqual([]);
    await expectWelcomeCardAboveComposer(page);
    const welcomeLayout = await questionCardLayout(page);
    await choices.getByRole("button", { name: /^Dismiss / }).click();
    await expect(choices).toHaveCount(0);
    await page.getByTestId("task-chat-unanswered-question").click();
    await expect(choices).toBeVisible();
    const runs = () => page.request.get(`/api/companies/${companyId}/heartbeat-runs`).then(response => response.json());
    expect(await runs()).toEqual([]);
    await choices.getByRole("radio", { name: "Interview me about my goals" }).click();
    expect(await runs()).toEqual([]);
    await choices.getByRole("button", { name: /send|submit|continue/i }).click();
    await expect(page.getByText(choiceReplies.interview, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await runs()).toHaveLength(1);
    const transcript = page.getByTestId("task-chat-agent-bubble").or(page.getByTestId("task-chat-human-bubble"));
    const expectedOrder = [welcomeFixtureText, "Interview me about my goals", choiceReplies.interview];
    await expect(transcript).toContainText(expectedOrder);
    await page.reload();
    await expect(transcript).toContainText(expectedOrder);
    await page.screenshot({ path: test.info().outputPath("first-chat-03-answer.png"), fullPage: true });
    const cards = await (await page.request.get(`/api/issues/${chatId}/interactions`)).json();
    expect(cards.filter((card: { kind: string }) => card.kind === "ask_user_questions")).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "answered", result: { answers: [{ optionIds: ["interview"] }] } });
    const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
    await editor.fill("build a website");
    await page.getByTestId("task-chat-composer-send").click();
    await expect(page.getByText(typedFixtureReply, { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await expect(transcript).toContainText([...expectedOrder, "build a website", typedFixtureReply]);
    await expect(page.getByText("Couldn’t finish this attempt.", { exact: false })).toHaveCount(0);
    await assertOnlyChatExists(page, name);

    const ordinary = await page.request.post(`/api/issues/${chatId}/interactions`, { data: {
      kind: "ask_user_questions", title: "Pick a color", continuationPolicy: "none",
      payload: { version: 1, questions: [{ id: "color", prompt: "Which color?", selectionMode: "single",
        options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] }] },
    } });
    expect(ordinary.ok(), await ordinary.text()).toBe(true);
    await page.reload();
    await expect(choices.getByRole("radio", { name: "Blue" })).toBeVisible();
    expect(await questionCardLayout(page)).toEqual({
      ...welcomeLayout,
      optionSpacing: expect.closeTo(welcomeLayout.optionSpacing, 2),
    });
  });

  for (const [option, reply] of [
    ["Help me accomplish a task", choiceReplies.do_task],
    ["Tell me what Paperclip can do", choiceReplies.show_capabilities],
  ]) {
    test(`scripted welcome answers “${option}”`, async ({ page, baseURL }) => {
      await installLaunchIntercepts(page, baseURL, true);
      const companyName = `E2E-Welcome-Choice-${Date.now()}`;
      await runOnboardingWizard(page, companyName);
      const choices = page.getByTestId("task-chat-composer-takeover");
      const field = choices.getByTestId("question-option-answer-composer").locator('[contenteditable="true"]');
      await expect(field).toHaveCount(0);
      await choices.getByRole("radio", { name: option }).click();
      const task = "Build a website for my neighborhood book exchange.";
      const wantsTask = option === "Help me accomplish a task";
      if (wantsTask) {
        await expect(field).toBeVisible();
        await choices.getByRole("button", { name: "Continue" }).click();
        await expect(choices).toBeVisible();
        await field.fill("discard this draft");
        await choices.getByRole("radio", { name: "Interview me about my goals" }).click();
        await expect(field).toHaveCount(0);
        await choices.getByRole("radio", { name: option }).click();
        await field.fill(task);
        await expectWelcomeCardAboveComposer(page);
        const companies = await (await page.request.get("/api/companies")).json();
        const company = companies.find((candidate: {name: string}) => candidate.name === companyName);
        expect(await (await page.request.get(`/api/companies/${company.id}/heartbeat-runs`)).json()).toEqual([]);
      } else {
        await expect(field).toHaveCount(0);
      }
      await choices.getByRole("button", { name: "Continue" }).click();
      const expected = wantsTask ? `${task} — ${reply}` : reply;
      await expect(page.getByText(expected, { exact: true })).toBeVisible({ timeout: 30_000 });
      if (wantsTask) {
        await page.reload();
        await expect(page.getByTestId("task-chat-human-bubble")).toContainText(task);
        await expect(page.getByText(expected, { exact: true })).toBeVisible();
      }
    });
  }

  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    const title = reducedMotion === "reduce"
      ? "finishes setup while the welcome request is pending and respects reduced motion"
      : "types a delayed greeting after chat is already open";
    test(title, async ({ page, baseURL }) => {
      test.setTimeout(180_000);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.emulateMedia({ reducedMotion });
      await installLaunchIntercepts(page, baseURL);
      await page.route("**/onboarding/greeting", async route => { await gate; await route.continue(); });
      const name = `E2E-Welcome-Delayed-${Date.now()}`;
      await runOnboardingWizard(page, name);
      await expect(page).toHaveURL(/\/chats\/[^/]+$/);
      await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
      await expect(page.getByText(welcomeFixtureText, { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
      release();
      if (reducedMotion === "no-preference") {
        const typing = page.getByTestId("onboarding-welcome-animation").getByTestId("task-chat-agent-bubble");
        await expect.poll(async () => {
          const text = (await typing.allTextContents())[0] ?? "";
          return text.length > 0 && text.length < welcomeFixtureText.length && welcomeFixtureText.startsWith(text);
        }).toBe(true);
        await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
      }
      await expect(page.getByText(welcomeFixtureText, { exact: true })).toBeVisible();
      await expect(page.getByTestId("task-chat-composer-takeover")).toBeVisible();
      await expect(page.getByTestId("onboarding-welcome-animation")).toHaveCount(0);
      await expect(page.locator("[data-onboarding-choices-animation]")).toHaveCount(0);
      await assertOnlyChatExists(page, name);
    });
  }

  // PAP-404 regression: the dashboard bounce only fires when the instance
  // already has a company for the route-sync effect to reset selection to.
  // Seed one first, then onboard a brand-new company and assert we still land
  // in chat without a dashboard bounce.
  test("lands on chat even when a company already exists", async ({
    page,
    baseURL,
  }) => {
    await instrumentNavLog(page);
    await installLaunchIntercepts(page, baseURL);

    // Seed a pre-existing company so the companies list is non-empty when the
    // wizard launches — the exact condition that reproduced the bounce.
    const seedRes = await page.request.post("/api/companies", {
      data: { name: `E2E-Seed-${Date.now()}` },
    });
    expect(seedRes.ok()).toBe(true);

    const companyName = `E2E-TypingIntro-Existing-${Date.now()}`;
    await runOnboardingWizard(page, companyName);

    await expectLandsOnChatWithoutDashboardBounce(page);
    await assertOnlyChatExists(page, companyName);
  });
});
