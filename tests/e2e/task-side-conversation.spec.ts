import { expect, test, type APIResponse } from "@playwright/test";

async function read(response: APIResponse) {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(true);
  return response.json();
}

test("quick clicks keep both task tabs, the last click active, and the main task in place", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const companyA = await read(await request.post("/api/companies", { data: { name: "Conversation Alpha" } }));
  const companyB = await read(await request.post("/api/companies", { data: { name: "Conversation Beta" } }));
  const createTask = (companyId: string, title: string) =>
    request.post(`/api/companies/${companyId}/issues`, { data: { title, status: "todo" } }).then(read);
  const main = await createTask(companyA.id, "Main task");
  const first = await createTask(companyA.id, "First task");
  const last = await createTask(companyB.id, "Last task");
  const mainPath = `/${companyA.issuePrefix}/issues/${main.identifier}`;
  const firstPath = `/${companyA.issuePrefix}/issues/${first.identifier}`;
  const lastPath = `/${companyB.issuePrefix}/issues/${last.identifier}`;
  await read(await request.post(`/api/issues/${main.id}/comments`, {
    data: { body: `[Read first](${firstPath})\n\n[Read last](${lastPath})` },
  }));
  await page.goto(mainPath);
  const firstLink = page.locator(`a[href$="/issues/${first.identifier}"]`).filter({ hasText: "Read first" }).first();
  const lastLink = page.locator(`a[href$="/issues/${last.identifier}"]`).filter({ hasText: "Read last" }).first();
  await expect(firstLink).toBeVisible();
  await expect(lastLink).toBeVisible();
  let releaseFirst!: () => void;
  const firstCanReturn = new Promise<void>(resolve => { releaseFirst = resolve; });
  await page.route(`**/api/issues/${first.identifier}`, async route => {
    await firstCanReturn;
    await route.continue();
  });
  try {
    await firstLink.evaluate(link => (link as HTMLElement).click());
    await lastLink.evaluate(link => (link as HTMLElement).click());
    const lastPanel = page.getByRole("region", { name: `Conversation ${last.identifier}` });
    await expect(lastPanel).toBeVisible();
    await expect(lastPanel.locator(`a[href="${lastPath}"]`)).toBeVisible();
    releaseFirst();
    const firstTab = page.locator(`[id="side-panel-tab-conversation:${first.id}"]`);
    await expect(firstTab).toBeVisible();
    await expect(lastPanel).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
    await firstTab.click();
    await expect(page.getByRole("region", { name: `Conversation ${first.identifier}` })).toBeVisible();
  } finally {
    releaseFirst();
  }
});

for (const [layout, decision] of [
  ["desktop", "accepted"],
  ["mobile", "accepted"],
  ["desktop", "rejected"],
  ["mobile", "answered"],
]) {
  test(`task links open a side conversation in the ${layout} layout and record ${decision}`, async ({ page, request }) => {
    const mobile = layout === "mobile";
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1400, height: 900 });
    const company = await read(await request.post("/api/companies", { data: { name: `Side conversation ${layout}` } }));
    const create = async (title: string, parentId?: string) => read(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title, status: "todo", ...(parentId ? { parentId } : {}) },
    }));
    const main = await create("Main conversation");
    const source = await create("Related conversation", main.id);
    const sourcePath = `/${company.issuePrefix}/issues/${source.identifier}`;
    const mainPath = `/${company.issuePrefix}/issues/${main.identifier}`;
    const comment = await read(await request.post(`/api/issues/${source.id}/comments`, {
      data: { body: "This comment belongs to the related task." },
    }));
    const card = await read(await request.post(`/api/issues/${source.id}/interactions`, { data: decision === "answered" ? {
      kind: "ask_user_questions",
      title: "Choose for the related task",
      continuationPolicy: "none",
      payload: { version: 1, questions: [{ id: "decision", prompt: "Which result?", required: true,
        selectionMode: "single", options: [{ id: "one", label: "Selected result" }, { id: "two", label: "Other result" }] }] },
    } : {
      kind: "request_confirmation",
      title: "Confirm related task",
      continuationPolicy: "none",
      payload: { version: 1, prompt: "Is the related task ready?", acceptLabel: "Approve related task",
        rejectLabel: "Decline related task", rejectRequiresReason: decision === "rejected" },
    } }));
    const targetCard = layout === "desktop" && decision === "accepted";
    if (targetCard) {
      await read(await request.post(`/api/issues/${source.id}/interactions`, { data: {
        kind: "ask_user_questions",
        title: "A later request",
        continuationPolicy: "none",
        payload: { version: 1, questions: [{ id: "later", prompt: "Answer this later?", required: true,
          selectionMode: "single", options: [{ id: "one", label: "Later" }] }] },
      } }));
    }
    const anchor = targetCard ? `interaction-${card.id}` : `comment-${comment.id}`;
    await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
      body: `[Open related task](${sourcePath})\n\n[Open related entry](${sourcePath}#${anchor})`,
    } }));
    await page.goto(mainPath);
    const composer = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]').first();
    await composer.fill("Keep this draft in the main conversation");
    await page.locator(`a[href$="#${anchor}"]`).filter({ hasText: "Open related entry" }).first().click({ timeout: 10_000 });
    const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
    await expect(side).toBeVisible();
    await expect(side.getByText("This comment belongs to the related task.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
    if (decision === "answered") {
      await side.getByText("Selected result", { exact: true }).first().click({ timeout: 10_000 });
      await side.getByRole("button", { name: "Submit answers", exact: true }).click({ timeout: 10_000 });
    } else {
      const action = side.getByRole("button", {
        name: decision === "rejected" ? "Decline related task" : "Approve related task", exact: true,
      });
      if (targetCard) {
        await expect(action).toBeVisible();
      } else if (!await action.isVisible()) {
        await side.getByRole("button", { name: "Open request: Confirm related task" }).click({ timeout: 10_000 });
      }
      await action.click({ timeout: 10_000 });
      if (decision === "rejected") {
        await side.getByPlaceholder("Add a short note").fill("Needs a corrected result.");
        await action.click({ timeout: 10_000 });
      }
    }
    await expect.poll(async () => {
      const cards = await read(await request.get(`/api/issues/${source.id}/interactions`));
      return cards.find((row: { id: string }) => row.id === card.id)?.status;
    }).toBe(decision);
    await expect(side.getByText("Response recorded", { exact: true })).toBeVisible();
    if (mobile) await page.keyboard.press("Escape");
    await expect(composer).toContainText("Keep this draft in the main conversation");
    await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related task" }).first().click({ timeout: 10_000 });
    await expect(side).toBeVisible();
    await expect(page.getByRole("region", { name: `Conversation ${source.identifier}` })).toHaveCount(1);
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
  });
}
