import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";

async function json(response: Awaited<ReturnType<APIRequestContext["get"]>>) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

async function createCompany(request: APIRequestContext) {
  const company = await json(await request.post("/api/companies", { data: { name: `Live documents ${randomUUID()}` } }));
  return {
    ...company,
    archive: () => request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } }),
  };
}

async function openWindow(browser: Browser, path: string, name: string) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await context.newPage();
  await page.goto(path);
  const text = page.getByRole("textbox", { name, exact: true });
  await expect(text).toHaveAttribute("contenteditable", "true");
  return { context, page, text };
}

async function typeAfter({ page, text }: { page: Page; text: Locator }, anchor: string, typed: string) {
  await text.getByText(anchor).first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(typed);
}

const cursors = (page: Page) => page.locator(".document-live-caret");

test("two windows show each other's typing and cursors and save it once for all", async ({ browser, request }) => {
  const company = await createCompany(request);
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Write the brief", status: "backlog" } }));
  const documentUrl = `/api/issues/${issue.id}/documents/brief`;
  const readDocument = async () => json(await request.get(documentUrl));
  await json(await request.put(documentUrl, { data: { title: "Brief", format: "markdown", body: "First line.\n\nSecond line." } }));
  const path = `/${company.issuePrefix}/issues/${issue.identifier}#document-brief&viewer=full`;
  const [ann, ben] = await Promise.all([openWindow(browser, path, "Edit Brief"), openWindow(browser, path, "Edit Brief")]);
  try {
    await typeAfter(ben, "Second line.", " Ben was here.");
    await expect(ann.text).toContainText("Second line. Ben was here.", { timeout: 1_000 });
    await expect(cursors(ann.page)).toHaveCount(1);
    await ann.text.getByText("First line.").click();
    await ann.page.keyboard.press("End");
    await Promise.all([
      ann.page.keyboard.type(" Ann writes while Ben writes.", { delay: 15 }),
      ben.page.keyboard.type(" And he keeps going for a while.", { delay: 15 }),
    ]);
    const body = "First line. Ann writes while Ben writes.\n\nSecond line. Ben was here. And he keeps going for a while.";
    for (const { text } of [ann, ben]) {
      await expect(text.locator("p")).toHaveText(body.split("\n\n").map((line) => new RegExp(`^${line.replaceAll(".", "\\.")}`)));
    }
    await expect.poll(async () => (await readDocument()).body).toBe(body);
    expect((await readDocument()).latestRevisionNumber).toBeLessThanOrEqual(5);

    const latest = await readDocument();
    await json(await request.put(documentUrl, {
      data: { title: "Brief", format: "markdown", body: `${latest.body}\n\nAn agent adds this.`, baseRevisionId: latest.latestRevisionId },
    }));
    for (const { text } of [ann, ben]) await expect(text).toContainText("An agent adds this.");

    await ben.context.setOffline(true);
    await typeAfter(ben, "First line.", " Offline words.");
    await typeAfter(ann, "An agent adds this.", " Ann goes on.");
    await ben.context.setOffline(false);
    for (const { text } of [ann, ben]) {
      await expect(text).toContainText("Offline words.", { timeout: 40_000 });
      await expect(text).toContainText("Ann goes on.", { timeout: 40_000 });
    }
    await ben.page.close();
    await expect(cursors(ann.page)).toHaveCount(0);
    await expect.poll(async () => (await readDocument()).body).toMatch(/Offline words\.[\s\S]*An agent adds this\. Ann goes on\.$/);
  } finally {
    await Promise.all([ann, ben].map(({ context }) => context.close()));
    await company.archive();
  }
});

test("the documents list in a task edits the same live text as the document page", async ({ browser, request }) => {
  const company = await createCompany(request);
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Hand over the shop", status: "backlog" } }));
  const documentUrl = `/api/issues/${issue.id}/documents/handover`;
  await json(await request.put(documentUrl, { data: { title: "Handover", format: "markdown", body: "Keys are in the drawer." } }));
  const path = `/${company.issuePrefix}/issues/${issue.identifier}`;
  const ann = await openWindow(browser, `${path}#document-handover&viewer=full`, "Edit Handover");
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await context.newPage();
  try {
    await page.addInitScript(() => localStorage.setItem("paperclip:panel-visible", "true"));
    await page.goto(path);
    await expect(page.getByTestId("task-chat-history-content")).toBeVisible();
    await page.getByRole("button", { name: "Show properties", exact: true }).click();
    await page.getByRole("option", { name: "Artifacts", exact: true }).click();
    const list = page.locator("#document-handover");
    await list.getByRole("button", { name: "Document actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit document", exact: true }).click();
    const ben = { context, page, text: list.getByRole("textbox", { name: "Edit Handover", exact: true }) };
    await expect(cursors(page).or(page.getByTestId("document-live-people")).first()).toBeVisible();
    await typeAfter(ben, "Keys are", " The alarm code changed.");
    await expect(ann.text).toContainText("The alarm code changed.", { timeout: 1_000 });
    await typeAfter(ann, "Keys are", " Ask Kim.");
    await expect(ben.text).toContainText("Ask Kim.", { timeout: 1_000 });
    await list.getByRole("button", { name: "Done", exact: true }).click();
    await expect(ben.text).toHaveCount(0);
    await expect(list).toContainText("Keys are in the drawer. The alarm code changed. Ask Kim.");
    expect((await json(await request.get(documentUrl))).body).toBe("Keys are in the drawer. The alarm code changed. Ask Kim.");
  } finally {
    await Promise.all([ann.context.close(), context.close()]);
    await company.archive();
  }
});

for (const moment of ["right after typing", "during an autosave"]) test(`closing the only window ${moment} saves the words`, async ({ browser, request }) => {
  const company = await createCompany(request);
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Write the brief", status: "backlog" } }));
  const documentUrl = `/api/issues/${issue.id}/documents/brief`;
  await json(await request.put(documentUrl, { data: { title: "Brief", format: "markdown", body: "First line." } }));
  const ann = await openWindow(browser, `/${company.issuePrefix}/issues/${issue.identifier}#document-brief&viewer=full`, "Edit Brief");
  try {
    const autosave = ann.page.waitForRequest((sent) => sent.method() === "PUT" && sent.url().includes("/documents/brief"));
    await typeAfter(ann, "First line.", " Typed");
    if (moment === "during an autosave") await autosave;
    else autosave.catch(() => undefined);
    await ann.page.keyboard.type(" at the very end.");
    await ann.page.close();
    await expect.poll(async () => (await json(await request.get(documentUrl))).body).toBe("First line. Typed at the very end.");
  } finally {
    await ann.context.close();
    await company.archive();
  }
});

test("record notes are live, with comments and suggestions", async ({ browser, request }) => {
  const company = await createCompany(request);
  const recordsUrl = `/api/companies/${company.id}/records`;
  const database = await json(await request.post(`/api/companies/${company.id}/record-databases`, { data: { path: "venues", name: "Venues" } }));
  const record = await json(await request.post(`/api/companies/${company.id}/record-databases/${database.id}/records`, { data: { title: "City hall" } }));
  const readNotes = async () => (await json(await request.get(`${recordsUrl}/${record.id}`))).document?.body ?? null;
  const path = `/${company.issuePrefix}/databases/item/${record.id}`;
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await context.newPage();
  await page.goto(path);
  await page.getByRole("button", { name: "Add notes…", exact: true }).click();
  const ann = { context, page, text: page.getByRole("textbox", { name: "Record notes", exact: true }) };
  await expect(ann.text).toBeFocused();
  await page.keyboard.type("The hall has 200 seats.");
  await expect.poll(readNotes).toBe("The hall has 200 seats.");
  const ben = await openWindow(browser, path, "Record notes");
  try {
    await typeAfter(ben, "200 seats.", " Doors open at nine.");
    await expect(ann.text).toContainText("Doors open at nine.", { timeout: 1_000 });
    await expect(cursors(ann.page)).toHaveCount(1);
    await expect.poll(readNotes).toBe("The hall has 200 seats. Doors open at nine.");

    await ben.page.getByTestId("document-mode-trigger").click();
    await ben.page.getByTestId("document-mode-option-suggesting").click();
    await typeAfter(ben, "Doors open", " Entry is free.");
    const suggestion = ann.page.getByTestId("document-thread-card").filter({ hasText: "Entry is free." });
    await ann.text.getByText("Entry is free.").click();
    await expect(suggestion).toBeVisible();
    expect(await readNotes()).toBe("The hall has 200 seats. Doors open at nine.");
    await suggestion.getByRole("button", { name: "Accept suggestion" }).click();
    await expect.poll(readNotes).toBe("The hall has 200 seats. Doors open at nine. Entry is free.");
    await expect(ben.text).toContainText("Entry is free.");
    await ann.page.reload();
    await expect(ann.text).toContainText("Entry is free.");
  } finally {
    await Promise.all([ann, ben].map((window) => window.context.close()));
    await company.archive();
  }
});

test("people who can only read a record suggest changes to its notes", async ({ browser, request }) => {
  const company = await createCompany(request);
  const database = await json(await request.post(`/api/companies/${company.id}/record-databases`, { data: { path: "venues", name: "Venues" } }));
  const record = await json(await request.post(`/api/companies/${company.id}/record-databases/${database.id}/records`, { data: { title: "City hall" } }));
  const recordUrl = `/api/companies/${company.id}/records/${record.id}`;
  await json(await request.put(`${recordUrl}/document`, { data: { body: "The hall has 200 seats.", baseRevisionId: null } }));
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await context.newPage();
  try {
    for (const url of [recordUrl, `/api/companies/${company.id}/record-databases/${database.path}`]) {
      await page.route(`**${url}`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({ response, json: { ...body, effectivePermissions: { ...body.effectivePermissions, update: false } } });
      });
    }
    await page.goto(`/${company.issuePrefix}/databases/item/${record.id}`);
    const text = page.getByRole("textbox", { name: "Record notes", exact: true });
    await expect(text).toHaveAttribute("contenteditable", "false");
    await page.getByTestId("document-mode-trigger").click();
    await expect(page.getByTestId("document-mode-option-editing")).toHaveAttribute("aria-disabled", "true");
    await page.getByTestId("document-mode-option-suggesting").click();
    await expect(text).toHaveAttribute("contenteditable", "true");
    await typeAfter({ page, text }, "200 seats.", " Entry is free.");
    await expect.poll(async () => (await json(await request.get(`${recordUrl}/document/annotations`))).length).toBe(1);
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-viewing").click();
    await expect(text).toHaveAttribute("contenteditable", "false");
    await text.getByText("Entry is free.").click();
    const suggestion = page.getByTestId("document-thread-card").filter({ hasText: "Entry is free." });
    await expect(suggestion).toBeVisible();
    await expect(suggestion.getByRole("button", { name: "Accept suggestion" })).toHaveCount(0);
    expect((await json(await request.get(recordUrl))).document.body).toBe("The hall has 200 seats.");
    await suggestion.getByRole("button", { name: "Withdraw suggestion" }).click();
    await expect(text.getByText("Entry is free.")).toHaveCount(0);
  } finally {
    await context.close();
    await company.archive();
  }
});
