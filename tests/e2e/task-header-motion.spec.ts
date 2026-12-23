import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1492, height: 760 }, colorScheme: "dark", serviceWorkers: "block" });

test("Desktop Tasks reveals a separate compact status and title as the full heading scrolls behind the bar", async ({ page, request }) => {
  const company = await (await request.post("/api/companies", { data: { name: "Paperclip" } })).json();
  try {
    const title = "Develop a responsibility (interview + skill/record/routine design)";
    const issue = await (await request.post(`/api/companies/${company.id}/issues`, {
      data: { title, status: "todo", description: "Define the onboarding goal and record how we will measure it." },
    })).json();
    for (let i = 0; i < 5; i++) {
      const comment = await request.post(`/api/issues/${issue.id}/comments`, {
        data: { body: `Round ${i + 1}\n\n${"Check that new users can create and complete their first task. ".repeat(6)}` },
      });
      expect(comment.ok()).toBe(true);
    }
    const list = `/${company.issuePrefix}/issues?view=all`;
    await page.route("**/api/workspace-preferences/me", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
    });
    await page.goto(list);
    const heading = page.getByRole("heading", { name: "Tasks", exact: true });
    await expect(heading).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const typography = (element: Element) => {
      const { fontSize, fontWeight, letterSpacing } = getComputedStyle(element);
      return [element.getBoundingClientRect().x, fontSize, fontWeight, letterSpacing];
    };
    const before = await heading.evaluate(typography);
    await page.locator("[data-inbox-issue-link]").filter({ hasText: title }).first().click();
    const scroller = page.getByTestId("task-chat-scroller");
    const expanded = page.getByTestId("issue-detail-header").getByRole("heading", { name: title });
    const bar = page.locator("[data-task-header]");
    const back = bar.getByRole("link", { name: "Tasks", exact: true });
    const compact = bar.locator('[data-slot="task-compact-title"]');
    const status = bar.getByRole("button", { name: /Change status/ });
    await expect(expanded).toBeVisible();
    await expect(scroller).toHaveJSProperty("scrollTop", 0);
    await expect(compact).toBeHidden();
    await expect(page.locator("main")).toHaveAttribute("data-task-transition", "open");
    expect(await back.evaluate(typography)).toEqual(before);
    await page.evaluate(() => Promise.all(document.querySelector("main")!.getAnimations().map(animation => animation.finished)));
    const scroll = async (top: number) => scroller.evaluate(async (el, value) => {
      // Allow the thread to restore its reading anchor after panel or viewport resizes.
      const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await nextFrame();
      await nextFrame();
      el.scrollTop = value;
      await nextFrame();
    }, top);
    const expandedStatus = page.getByTestId("issue-detail-header").getByRole("button", { name: /Change status/ });
    const bounds = (el: Element) => {
      const { top, left, bottom, right, width, height } = el.getBoundingClientRect();
      return { top, left, bottom, right, width, height };
    };
    const full = await expanded.evaluate(bounds);
    const edge = (await scroller.evaluate(bounds)).top;
    const mid = Math.round(full.top + full.height / 2 - edge);
    await scroll(1);
    await expect(compact).toBeHidden();
    await expect(expandedStatus).toBeVisible();
    expect((await expandedStatus.evaluate(bounds)).right).toBeLessThan(full.left);
    await scroll(mid);
    await expect(compact).toBeVisible();
    const clipped = await expanded.evaluate(bounds);
    expect(clipped.top).toBeCloseTo(full.top - mid, 0);
    expect(clipped.width).toBe(full.width);
    expect(clipped.top).toBeLessThan(edge);
    expect(clipped.bottom).toBeGreaterThan(edge);
    const pair = bar.locator('[data-slot="task-compact-heading"]');
    const opacity = () => pair.evaluate(el => Number(getComputedStyle(el).opacity));
    expect(await opacity()).toBeGreaterThan(0);
    expect(await opacity()).toBeLessThan(1);
    const entering = await compact.evaluate(bounds);
    expect((await pair.locator("button").evaluate(bounds)).right).toBeLessThan(entering.left);
    await expect(bar.getByText(issue.identifier, { exact: true })).toBeHidden();
    await scroll(250);
    await expect(pair).toHaveCSS("transform", "none");
    await expect(pair).toHaveCSS("opacity", "1");
    await expect(status).toBeVisible();
    const settled = await compact.evaluate(bounds);
    expect(settled.width).toBeCloseTo(entering.width, 1);
    expect(settled.top).toBeLessThan(entering.top);
    await expect(bar.getByText(issue.identifier, { exact: true })).toBeVisible();
    await expect(compact).toHaveText(title);
    await expect(expanded).toBeHidden();
    await status.click();
    await expect(page.getByRole("button", { name: /^Done\b/ })).toBeVisible();
    await page.keyboard.press("Escape");
    const threadWidth = () => scroller.evaluate(el => el.clientWidth);
    const initialWidth = await threadWidth();
    await bar.getByRole("button", { name: "Show properties" }).click();
    await expect.poll(threadWidth).toBeLessThan(initialWidth);
    await expect(compact).toBeVisible();
    await bar.getByRole("button", { name: "Hide properties" }).click();
    await expect.poll(threadWidth).toBe(initialWidth);
    await scroll(0);
    await expect(compact).toBeHidden();
    await page.setViewportSize({ width: 850, height: 760 });
    await expect.poll(async () => (await expanded.evaluate(bounds)).height).toBeGreaterThan(full.height);
    await scroll(mid);
    await expect(expanded).toBeVisible();
    await expect(compact).toBeHidden();
    await scroll(250);
    await expect(compact).toBeVisible();
    await expect(compact).toHaveAttribute("title", title);
    await page.setViewportSize({ width: 1492, height: 760 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await scroll(0);
    await expect(expanded).toBeVisible();
    await expect(compact).toBeHidden();
    await scroll(mid + 2);
    await expect(compact).toBeVisible();
    await expect(pair).toHaveCSS("transform", "none");
    await scroll(250);
    await expect(compact).toBeVisible();
    await expect(pair).toHaveCSS("transform", "none");
    await scroll(0);
    await expanded.click();
    await expect(page.getByTestId("issue-detail-header").locator("textarea")).toBeFocused();
    await page.keyboard.press("Escape");
    await back.click();
    await expect(page).toHaveURL(list);
    await expect(heading).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("[data-inbox-issue-link]").filter({ hasText: title }).first().click();
    await expect(page.getByRole("heading", { level: 1 }).filter({ hasText: issue.identifier })).toBeVisible();
    await expect(bar).toHaveCount(0);
  } finally {
    await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
  }
});
