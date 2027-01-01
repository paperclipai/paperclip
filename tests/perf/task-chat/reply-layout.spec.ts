import { expect, test, type Locator } from "@playwright/test";

function measureReply(scroller: Locator) {
  return scroller.evaluate(async viewport => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const body = viewport.querySelector('[data-conversation-text="progress"], [data-conversation-text="final"]');
    if (!body) throw new Error("Missing reply");
    const lines = Array.from(body.querySelectorAll("p")).flatMap(paragraph => {
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      return Array.from(range.getClientRects(), rect => [rect.x, rect.y, rect.width, rect.height]);
    });
    return { lines, scrollHeight: viewport.scrollHeight };
  });
}

for (const layout of ["chat", "task"]) {
  test(`${layout} keeps the message timestamp and following bubble in place when sending finishes`, async ({ page }) => {
    await page.route(url => url.pathname.startsWith("/api/"), route => route.fulfill({ json: [] }));
    await page.goto(`/tests/task-chat-perf.html?replyLayout=${layout}&sending`);
    const messages = page.locator('[data-conversation-message="human"]');
    const position = (label: string) => messages.first().getByText(label, { exact: true }).evaluate(async element => {
      await document.fonts.ready;
      const range = document.createRange();
      range.selectNodeContents(element);
      const rect = range.getBoundingClientRect();
      return { right: rect.right, centerY: rect.y + rect.height / 2 };
    });
    const sending = await position("Sending…");
    const following = await messages.nth(1).boundingBox();
    await page.getByRole("button", { name: "Advance reply" }).click();
    const saved = await position("Just now");
    expect(saved.right).toBeCloseTo(sending.right, 2);
    expect(saved.centerY).toBeCloseTo(sending.centerY, 2);
    expect(await messages.nth(1).boundingBox()).toEqual(following);
  });

  test(`${layout} folds completed work above the reply`, async ({ page }) => {
    await page.route(url => url.pathname.startsWith("/api/"), route => route.fulfill({ json: [] }));
    await page.goto(`/tests/task-chat-perf.html?replyLayout=${layout}&work`);
    const progress = page.getByText("I’ll check the report.", { exact: true });
    const worked = page.getByRole("button", { name: "Ran checks", exact: true });
    await expect(progress).toBeVisible();
    for (const phase of ["final", "completed", "saved"]) {
      await page.getByRole("button", { name: "Advance reply" }).click();
      await expect(page.locator("output")).toHaveText(phase);
      await expect(worked).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByText(/^Working for/)).toBeHidden();
      await expect(progress).toBeHidden();
      await expect(page.locator('[data-conversation-text="final"]')).toBeVisible();
      await worked.focus();
      await worked.press("Enter");
      await expect(progress).toBeVisible();
      await expect(page.getByRole("button", { name: /expand ran checks/i })).toHaveCount(0);
      await worked.press("Space");
      await expect(progress).toBeHidden();
    }
  });
  test(`${layout} reveals arriving final words once and renders saved text immediately`, async ({ page }) => {
    await page.route(url => url.pathname.startsWith("/api/"), route => route.fulfill({ json: [] }));
    await page.goto(`/tests/task-chat-perf.html?replyLayout=${layout}&work`);
    // Deliver the second batch before the first three words finish entering.
    await page.addStyleTag({ content: ":root { --motion-sandbox-word-tick: 20ms !important; }" });
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const advance = page.getByRole("button", { name: "Advance reply" });
    const reply = page.getByTestId("task-chat-final-response");
    await advance.click();
    await expect(reply.locator("p")).toHaveText("The first group");
    const words = reply.locator(".conversation-stream-word");
    await expect(words.first()).toHaveCSS("animation-name", "conversation-word-in");
    expect(await words.nth(1).evaluate(el => parseFloat(getComputedStyle(el).animationDelay))).toBeGreaterThan(0);
    const first = await words.first().elementHandle();
    await page.clock.runFor(60);
    const delay = (i: number) => words.nth(i).evaluate(el => parseFloat(getComputedStyle(el).animationDelay) * 1000);
    expect(60 + await delay(3)).toBeGreaterThan(await delay(2));
    const quarterOpacity = await words.first().evaluate(el => {
      const animation = el.getAnimations()[0];
      animation.pause();
      animation.currentTime = Number(animation.effect!.getTiming().duration) / 4;
      return Number(getComputedStyle(el).opacity);
    });
    expect(quarterOpacity).toBeGreaterThan(0);
    expect(quarterOpacity).toBeLessThan(0.5);
    await page.clock.runFor(240);
    await expect(reply).toContainText("completed the review");
    await expect(reply).not.toContainText("ready for review");
    expect(await first!.evaluate(el => el.isConnected)).toBe(true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(words.last()).toHaveCSS("animation-name", "none");
    await page.clock.runFor(3500);
    await expect(reply).toContainText("The full report is ready for review.");
    await advance.click();
    await expect(reply.locator(".conversation-stream-word")).toHaveCount(0);
    await advance.click();
    const saved = page.locator('[data-conversation-text="final"]');
    await expect(saved).toContainText("The full report is ready for review.");
    await expect(saved.locator(".conversation-stream-word")).toHaveCount(0);
  });

  for (const width of [390, 1280]) {
    test(`${layout} keeps a wrapped reply in place at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 670 });
      await page.route(url => url.pathname.startsWith("/api/"), route => route.fulfill({ json: [] }));
      await page.goto(`/tests/task-chat-perf.html?replyLayout=${layout}`);
      const scroller = page.getByTestId("task-chat-scroller");
      await expect(scroller.getByTestId("task-chat-current-activity-label")).toHaveText("Thinking");
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      const streaming = await measureReply(scroller);
      expect(streaming.scrollHeight).toBeGreaterThan(670);
      expect(streaming.lines.length).toBeGreaterThan(2);

      for (const phase of ["final", "completed", "saved"]) {
        await page.getByRole("button", { name: "Advance reply" }).click();
        await expect(page.locator("output")).toHaveText(phase);
        await expect(scroller.locator('[data-conversation-text="final"]')).toBeVisible();
        expect(await measureReply(scroller), phase).toEqual(streaming);
      }
    });
  }
}

test("tool count labels and details match on live completion and a fresh open", async ({ page }) => {
  await page.route(url => url.pathname.startsWith("/api/"), route => route.fulfill({ json: [] }));
  for (const [count, label] of [null, "Read", "Ran two commands", "Ran three commands", "Ran four commands", "Ran five commands", "Ran commands"].entries()) {
    await page.goto(`/tests/task-chat-perf.html?replyLayout=task&calls=${count}`);
    const fold = page.locator("[data-work-disclosure] > button");
    const verify = async () => {
      if (!label) { await expect(fold).toHaveCount(0); return; }
      await expect(fold).toHaveText(label);
      await fold.click();
      await expect(page.getByText("I’ll check the report.", {exact:true})).toBeVisible();
      if (count === 1) {
        await expect(page.getByTestId("task-chat-runner-activity-detail").getByText("report.md", { exact: true })).toBeVisible();
        await expect(page.locator("[data-work-disclosure] [aria-expanded=true]")).toHaveCount(1);
      }
      await fold.click();
    };
    await page.getByRole("button", { name: "Replay" }).click();
    await page.getByRole("button", { name: "Advance reply" }).click();
    await expect(page.getByTestId("task-chat-final-response")).toBeVisible();
    await verify();
    await page.reload();
    await expect(page.locator("output")).toHaveText("saved");
    await verify();
  }
});
