import { expect, test, type APIResponse, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true });

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

async function swipeUp(page: Page, x: number, y: number) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 8; step++) {
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - step * 18 }] });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await session.detach();
  }
}

for (const surface of ["Chat", "Tasks"]) test(`long mobile approval cards scroll inside ${surface}`, async ({ page, request, browserName }) => {
  test.skip(browserName !== "chromium", "Uses Chromium touch input, not a programmatic scroll.");
  test.setTimeout(75_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Mobile Card Scroll ${surface} ${Date.now()}` } }));
  const base = `/api/companies/${company.id}`;
  const experimental = await json(await request.get("/api/instance/settings/experimental"));
  const preferences = await json(await request.get("/api/workspace-preferences/me"));
  await page.route("**/api/instance/settings/experimental", route => route.fulfill({
    json: { ...experimental, enableAgentChat: true, enableClassicTaskInterface: false },
  }));
  await page.route("**/api/workspace-preferences/me", route => route.fulfill({
    json: { ...preferences, coordinatorWorkspaceEnabled: true },
  }));
  const agent = await json(await request.post(`${base}/agents`, { data: {
    name: "Mobile review agent", adapterType: "process", adapterConfig: { command: "/usr/bin/false" },
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
  } }));
  const issue = surface === "Chat"
    ? await json(await request.post(`${base}/chats/${agent.id}`, { data: {} }))
    : await json(await request.post(`${base}/issues`, { data: {
      title: "Review the task approval on mobile", status: "backlog",
    } }));
  const title = "Review the long request";
  await json(await request.post(`/api/issues/${issue.id}/interactions`, { data: {
    kind: "request_confirmation", title, continuationPolicy: "none",
    payload: {
      version: 1, prompt: title, acceptLabel: "Approve test request", rejectLabel: "Decline test request",
      detailsMarkdown: Array.from({ length: 24 }, (_, index) => `Detail ${index + 1}: Check the recorded evidence before making a decision.`).join("\n\n"),
    },
  } }));

  await page.route(url => url.pathname === "/api/announcements/current", route => route.fulfill({ json: null }));
  const route = surface === "Chat"
    ? `/${company.issuePrefix}/chats/${agent.id}`
    : `/${company.issuePrefix}/issues/${issue.identifier}`;
  await page.goto(route);
  const card = page.getByTestId("task-chat-composer-takeover");
  await card.getByText("Details", { exact: true }).tap();
  await expect(card.getByText("Detail 24:", { exact: false })).toBeAttached();
  const body = card.getByTestId("task-chat-composer-takeover-body");
  const less = card.getByRole("button", { name: "See less" });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  const bounds = await body.boundingBox();
  expect(bounds).toBeTruthy();
  const x = Math.round(bounds!.x + bounds!.width / 2);
  const y = Math.round(Math.min(bounds!.y + bounds!.height - 24, 550));
  const before = await card.evaluate(node => ({
    top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom,
    viewport: window.visualViewport?.height ?? window.innerHeight,
  }));
  expect.soft(before.top, "The expanded card must not start offscreen").toBeGreaterThanOrEqual(0);
  expect.soft(before.bottom, "The expanded card must fit in the visible viewport").toBeLessThanOrEqual(before.viewport);
  expect(await body.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await swipeUp(page, x, y);
  await expect.poll(() => body.evaluate(node => node.scrollTop)).toBeGreaterThan(40);
  for (let i = 0; i < 12; i++) {
    const more = await body.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    if (more <= 5) break;
    await swipeUp(page, x, y);
  }
  const action = card.getByRole("button", { name: "Approve test request", exact: true });
  await expect(action).toBeInViewport({ ratio: 1 });
  await expect(less).toBeInViewport({ ratio: 1 });
  await less.tap();
  await expect(body).toBeHidden();
  const more = card.getByRole("button", { name: "See more" });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.tap();
  await expect(action).toBeVisible();
  const compactHeight = await card.evaluate(node => {
    const shell = node.closest<HTMLElement>(".paperclip-app-shell")!;
    const original = shell.style.getPropertyValue("--mobile-chat-viewport-height");
    shell.style.setProperty("--mobile-chat-viewport-height", "420px");
    const maxHeight = getComputedStyle(node).maxHeight;
    shell.style.setProperty("--mobile-chat-viewport-height", original);
    return maxHeight;
  });
  expect(compactHeight).toBe("210px");
});

test("a setup prompt keeps manual copy and retry reachable on a phone", async ({ page, request, browserName }) => {
  test.skip(browserName !== "chromium", "Uses Chromium touch input");
  await page.setViewportSize({ width: 390, height: 744 });
  const company = await json(await request.post("/api/companies", { data: { name: `Setup prompt ${Date.now()}` } }));

  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      let denied = true;
      Object.defineProperty(navigator, "clipboard", {
        value: {
          async writeText() {
            if (!denied) return;
            denied = false;
            throw new DOMException("Denied", "NotAllowedError");
          },
        },
      });
      document.execCommand = () => false;
    });
    await page.goto(`/${company.issuePrefix}/design-guide`);
    const trigger = page.getByRole("button", { name: "Copy setup prompt", exact: true });
    await trigger.evaluate(async (button) => {
      await document.fonts.ready;
      button.scrollIntoView({ block: "center" });
    });
    await trigger.tap();

    const dialog = page.getByRole("dialog", { name: "Connect your Dot" });
    await expect(dialog.getByRole("alert")).toBeVisible();
    const retry = dialog.getByRole("button", { name: "Try copying again" });
    await expect(retry).toBeFocused();
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollHeight - panel.clientHeight)).toBeLessThanOrEqual(1);
    await expect(retry).toBeInViewport({ ratio: 1 });

    const prompt = dialog.getByRole("textbox", { name: "Setup prompt" });
    await expect(prompt).toBeInViewport({ ratio: 1 });
    await prompt.tap();
    expect(await prompt.evaluate((field: HTMLTextAreaElement) =>
      field.value.length > 0 && field.selectionStart === 0 && field.selectionEnd === field.value.length,
    )).toBe(true);

    await page.setViewportSize({ width: 320, height: 568 });
    await trigger.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollHeight > panel.clientHeight)).toBe(true);
    const { x, y } = await dialog.evaluate((panel) => {
      const bounds = panel.getBoundingClientRect();
      return { x: bounds.left + 8, y: bounds.bottom - 20 };
    });
    await swipeUp(page, x, y);
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollTop)).toBeGreaterThan(0);
    await expect(retry).toBeInViewport({ ratio: 1 });

    const text = await prompt.inputValue();
    await retry.tap();
    const preview = dialog.locator("pre");
    await expect(preview).toHaveText(text);
    await page.setViewportSize({ width: 320, height: 400 });
    await trigger.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollHeight > panel.clientHeight)).toBe(true);
    await expect.poll(() => preview.evaluate((element) => element.clientHeight)).toBeGreaterThanOrEqual(48);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  } finally {
    await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
  }
});
