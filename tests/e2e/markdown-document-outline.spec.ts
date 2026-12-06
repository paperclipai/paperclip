import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type APIResponse, type Locator, type Page } from "@playwright/test";

const longTitle = "A very long document section title that needs enough room to wrap without hiding its ending";
const md = [
  "# Document start",
  ...Array.from({ length: 20 }, (_, i) => `${i === 8 ? "###" : "##"} ${[4, 11].includes(i) ? "Repeated heading" : i === 8 ? longTitle : `Section ${i + 1}`}\n\n${Array.from({ length: 8 }, (_, j) => `Paragraph ${j + 1} in section ${i + 1}. Visible body text.`).join("\n\n")}`),
  "> ## Quoted heading\n\n```md\n## Example heading\n```",
].join("\n\n");

async function json(response: APIResponse) {
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function documentFixture(page: Page, request: APIRequestContext, layout: "main" | "side" | "coordinator", body = md) {
  const settings = await json(await request.get("/api/instance/settings/experimental"));
  await page.route("**/api/instance/settings/experimental", route => route.fulfill({
    json: { ...settings, enableClassicTaskInterface: layout === "main", enableStreamlinedUi: layout === "coordinator" },
  }));
  await page.route("**/workspace-preferences/me", route => route.fulfill({
    json: { userId: "local-board", coordinatorWorkspaceEnabled: layout === "coordinator", updatedAt: null },
  }));
  const company = await json(await request.post("/api/companies", { data: { name: `Document contents ${randomUUID()}` } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Structured document", status: "backlog" } }));
  await json(await request.put(`/api/issues/${issue.id}/documents/notes`, { data: { title: "Review notes", format: "markdown", body } }));
  return { company, issue, url: `/${company.issuePrefix}/issues/${issue.identifier}` };
}

const trigger = (page: Page) => page.getByRole("button", { name: "Document contents", exact: true });
const popup = (page: Page) => page.getByRole("dialog", { name: "Document contents", exact: true });
const heading = (page: Page, title: string) => page.locator(".paperclip-markdown").getByRole("heading", { name: title, exact: true });

async function expectTarget(locator: Locator) {
  await expect(locator).toBeFocused();
  await expect(locator).toBeInViewport();
  const bounds = await locator.evaluate(el => {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) {
        return { top: el.getBoundingClientRect().top - parent.getBoundingClientRect().top - parent.clientTop, scroll: parent.scrollTop };
      }
    }
    return { top: el.getBoundingClientRect().top, scroll: window.scrollY };
  });
  expect(bounds.top).toBeGreaterThanOrEqual(10);
  expect(bounds.top).toBeLessThanOrEqual(35);
  expect(bounds.scroll).toBeGreaterThan(700);
}

test("desktop right has a hover bridge, current section and distinct repeated headings", async ({ page, request }, testInfo) => {
  const { url } = await documentFixture(page, request, "side");
  await page.goto(url + "#document-notes");
  await expect(heading(page, "Document start")).toBeVisible();
  await expect(trigger(page)).toBeVisible();
  await expect(popup(page)).toHaveCount(0);
  const opening = page.locator(".paperclip-markdown").getByRole("heading", { name: "Document start" });
  const bodyBounds = await opening.boundingBox();
  const triggerBounds = await trigger(page).boundingBox();
  expect(bodyBounds!.x + bodyBounds!.width).toBeLessThanOrEqual(triggerBounds!.x + 1);
  await trigger(page).hover();
  const contents = popup(page);
  await expect(contents).toBeVisible();
  const current = contents.locator('[aria-current="location"]');
  await expect(current).toHaveText("Document start");
  await expect(contents.getByRole("button", { name: "Quoted heading", exact: true })).toHaveCount(0);
  await expect(contents.getByRole("button", { name: "Example heading", exact: true })).toHaveCount(0);
  const parentItem = contents.getByRole("button", { name: "Section 8", exact: true });
  const childItem = contents.getByRole("button", { name: longTitle, exact: true });
  expect((await childItem.boundingBox())!.x).toBeGreaterThan((await parentItem.boundingBox())!.x);
  await page.screenshot({ path: testInfo.outputPath("desktop-contents.png") });
  await contents.getByRole("button", { name: "Section 2", exact: true }).hover();
  await page.waitForTimeout(230);
  await expect(contents).toBeVisible();
  await page.mouse.move(35, 35);
  await expect(contents).toHaveCount(0);
  await trigger(page).hover();
  await trigger(page).click();
  await page.mouse.move(35, 35);
  await page.waitForTimeout(230);
  await expect(contents).toBeVisible();
  await contents.getByRole("button", { name: "Repeated heading", exact: true }).nth(1).click();
  await expect(contents).toHaveCount(0);
  await expectTarget(heading(page, "Repeated heading").nth(1));
  await expect(page).toHaveURL(url + "#document-notes");
  await expect(trigger(page)).toBeInViewport();
  await trigger(page).hover();
  await expect(current).toHaveText("Repeated heading");
  await expect(current).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(contents).toHaveCount(0);
});

test("Classic main expands a clipped document and keyboard navigation preserves its surrounding page", async ({ page, request }) => {
  const { url } = await documentFixture(page, request, "main");
  await page.goto(url);
  const doc = page.locator("#document-notes");
  await expect(doc.getByRole("button", { name: "Show more", exact: true })).toBeVisible();
  await trigger(page).focus();
  await page.keyboard.press("Enter");
  const contents = popup(page);
  await expect(contents.getByRole("button", { name: "Document start", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await contents.getByRole("button", { name: "Section 18", exact: true }).click();
  await expectTarget(doc.getByRole("heading", { name: "Section 18", exact: true }));
  await expect(doc.getByRole("button", { name: "Show less", exact: true })).toBeVisible();
  await expect(page).toHaveURL(url);
});

test("Coordinator Plan displays its own outline and short documents stay clear", async ({ page, request }) => {
  const { url, issue } = await documentFixture(page, request, "coordinator", "# One\n\nPlain text.");
  await page.goto(url + "#document-notes");
  await expect(heading(page, "One")).toBeVisible();
  await expect(trigger(page)).toHaveCount(0);
  await json(await request.put(`/api/issues/${issue.id}/documents/plan`, { data: { title: "Plan", format: "markdown", body: md, baseRevisionId: null } }));
  await page.goto(url + "#document-plan");
  await expect(page.getByTestId("issue-plan-document").getByRole("button", { name: "Document contents" })).toBeVisible();
  await trigger(page).hover();
  await popup(page).getByRole("button", { name: "Section 16", exact: true }).click();
  await expectTarget(heading(page, "Section 16"));
});

test("rendered Markdown attachment jumps within its own viewport and raw mode stays clear", async ({ page, request }) => {
  const { url, company, issue } = await documentFixture(page, request, "side", "# Notes");
  const file = await json(await request.post(`/api/companies/${company.id}/issues/${issue.id}/attachments`, {
    multipart: { file: { name: "plan-copy.md", mimeType: "text/markdown", buffer: Buffer.from(md) } },
  }));
  await json(await request.post(`/api/issues/${issue.id}/comments`, { data: { body: "Markdown attachment", attachmentIds: [file.id] } }));
  await page.goto(url);
  await page.getByTestId("task-chat-thread").locator(`a[href="${file.contentPath}"]`).click();
  await expect(trigger(page)).toBeVisible();
  await trigger(page).hover();
  await popup(page).getByRole("button", { name: "Section 15", exact: true }).click();
  await expectTarget(heading(page, "Section 15"));
  await page.getByRole("button", { name: "Raw", exact: true }).click();
  await expect(trigger(page)).toHaveCount(0);
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  for (const width of [390, 320]) {
    test(`mobile ${width}px can tap, dismiss, and jump within the drawer`, async ({ page, request }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const { url } = await documentFixture(page, request, "side");
      await page.goto(url + "#document-notes");
      await expect(page.getByTestId("mobile-task-side-panel")).toBeVisible();
      const button = trigger(page);
      await expect(button).toBeInViewport();
      const hitTarget = await button.boundingBox();
      expect(hitTarget!.width).toBeGreaterThanOrEqual(44);
      expect(hitTarget!.height).toBeGreaterThanOrEqual(44);
      await button.tap();
      const contents = popup(page);
      await expect(contents).toBeVisible();
      await expect.poll(async () => {
        const bounds = await contents.boundingBox();
        return Boolean(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
      }).toBe(true);
      const list = contents.getByRole("navigation", { name: "Sections" });
      expect(await list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`mobile-${width}-contents.png`) });
      const outside = await contents.evaluate(menu => {
        const drawer = document.querySelector('[data-testid="mobile-task-side-panel"]');
        for (const y of [innerHeight - 80, innerHeight - 160, innerHeight - 240]) {
          for (const x of [24, innerWidth / 2, innerWidth - 24]) {
            const target = document.elementFromPoint(x, y);
            if (target && drawer?.contains(target) && !menu.contains(target) && !target.closest("button, a, [role=tab]")) {
              return { x, y };
            }
          }
        }
        throw Error("Unable to find a non-interactive point outside the outline");
      });
      await page.touchscreen.tap(outside.x, outside.y);
      await expect(contents).toHaveCount(0);
      await button.tap();
      await contents.getByRole("button", { name: "Section 14", exact: true }).tap();
      await expect(contents).toHaveCount(0);
      await expectTarget(heading(page, "Section 14"));
      await expect(page.getByTestId("mobile-task-side-panel")).toBeVisible();
      await expect(page).toHaveURL(url + "#document-notes");
    });
  }
});

test("mobile Classic keeps the heading and Contents button below the sticky breadcrumb", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const { url, company } = await documentFixture(page, request, "main");
  try {
    await page.goto(url);
    const doc = page.locator("#document-notes");
    const contents = doc.getByRole("button", { name: "Document contents", exact: true });
    await contents.tap();
    await popup(page).getByRole("button", { name: "Section 18", exact: true }).tap();
    const target = doc.getByRole("heading", { name: "Section 18", exact: true });
    await expect(target).toBeFocused();
    await expect.poll(() => target.evaluate(el => {
      const header = document.querySelector(".app-breadcrumb")!.getBoundingClientRect();
      return el.getBoundingClientRect().top - header.bottom;
    })).toBeGreaterThanOrEqual(12);
    await expect.poll(() => contents.evaluate(el => {
      const header = document.querySelector(".app-breadcrumb")!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return box.top >= header.bottom && Boolean(hit && el.contains(hit));
    })).toBe(true);
    await contents.tap();
    await expect(popup(page).getByRole("button", { name: "Section 18", exact: true })).toHaveAttribute("aria-current", "location");
  } finally {
    await context.close();
    await request.delete(`/api/companies/${company.id}`);
  }
});
