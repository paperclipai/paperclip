import { test, expect, type Page } from "@playwright/test";
import {
  assertOnlyChatExists,
  choiceReplies,
  expectWelcomeCardAboveComposer,
  installLaunchIntercepts,
  runOnboardingWizard,
  typedFixtureReply,
  welcomeFixtureText,
} from "./conference-room-onboarding.shared";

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
    const cdp = await page.context().newCDPSession(page);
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
      await cdp.send("Animation.enable");
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.25 });
    });
    await expect(page).toHaveURL(/\/chats\/[^/]+$/);
    const history = page.locator('[data-testid="task-chat-history-content"]:not([inert])');
    const choices = page.getByTestId("task-chat-composer-takeover");
    await expect(history).toBeVisible({ timeout: 30_000 });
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
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
    await cdp.detach();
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
    const reloadChat = async () => {
      await page.reload();
      await expect(history).toBeVisible({ timeout: 30_000 });
    };
    await reloadChat();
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
    const expectedOrder = [welcomeFixtureText, /Interview me about my goals/, choiceReplies.interview];
    await expect(transcript).toHaveText(expectedOrder);
    await reloadChat();
    await expect(transcript).toHaveText(expectedOrder);
    await page.screenshot({ path: test.info().outputPath("first-chat-03-answer.png"), fullPage: true });
    const cards = await (await page.request.get(`/api/issues/${chatId}/interactions`)).json();
    expect(cards.filter((card: { kind: string }) => card.kind === "ask_user_questions")).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "answered", result: { answers: [{ optionIds: ["interview"] }] } });
    const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
    await editor.fill("build a website");
    await page.getByTestId("task-chat-composer-send").click();
    await expect(page.getByText(typedFixtureReply, { exact: true })).toBeVisible({ timeout: 30_000 });
    await reloadChat();
    await expect(transcript).toHaveText([...expectedOrder, "build a website", typedFixtureReply]);
    await expect(page.getByText("Couldn’t finish this attempt.", { exact: false })).toHaveCount(0);
    await assertOnlyChatExists(page, name);

    const ordinary = await page.request.post(`/api/issues/${chatId}/interactions`, { data: {
      kind: "ask_user_questions", title: "Pick a color", continuationPolicy: "none",
      payload: { version: 1, questions: [{ id: "color", prompt: "Which color?", selectionMode: "single",
        options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] }] },
    } });
    expect(ordinary.ok(), await ordinary.text()).toBe(true);
    await reloadChat();
    await expect(choices.getByRole("radio", { name: "Blue" })).toBeVisible();
    expect(await questionCardLayout(page)).toEqual({
      ...welcomeLayout,
      optionSpacing: expect.closeTo(welcomeLayout.optionSpacing, 2),
    });
  });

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
});
