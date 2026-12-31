import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function json(response: Awaited<ReturnType<APIRequestContext["get"]>>) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

const SILENT_AGENT = ["-e", "0"];
const REPLYING_AGENT = [path.resolve("tests/e2e/fixtures/agent-chat.mjs")];

function agentData(name: string, args: string[]) {
  return {
    name,
    adapterType: "process",
    adapterConfig: { command: process.execPath, args },
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
  };
}

async function createTask(request: APIRequestContext, body: string, agentArgs = SILENT_AGENT) {
  const company = await json(await request.post("/api/companies", { data: { name: `Document editor ${randomUUID()}` } }));
  const agent = await json(await request.post(`/api/companies/${company.id}/agents`, {
    data: agentData("Writer", agentArgs),
  }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
    data: { title: "Write the launch brief", status: "backlog", assigneeAgentId: agent.id },
  }));
  const documentUrl = `/api/issues/${issue.id}/documents/brief`;
  const saved = await json(await request.put(documentUrl, { data: { title: "Brief", format: "markdown", body } }));
  return {
    saved,
    issue,
    agent,
    documentUrl,
    pagePath: `/${company.issuePrefix}/issues/${issue.identifier}#document-brief&viewer=full`,
    readBody: async (): Promise<string> => (await json(await request.get(documentUrl))).body,
    readThreads: async () => json(await request.get(`${documentUrl}/annotations?status=all&includeComments=true`)),
    archive: () => request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } }),
  };
}

const documentText = (page: Page) => page.getByRole("textbox", { name: "Edit Brief", exact: true });

async function openDocument(page: Page, path: string) {
  await page.goto(path);
  await expect(documentText(page)).toBeVisible();
}

async function selectText(page: Page, text: string) {
  await documentText(page).evaluate((root, needle) => {
    (root as HTMLElement).focus();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node as Text).data.indexOf(needle);
      if (index < 0) continue;
      getSelection()!.setBaseAndExtent(node, index, node, index + needle.length);
      return;
    }
    throw new Error(`The document does not contain ${needle}`);
  }, text);
  await expect(page.getByTestId("document-selection-toolbar")).toBeVisible();
}

async function chooseMode(page: Page, mode: "editing" | "suggesting" | "viewing") {
  await page.getByTestId("document-mode-trigger").click();
  await page.getByTestId(`document-mode-option-${mode}`).click();
  await expect(page.getByTestId("document-mode-trigger")).toHaveAttribute("data-mode", mode);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
});

test("typing saves Markdown and keeps the text an agent adds at the same time", async ({ page, request }) => {
  const untouched = "Setext title\n============\n\n* star list\n* second\n\nFirst   paragraph\\\nwith a break.\n\nLast paragraph.";
  const task = await createTask(request, untouched);
  try {
    await openDocument(page, `${task.pagePath}&revision=${task.saved.latestRevisionId}`);
    await expect(page.getByTestId("document-top-bar")).toBeVisible();
    expect(await task.readBody()).toBe(untouched);

    await documentText(page).getByText("Last paragraph.").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("## Goals");
    await page.keyboard.press("Enter");
    await page.keyboard.type("[ ] Tell support");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/table");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Owner");
    await page.keyboard.press("Tab");
    await page.keyboard.type("Date");
    await expect.poll(task.readBody).toMatch(/## Goals\n\n[-*] \[ \] Tell support\n\n\| Owner\s+\| Date/);
    expect((await task.readBody()).startsWith(untouched)).toBe(true);

    const latest = await json(await request.get(task.documentUrl));
    await json(await request.put(task.documentUrl, {
      data: {
        title: "Brief",
        format: "markdown",
        body: latest.body.replace("Setext title", "Agent title"),
        baseRevisionId: latest.latestRevisionId,
      },
    }));
    await documentText(page).getByText("Last paragraph.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" And more.");
    await expect.poll(task.readBody).toContain("Last paragraph. And more.");
    await expect.poll(task.readBody).toContain("Agent title\n============");
    await expect(documentText(page).getByRole("heading", { name: "Agent title" })).toBeVisible();

    await page.reload();
    await expect(documentText(page).getByRole("heading", { name: "Goals" })).toBeVisible();
    await expect(documentText(page).getByRole("columnheader", { name: "Owner" })).toBeVisible();
  } finally {
    await task.archive();
  }
});

test("suggestions leave the document unchanged until someone accepts them", async ({ page, request }) => {
  const task = await createTask(request, "# Brief\n\nWe tell every customer on Monday.\n\nKeep answers short.");
  try {
    const suggest = (original: string, replacement: string) => request.post(`${task.documentUrl}/annotations`, {
      data: {
        baseRevisionId: task.saved.latestRevisionId,
        baseRevisionNumber: task.saved.latestRevisionNumber,
        kind: "suggestion",
        suggestion: { original, replacement },
      },
    }).then(json);
    await suggest("short", "short and friendly");
    await openDocument(page, task.pagePath);
    await chooseMode(page, "suggesting");
    await selectText(page, "every customer");
    await page.keyboard.type("all paying customers");
    await expect.poll(async () => (await task.readThreads()).length).toBe(2);
    await expect(documentText(page).locator(".document-suggestion-deleted").first()).toBeVisible();
    await selectText(page, "paying");
    await page.keyboard.type("loyal");
    await chooseMode(page, "editing");
    const suggested = (await task.readThreads()).map((thread: { suggestion: { replacement: string } }) => thread.suggestion.replacement);
    expect(suggested).toHaveLength(2);
    expect(suggested).toContainEqual(expect.stringContaining("all loyal"));
    expect(await task.readBody()).toBe(task.saved.body);

    await page.reload();
    await expect(page.getByRole("button", { name: "Accept suggestion" })).toHaveCount(2);
    await page.getByRole("button", { name: "Accept suggestion" }).first().click();
    await expect.poll(task.readBody).toContain("We tell all loyal customers on Monday.");
    await page.getByRole("button", { name: /^(Reject|Withdraw) suggestion$/ }).click();
    await expect(page.getByRole("button", { name: "Accept suggestion" })).toHaveCount(0);
    await expect.poll(async () => (await task.readThreads()).map((thread: { suggestionOutcome: string }) => thread.suggestionOutcome).sort())
      .toEqual(["accepted", expect.stringMatching(/rejected|withdrawn/)]);
    expect(await task.readBody()).toContain("Keep answers short.");
  } finally {
    await task.archive();
  }
});

test("a comment stays with its text and can go to an agent's chat", async ({ page, request }) => {
  const task = await createTask(request, "# Brief\n\nWe tell every customer on Monday.");
  try {
    await openDocument(page, task.pagePath);
    await selectText(page, "every customer");
    await page.getByTestId("document-selection-toolbar").getByRole("button", { name: "Comment", exact: true }).click();
    await page.keyboard.type("Is this right?");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page.getByTestId("document-thread-card").getByText("Is this right?")).toBeVisible();

    await documentText(page).getByText("We tell").click();
    await page.keyboard.press("Home");
    await page.keyboard.type("Soon: ");
    await expect.poll(task.readBody).toContain("Soon: We tell");
    await expect.poll(async () => (await task.readThreads())[0]).toMatchObject({ anchorState: "active", selectedText: "every customer" });

    const editor = await json(await request.post(`/api/companies/${task.issue.companyId}/agents`, {
      data: agentData("Editor", REPLYING_AGENT),
    }));
    await page.reload();
    await selectText(page, "Monday");
    await page.getByTestId("document-selection-toolbar").getByRole("button", { name: "Ask an agent", exact: true }).click();
    const composer = page.getByTestId("document-comment-composer");
    await expect(composer.getByTestId("document-comment-recipient")).toHaveText("To Writer");
    await composer.getByTestId("document-comment-recipient").click();
    await page.getByPlaceholder("Send to…").fill("Editor");
    await page.keyboard.press("Enter");
    await expect(composer.getByTestId("document-comment-recipient")).toHaveText("To Editor");
    await composer.getByRole("textbox").fill("Check this date");
    await page.keyboard.press("ControlOrMeta+Enter");
    const asked = page.getByTestId("document-thread-card").filter({ hasText: "Check this date" });
    await expect(asked.getByTestId("document-question-status")).toHaveAttribute("data-state", "working");
    await expect(asked.getByText(/^Reply generation/)).toBeVisible({ timeout: 30_000 });
    await expect(asked.getByTestId("document-question-status")).toHaveCount(0);
    await asked.click({ position: { x: 20, y: 12 } });
    await expect(asked.getByTestId("document-comment-recipient")).toHaveText("To Editor");

    const chat = await json(await request.get(`/api/companies/${task.issue.companyId}/chats/${editor.id}`));
    const [message] = (await json(await request.get(`/api/issues/${chat.id}/comments`)))
      .filter((comment: { authorUserId: string | null }) => comment.authorUserId);
    expect(message.body).toBe("> Monday\n\nCheck this date");
    expect(message.metadata.pageContext).toMatchObject({
      kind: "document",
      entityTitle: "Brief",
      params: expect.arrayContaining([{ label: "Task", value: task.issue.identifier, mono: true }]),
    });
    expect(await json(await request.get(`/api/issues/${task.issue.id}/comments`))).toEqual([]);

    await documentText(page).getByText("We tell").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Then we rest.");
    await expect.poll(task.readBody).toContain("Then we rest.");
    await page.reload();
    await expect(asked.getByText(/^Reply generation/)).toBeVisible();

    await page.getByTestId("document-comments-toggle").click();
    const panel = page.getByTestId("document-comments-panel");
    await expect(panel.getByText("Is this right?")).toBeVisible();
    await expect(panel.getByText("Check this date").first()).toBeVisible();
    await panel.getByRole("link", { name: "Open chat" }).click();
    await expect(page).toHaveURL(/\/chats\/editor/);
    await expect(page.getByText("Check this date").first()).toBeVisible();
    await expect(page.getByText("Sent from document")).toBeVisible();
  } finally {
    await task.archive();
  }
});

test("a question that was not sent can be sent again, and a comment on the whole document stays in view", async ({ page, request }) => {
  const task = await createTask(request, "# Brief\n\nWe tell every customer on Monday.", REPLYING_AGENT);
  try {
    await openDocument(page, task.pagePath);
    await page.route("**/api/issues/*/comments", (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue());
    await page.getByTestId("document-comments-toggle").click();
    const panel = page.getByTestId("document-comments-panel");
    await panel.getByTestId("document-comment-recipient").click();
    await page.getByPlaceholder("Send to…").fill("Writer");
    await page.keyboard.press("Enter");
    await panel.getByRole("textbox", { name: "Ask Writer" }).fill("Is this complete?");
    await page.keyboard.press("ControlOrMeta+Enter");
    const status = page.getByTestId("document-question-status");
    await expect(status).toHaveAttribute("data-state", "unsent");

    await page.unroute("**/api/issues/*/comments");
    await status.getByRole("button", { name: "Send again" }).click();
    await expect(panel.getByText(/^Reply generation/)).toBeVisible({ timeout: 30_000 });
    await expect(status).toHaveCount(0);

    await page.reload();
    await expect(panel.getByText(/^Reply generation/)).toBeVisible();
    await page.getByTestId("document-comments-toggle").click();
    await expect(page.getByTestId("document-margin-comments").getByText(/^Reply generation/)).toBeVisible();
    const threads = await task.readThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0].comments).toHaveLength(2);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const conversation = page.getByTestId("document-thread-popover");
    await expect(conversation.getByText(/^Reply generation/)).toBeVisible();
    await page.mouse.click(200, 620);
    await expect(conversation).toHaveCount(0);
    await selectText(page, "Monday");
    await page.getByTestId("document-selection-toolbar").getByRole("button", { name: "Ask an agent", exact: true }).click();
    await expect(page.getByTestId("document-comment-composer").getByTestId("document-comment-recipient")).toHaveText("To Writer");
  } finally {
    await task.archive();
  }
});
