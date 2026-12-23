import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1492, height: 760 }, colorScheme: "dark", serviceWorkers: "block" });

test("Desktop Tasks keeps its heading while the title and status move into the bar", async ({ page, request }) => {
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
    const scroll = async (top: number) => scroller.evaluate((el, value) => { el.scrollTop = value; }, top);
    const fullWidth = await expanded.evaluate(el => {
      const style = getComputedStyle(el);
      return el.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    });
    const scale = () => compact.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a);
    await scroll(1);
    await expect(compact).toBeVisible();
    expect(Math.abs(await compact.evaluate(el => el.getBoundingClientRect().width) - fullWidth)).toBeLessThan(2);
    await scroll(40);
    await expect.poll(scale).toBeLessThan(1.4);
    expect(await scale()).toBeGreaterThan(1);
    const inFlight = await status.evaluate(el => el.getBoundingClientRect().y);
    await scroll(250);
    await expect(compact).toHaveCSS("transform", "none");
    await expect(status).toBeVisible();
    expect(await status.evaluate(el => el.getBoundingClientRect().y)).toBeLessThan(inFlight);
    await expect(bar.getByText(issue.identifier, { exact: true })).toBeVisible();
    await expect(compact).toHaveText(title);
    await expect(expanded).toBeHidden();
    await status.click();
    await expect(page.getByRole("button", { name: /^Done\b/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await bar.getByRole("button", { name: "Show properties" }).click();
    await expect(compact).toBeVisible();
    await bar.getByRole("button", { name: "Hide properties" }).click();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await scroll(0);
    await expect(expanded).toBeVisible();
    await expect(compact).toBeHidden();
    await scroll(25);
    await expect(compact).toBeVisible();
    await expect(compact).toHaveCSS("transform", "none");
    await scroll(250);
    await expect(compact).toBeVisible();
    await expect(compact).toHaveCSS("transform", "none");
    await scroll(0);
    await expanded.click();
    await expect(page.getByTestId("issue-detail-header").locator("textarea")).toBeFocused();
    await page.keyboard.press("Escape");
    await back.click();
    await expect(page).toHaveURL(list);
    await expect(heading).toBeVisible();
  } finally {
    await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
  }
});
