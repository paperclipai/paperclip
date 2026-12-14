import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("a cross-company side conversation refreshes newly created and resolved requests", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const current = await read(await request.post("/api/companies", { data: { name: "Current conversation company" } }));
  const other = await read(await request.post("/api/companies", { data: { name: "Related conversation company" } }));
  const create = (companyId: string, title: string) =>
    request.post(`/api/companies/${companyId}/issues`, { data: { title } }).then(read);
  const main = await create(current.id, "Main task");
  const source = await create(other.id, "Related requests");
  const mainPath = `/${current.issuePrefix}/issues/${main.identifier}`;
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open related requests](/${other.issuePrefix}/issues/${source.identifier})`,
  } }));
  await page.goto(mainPath);
  const endpoint = `/api/issues/${source.id}/interactions`;
  const initial = page.waitForResponse(response =>
    response.request().method() === "GET" && new URL(response.url()).pathname === endpoint);
  await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related requests" }).first().click();
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  await expect(side).toBeVisible();
  expect(await (await initial).json()).toEqual([]);
  const card = await read(await request.post(endpoint, { data: {
    kind: "request_confirmation",
    title: "Confirm a later request",
    continuationPolicy: "none",
    payload: { version: 1, prompt: "Is the task ready?", acceptLabel: "Accept later request" },
  } }));
  const pending = side.getByRole("button", { name: "Open request: Confirm a later request" });
  await expect(pending).toBeVisible({ timeout: 12_000 });
  await pending.click();
  const accept = side.getByRole("button", { name: "Accept later request", exact: true });
  await expect(accept).toBeVisible();
  await read(await request.post(`${endpoint}/${card.id}/accept`, { data: {} }));
  await expect(accept).toBeHidden({ timeout: 12_000 });
  await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
});

test("a side conversation submits the native swarm command to the related task", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Side command company" } }));
  const create = (title: string) => request.post(`/api/companies/${company.id}/issues`, { data: { title } }).then(read);
  const main = await create("Main task");
  const source = await create("Related task");
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open related task](/${company.issuePrefix}/issues/${source.identifier})`,
  } }));
  await page.goto(`/${company.issuePrefix}/issues/${main.identifier}`);
  await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related task" }).first().click();
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  const routePath = `/api/issues/${source.id}/comments`;
  await page.route(`**${routePath}`, route => route.request().method() === "POST"
    ? route.fulfill({ status: 409, json: { error: "The test held the command before dispatch." } })
    : route.continue());
  const sent = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === routePath);
  await side.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]').fill("/swarm Compare the sample reports");
  await side.getByTestId("task-chat-composer-send").click();
  expect((await sent).postDataJSON()).toMatchObject({ body: "Compare the sample reports", nativeCommand: "swarm" });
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
    if (mobile) {
      await page.keyboard.press("Escape");
      await expect(side).toBeHidden();
      await page.getByRole("button", { name: "Properties", exact: true }).first().click();
      await expect(side).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(side).toBeHidden();
    }
    await expect(composer).toContainText("Keep this draft in the main conversation");
    await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related task" }).first().click({ timeout: 10_000 });
    await expect(side).toBeVisible();
    await expect(page.getByRole("region", { name: `Conversation ${source.identifier}` })).toHaveCount(1);
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
  });
}

test("the side conversation loads bounded history and opens files for the source task", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Related file scope" } }));
  const create = (title: string) => request.post(`/api/companies/${company.id}/issues`, { data: { title } }).then(read);
  const main = await create("Main task");
  const source = await create("Related task");
  const mainPath = `/${company.issuePrefix}/issues/${main.identifier}`;
  const sourcePath = `/${company.issuePrefix}/issues/${source.identifier}`;
  const post = (id: string, body: string) => request.post(`/api/issues/${id}/comments`, { data: { body } }).then(read);
  for (let i = 0; i < 8; i++) await post(source.id, `Historical entry ${i}`);
  await post(source.id, "[Read related notes](workspace-file:?path=src%2Freadme.md&workspace=execution)");
  await post(main.id, `[Open related task](${sourcePath})`);

  const settings = await read(await request.get("/api/instance/settings/experimental"));
  await page.route("**/api/instance/settings/experimental", route =>
    route.fulfill({ json: { ...settings, enableExperimentalFileViewer: true } }));
  const requests: URL[] = [];
  page.on("request", request => { requests.push(new URL(request.url())); });
  await page.goto(mainPath);
  await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related task" }).first().click({ timeout: 10_000 });
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  const file = side.getByRole("button", { name: "Open src/readme.md in the file viewer" });
  await expect(file).toHaveAttribute("href", new RegExp(`^${sourcePath}\\?`));
  await expect(side.getByText("Historical entry 1", { exact: true })).toHaveCount(0);
  const sourceRefs = [source.id, source.identifier];
  const sourceRequested = (path: string) =>
    requests.some(url => sourceRefs.some(ref => url.pathname === `/api/issues/${ref}/${path}`));
  expect(sourceRequested("recent-comments") || sourceRequested("chat-bootstrap")).toBe(true);
  expect(sourceRequested("comments")).toBe(false);

  const historyRoute = new RegExp(`/api/issues/${source.id}/comments\\?`);
  await page.route(historyRoute, route => route.fulfill({
    status: 409,
    json: { error: "Earlier messages are temporarily unavailable." },
  }));
  await side.getByRole("button", { name: "Load earlier messages" }).click();
  const historyAlert = side.getByRole("alert").filter({ hasText: "Earlier messages are temporarily unavailable." });
  await expect(historyAlert).toBeVisible();
  await expect(file).toBeVisible();
  await page.unroute(historyRoute);
  await side.getByRole("button", { name: "Retry earlier messages" }).click();
  await expect(side.getByText("Historical entry 1", { exact: true })).toBeAttached();
  await expect(historyAlert).toHaveCount(0);
  const resolve = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/file-resources/resolve"));
  await file.click();
  expect(new URL((await resolve).url()).pathname).toBe(`/api/issues/${source.id}/file-resources/resolve`);
  await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
});

test("a side conversation can retry loading a linked message outside its recent window", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Linked message retry" } }));
  const create = (title: string) => request.post(`/api/companies/${company.id}/issues`, {
    data: { title, description: "The task description contains the initial instruction." },
  }).then(read);
  const main = await create("Main task");
  const source = await create("Related task");
  const post = (id: string, body: string) => request.post(`/api/issues/${id}/comments`, { data: { body } }).then(read);
  const linked = await post(source.id, "Linked historical message.");
  for (let index = 0; index < 4; index++) await post(source.id, `Newer message ${index}`);
  await post(source.id, "Recent message stays visible.");
  const anchor = `comment-${linked.id}`;
  await post(main.id, `[Open linked message](/${company.issuePrefix}/issues/${source.identifier}#${anchor})`);

  const sourceEndpoint = `/api/issues/${source.id}`;
  const recent = await read(await request.get(`${sourceEndpoint}/recent-comments`));
  expect(recent.comments).not.toContainEqual(expect.objectContaining({ id: linked.id }));
  const linkedEndpoint = (url: URL) => url.pathname === `${sourceEndpoint}/comments/${linked.id}`;
  await page.route(linkedEndpoint, route => route.fulfill({
    status: 409,
    json: { error: "The linked message is temporarily unavailable." },
  }));

  await page.goto(`/${company.issuePrefix}/issues/${main.identifier}`);
  const failedRead = page.waitForResponse(response => linkedEndpoint(new URL(response.url())) && response.status() === 409);
  await page.locator(`a[href$="#${anchor}"]`).filter({ hasText: "Open linked message" }).first().click();
  await failedRead;
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  const alert = side.getByRole("alert").filter({ hasText: "The linked message is temporarily unavailable." });
  await expect(alert).toBeVisible({ timeout: 12_000 });
  await expect(side.getByText("Recent message stays visible.", { exact: true })).toBeVisible();
  await expect(side.getByText("Linked historical message.", { exact: true })).toHaveCount(0);

  await page.unroute(linkedEndpoint);
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(side.getByText("Linked historical message.", { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
});

test("a related folder and its files stay in the sidebar and use the source workspace", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Related folder scope" } }));
  const directory = await mkdtemp(join(tmpdir(), "related-workspace-"));
  try {
    await mkdir(join(directory, "notes"));
    await writeFile(join(directory, "notes", "readme.md"), "# Source workspace content");
    await writeFile(join(directory, "notes", "trace.txt"), "First line\nSecond line\nThird line");
    const project = await read(await request.post(`/api/companies/${company.id}/projects`, { data: {
      name: "Related project",
      workspace: { name: "Related workspace", sourceType: "non_git_path", cwd: directory, isPrimary: true },
    } }));
    const create = (title: string, projectId?: string) =>
      request.post(`/api/companies/${company.id}/issues`, { data: { title, projectId } }).then(read);
    const main = await create("Main task");
    const source = await create("Related task", project.id);
    const mainPath = `/${company.issuePrefix}/issues/${main.identifier}`;
    const sourcePath = `/${company.issuePrefix}/issues/${source.identifier}`;
    const post = (id: string, body: string) => request.post(`/api/issues/${id}/comments`, { data: { body } }).then(read);
    await post(main.id, `[Open related task](${sourcePath})`);
    await post(source.id, "[Browse notes](workspace-file:?path=notes&kind=directory&workspace=project)");
    await post(source.id, "[Open line one](workspace-file:?path=notes%2Ftrace.txt&workspace=project&line=1)\n\n" +
      "[Open line three](workspace-file:?path=notes%2Ftrace.txt&workspace=project&line=3)");
    const settings = await read(await request.get("/api/instance/settings/experimental"));
    await page.route("**/api/instance/settings/experimental", route =>
      route.fulfill({ json: { ...settings, enableExperimentalFileViewer: true } }));
    await page.goto(mainPath);
    await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related task" }).first().click({ timeout: 10_000 });
    const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
    const listing = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith("/file-resources/list") && url.searchParams.get("path") === "notes";
    });
    await side.getByRole("button", { name: "Open notes in the workspace browser" }).click();
    const response = await listing;
    expect(new URL(response.url()).pathname).toBe(`/api/issues/${source.id}/file-resources/list`);
    expect(new URL(response.url()).searchParams.get("workspace")).toBe("project");
    expect(response.ok()).toBe(true);
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
    await page.getByText("readme.md", { exact: true }).click();
    await expect(page.getByRole("heading", { name: "Source workspace content", exact: true })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
    await page.locator(`[id="side-panel-tab-files:${source.id}"]`).click();
    await expect(page.getByText("readme.md", { exact: true }).last()).toBeVisible();
    const conversationTab = page.locator(`[id="side-panel-tab-conversation:${source.id}"]`);
    await conversationTab.click();
    await side.getByText("Open line one", { exact: true }).click();
    await expect(page.locator('[data-line-selected="true"][data-line-number="1"]')).toBeVisible();
    await conversationTab.click();
    await side.getByText("Open line three", { exact: true }).click();
    await expect(page.locator('[data-line-selected="true"][data-line-number="3"]')).toBeVisible();
    await expect(page.getByRole("tab", { name: "notes/trace.txt", exact: true })).toHaveCount(1);
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("skipping an item review records the outcome on the related task", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Related review" } }));
  const create = (title: string) => request.post(`/api/companies/${company.id}/issues`, { data: { title } }).then(read);
  const main = await create("Main task");
  const source = await create("Review task");
  const card = await read(await request.post(`/api/issues/${source.id}/interactions`, { data: {
    kind: "request_item_verdicts",
    title: "Review related item",
    continuationPolicy: "none",
    payload: { version: 1, prompt: "Review the item", items: [{ id: "sample", label: "Sample item" }] },
  } }));
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open related review](/${company.issuePrefix}/issues/${source.identifier}#interaction-${card.id})`,
  } }));
  await page.goto(`/${company.issuePrefix}/issues/${main.identifier}`);
  await page.locator(`a[href$="#interaction-${card.id}"]`).filter({ hasText: "Open related review" }).first().click({ timeout: 10_000 });
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  await side.getByRole("button", { name: "Skip", exact: true }).click();
  await expect.poll(async () => {
    const cards = await read(await request.get(`/api/issues/${source.id}/interactions`));
    const saved = cards.find((row: { id: string }) => row.id === card.id);
    return [saved?.status, saved?.result?.outcome];
  }).toEqual(["cancelled", "skipped"]);
});

test("the related conversation follows a live source run", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Related live run" } }));
  const create = (title: string) => request.post(`/api/companies/${company.id}/issues`, { data: { title, status: "todo" } }).then(read);
  const main = await create("Main task");
  const source = await create("Live task");
  const agent = await read(await request.post(`/api/companies/${company.id}/agents`, { data: {
    name: "Process worker",
    adapterType: "process",
    adapterConfig: { command: process.execPath, args: ["-e", "require(\"node:net\").createServer().listen(0, \"localhost\")"], timeoutSec: 30 },
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
  } }));
  await read(await request.patch(`/api/issues/${source.id}`, { data: { assigneeAgentId: agent.id } }));
  await read(await request.patch(`/api/agents/${agent.id}`, { data: {
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
  } }));
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open live task](/${company.issuePrefix}/issues/${source.identifier})`,
  } }));
  const run = await read(await request.post(`/api/agents/${agent.id}/wakeup`, { data: {
    source: "on_demand", reason: "manual", payload: { issueId: source.id, taskId: source.id },
  } }));
  try {
    await page.goto(`/${company.issuePrefix}/issues/${main.identifier}`);
    await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open live task" }).first().click({ timeout: 10_000 });
    const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
    await expect(side.getByTestId("task-chat-live-run-pill")).toBeVisible({ timeout: 12_000 });
  } finally {
    if (run?.id) await request.post(`/api/heartbeat-runs/${run.id}/cancel`);
  }
});

test("dismissing a related question saves the dismissal on the source task", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = await read(await request.post("/api/companies", { data: { name: "Related question dismissal" } }));
  const create = (title: string) => request.post(`/api/companies/${company.id}/issues`, { data: { title } }).then(read);
  const main = await create("Main task");
  const source = await create("Question task");
  const card = await read(await request.post(`/api/issues/${source.id}/interactions`, { data: {
    kind: "ask_user_questions",
    title: "Related question",
    continuationPolicy: "none",
    payload: { version: 1, questions: [{ id: "question", prompt: "Choose a result", required: true,
      selectionMode: "single", options: [{ id: "one", label: "First result" }, { id: "two", label: "Second result" }] }] },
  } }));
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open related question](/${company.issuePrefix}/issues/${source.identifier}#interaction-${card.id})`,
  } }));
  await page.goto(`/${company.issuePrefix}/issues/${main.identifier}`);
  await page.locator(`a[href$="#interaction-${card.id}"]`).filter({ hasText: "Open related question" }).first().click({ timeout: 10_000 });
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  await side.getByRole("button", { name: "Dismiss Related question", exact: true }).click({ timeout: 10_000 });
  await expect.poll(async () => {
    const cards = await read(await request.get(`/api/issues/${source.id}/interactions`));
    const saved = cards.find((row: { id: string }) => row.id === card.id);
    return [saved?.status, Boolean(saved?.dismissedAt)];
  }).toEqual(["pending", true]);
});

test("a source access denial hides previously loaded side conversation content", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const company = (name: string) => request.post("/api/companies", { data: { name } }).then(read);
  const [mainCompany, sourceCompany] = await Promise.all([company("Access main"), company("Access source")]);
  const create = (companyId: string, title: string) =>
    request.post(`/api/companies/${companyId}/issues`, { data: { title } }).then(read);
  const main = await create(mainCompany.id, "Main task");
  const source = await create(sourceCompany.id, "Related task");
  await read(await request.post(`/api/issues/${source.id}/comments`, { data: { body: "Previously visible source message" } }));
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open related task](/${sourceCompany.issuePrefix}/issues/${source.identifier})`,
  } }));
  await page.goto(`/${mainCompany.issuePrefix}/issues/${main.identifier}`);
  await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related task" }).first().click({ timeout: 10_000 });
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  await expect(side.getByText("Previously visible source message", { exact: true })).toBeVisible();
  await page.route(`**/api/issues/${source.id}/recent-comments`, route => route.fulfill({
    status: 403, json: { error: "Forbidden" },
  }));
  await expect(page.getByRole("region", { name: "Task conversation" }).getByRole("alert")).toBeVisible({ timeout: 12_000 });
  await expect(page.getByText("Previously visible source message", { exact: true })).toHaveCount(0);
});

for (const scope of ["leaf", "subtree", "inherited"] as const) {
  test(`a side conversation uses the shared pause takeover for a ${scope} hold`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const inherited = scope === "inherited";
    const mainCompany = await read(await request.post("/api/companies", { data: { name: "Open tasks" } }));
    const sourceCompany = inherited
      ? await read(await request.post("/api/companies", { data: { name: "Paused tasks" } }))
      : mainCompany;
    const main = await read(await request.post(`/api/companies/${mainCompany.id}/issues`, { data: { title: "Main task" } }));
    const root = await read(await request.post(`/api/companies/${sourceCompany.id}/issues`, { data: { title: "Pause owner" } }));
    const child = scope !== "leaf"
      ? await read(await request.post(`/api/companies/${sourceCompany.id}/issues`, { data: { title: "Paused child", parentId: root.id } }))
      : null;
    const source = inherited ? child : root;
    const mainPath = `/${mainCompany.issuePrefix}/issues/${main.identifier}`;
    const sourcePath = `/${sourceCompany.issuePrefix}/issues/${source.identifier}`;
    await read(await request.post(`/api/issues/${source.id}/comments`, { data: { body: "A message before the pause." } }));
    await read(await request.post(`/api/issues/${main.id}/comments`, { data: { body: `[Open paused conversation](${sourcePath})` } }));
    const pause = () => request.post(`/api/issues/${root.id}/tree-holds`, { data: { mode: "pause" } }).then(read);
    const initialHold = scope !== "subtree" ? (await pause()).hold : null;
    await page.goto(mainPath);
    await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open paused conversation" }).first().click();
    const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
    await expect(side.getByText("A message before the pause.")).toBeVisible();
    if (scope === "subtree") {
      await expect(side.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]')).toBeVisible();
      await pause();
    }
    const takeover = side.getByTestId("paused-composer-takeover");
    await expect(takeover).toBeVisible();
    await expect(takeover.getByRole("heading")).toHaveText(inherited ? "Subtree is paused." : "Task is paused.");
    await expect(side.getByTestId("task-chat-composer-input")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
    if (inherited) {
      await expect(takeover.getByRole("link", { name: "Resume subtree" })).toHaveAttribute(
        "href", `/${sourceCompany.issuePrefix}/issues/${root.id}`,
      );
      await read(await request.post(`/api/issues/${root.id}/tree-holds/${initialHold.id}/release`, { data: {} }));
      await expect(side.getByTestId("task-chat-composer-input")).toBeVisible({ timeout: 12_000 });
      await expect(takeover).toHaveCount(0);
    } else {
      await expect(takeover.getByText("Open the task to review and resume work.")).toBeVisible();
      await takeover.getByRole("link", { name: "Open task to resume" }).click();
      await expect(page).toHaveURL(new RegExp(`${sourcePath}$`));
      await expect(page.getByTestId("paused-composer-takeover").getByRole("button", {
        name: scope === "subtree" ? "Resume subtree" : "Resume task", exact: true,
      })).toBeVisible();
    }
  });
}

test("a side conversation preserves messages, drafts, and an open request when refresh fails", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const current = await read(await request.post("/api/companies", { data: { name: "Current requests" } }));
  const other = await read(await request.post("/api/companies", { data: { name: "Related requests" } }));
  const main = await read(await request.post(`/api/companies/${current.id}/issues`, { data: { title: "Current task" } }));
  const source = await read(await request.post(`/api/companies/${other.id}/issues`, { data: { title: "Related task" } }));
  const mainPath = `/${current.issuePrefix}/issues/${main.identifier}`;
  const sourceEndpoint = `/api/issues/${source.id}`;
  await read(await request.post(`${sourceEndpoint}/comments`, { data: { body: "Previously loaded message." } }));
  await read(await request.post(`${sourceEndpoint}/interactions`, { data: {
    kind: "request_confirmation",
    title: "Confirm a change",
    continuationPolicy: "none",
    payload: { version: 1, prompt: "Is the change ready?", rejectLabel: "Request a revision", rejectRequiresReason: true },
  } }));
  await read(await request.post(`/api/issues/${main.id}/comments`, { data: {
    body: `[Open related request](/${other.issuePrefix}/issues/${source.identifier})`,
  } }));
  await page.goto(mainPath);
  await page.locator(`a[href$="/issues/${source.identifier}"]`).filter({ hasText: "Open related request" }).first().click();
  const side = page.getByRole("region", { name: `Conversation ${source.identifier}` });
  const editor = side.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
  await editor.fill("Keep the draft here");
  await side.getByRole("button", { name: "Open request: Confirm a change" }).click();
  await side.getByRole("button", { name: "Request a revision", exact: true }).click();
  const note = side.getByPlaceholder("Add a short note");
  await note.fill("Keep the request form here");

  let failingEndpoint: string | null = null;
  let status = 500;
  await page.route(url => url.pathname === `${sourceEndpoint}/recent-comments` || url.pathname === `${sourceEndpoint}/interactions`, route => {
    return route.request().method() === "GET" && new URL(route.request().url()).pathname === failingEndpoint
      ? route.fulfill({ status, json: { error: "Request unavailable" } })
      : route.continue();
  });
  const retry = side.getByRole("button", { name: "Retry", exact: true });
  for (const resource of ["recent-comments", "interactions"]) {
    failingEndpoint = `${sourceEndpoint}/${resource}`;
    await expect(retry).toBeVisible({ timeout: 20_000 });
    await expect(side.getByText("Previously loaded message.")).toBeVisible();
    await expect(editor).toHaveText("Keep the draft here");
    await expect(note).toHaveValue("Keep the request form here");
    const recoveredEndpoint = failingEndpoint;
    const recovered = page.waitForResponse(response =>
      new URL(response.url()).pathname === recoveredEndpoint && response.status() === 200);
    failingEndpoint = null;
    await retry.click();
    await recovered;
    await expect(retry).toHaveCount(0);
    await expect(note).toHaveValue("Keep the request form here");
  }

  status = 403;
  failingEndpoint = `${sourceEndpoint}/interactions`;
  const denied = page.getByRole("region", { name: "Task conversation" });
  await expect(denied.getByRole("alert")).toBeVisible({ timeout: 12_000 });
  await expect(page.getByText("Previously loaded message.")).toHaveCount(0);
  await expect(note).toHaveCount(0);
  const deniedRetry = denied.getByRole("button", { name: "Retry", exact: true });
  status = 500;
  let retryFailures = 0;
  const failedRetry = page.waitForResponse(response => {
    if (new URL(response.url()).pathname !== failingEndpoint || response.status() !== 500) return false;
    retryFailures += 1;
    return retryFailures === 3;
  });
  await deniedRetry.click();
  await failedRetry;
  await expect(deniedRetry).toBeEnabled({ timeout: 12_000 });
  await expect(page.getByText("Previously loaded message.")).toHaveCount(0);
  await expect(note).toHaveCount(0);
  failingEndpoint = null;
  await deniedRetry.click();
  await expect(side.getByText("Previously loaded message.")).toBeVisible();
  await expect(side.getByRole("alert")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${mainPath}$`));
});
