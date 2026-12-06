import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Locator } from "@playwright/test";

async function read(response: APIResponse) {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(true);
  return response.json();
}

async function send(editor: Locator, text: string) {
  await editor.fill(text);
  await editor.press("Enter");
  await expect(editor).toHaveText("");
  const composer = editor.locator("xpath=ancestor::*[@data-editor-autocomplete-anchor][1]");
  await expect(composer.getByTestId("task-chat-composer-send")).toHaveAttribute("aria-busy", "false");
}

test("recalls sent task comments after reload without saving a preview", async ({ page, request }) => {
  const company = await read(await request.post("/api/companies", { data: { name: "Comment history fixture" } }));
  const issue = await read(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Recall comments" } }));
  const path = `/api/issues/${issue.id}/comments`;
  const comments = () => request.get(path).then(read);
  await read(await request.post(path, { data: { body: "Earlier sent comment" } }));
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const editor = page.getByTestId("task-chat-composer-input").getByRole("textbox", { name: "editable markdown" });
  await expect(editor).toBeVisible();
  await send(editor, "First sent comment");
  await send(editor, "Second sent comment");
  await expect.poll(async () => (await comments()).length).toBe(3);
  await page.reload();
  await expect(editor).toBeVisible();
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Second sent comment");
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("First sent comment");
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Earlier sent comment");
  await editor.press("ArrowDown");
  await expect(editor).toHaveText("First sent comment");
  await editor.press("ArrowDown");
  await expect(editor).toHaveText("Second sent comment");
  await editor.press("ArrowDown");
  await expect(editor).toHaveText("");
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Second sent comment");
  await page.reload();
  await expect(editor).toHaveText("");
  await expect.poll(async () => (await comments()).length).toBe(3);
});

test("task input history reads comments from an existing task and loads the next page on demand", async ({ page, request }) => {
  const company = await read(await request.post("/api/companies", { data: { name: "Paged input history fixture" } }));
  const issue = await read(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Existing task with history" } }));
  const path = `/api/issues/${issue.id}/comments`;
  for (let index = 0; index <= 50; index++) {
    await read(await request.post(path, { data: {
      body: `Saved message ${index}`,
      ...(index > 0 ? { clientRequestId: randomUUID() } : {}),
    } }));
  }
  const pagedReads: (string | null)[] = [];
  page.on("request", event => {
    const url = new URL(event.url());
    if (url.pathname === path && url.searchParams.get("order") === "desc" && url.searchParams.get("limit") === "50") {
      pagedReads.push(url.searchParams.get("after"));
    }
  });
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const editor = page.getByTestId("task-chat-composer-input").getByRole("textbox", { name: "editable markdown" });
  await expect(editor).toBeVisible();
  expect(pagedReads).toEqual([]);
  for (let index = 50; index >= 1; index--) {
    await editor.press("ArrowUp");
    await expect(editor).toHaveText(`Saved message ${index}`);
  }
  expect(pagedReads[0]).toBeNull();
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Saved message 0");
  expect(pagedReads).toEqual([null, expect.any(String)]);
  await editor.press("ArrowDown");
  await expect(editor).toHaveText("Saved message 1");
});

test("task input history preserves line navigation, active drafts, and supports explicit resend", async ({ page, request }) => {
  const company = await read(await request.post("/api/companies", { data: { name: "Keyboard history fixture" } }));
  const issue = await read(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Keyboard history task" } }));
  const rows = () => request.get(`/api/issues/${issue.id}/comments`).then(read);
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const editor = page.getByTestId("task-chat-composer-input").getByRole("textbox", { name: "editable markdown" });
  await expect(editor).toBeVisible();
  await send(editor, "Older prompt");
  await expect.poll(async () => (await rows()).length).toBe(1);
  await editor.fill("First line");
  await editor.press("Shift+Enter");
  await page.keyboard.type("Second line");
  await editor.press("Enter");
  await expect.poll(async () => (await rows()).length).toBe(2);
  await editor.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "ArrowUp", isComposing: true, bubbles: true, cancelable: true,
  })));
  await expect(editor).toHaveText("");
  await editor.press("ArrowUp");
  await expect(editor).toContainText("Second line");
  await editor.evaluate(element => {
    const selection = window.getSelection()!;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let last: Node | null = null;
    while (walker.nextNode()) last = walker.currentNode;
    selection.collapse(last, last!.textContent!.length);
  });
  await editor.press("ArrowUp");
  await expect(editor).toContainText("Second line");
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Older prompt");
  await editor.press("Enter");
  await expect.poll(async () => (await rows()).filter((row: { body: string }) => row.body === "Older prompt").length).toBe(2);
  await editor.fill("Unsent draft");
  await editor.press("ArrowUp");
  await editor.press("Escape");
  await expect(editor).toHaveText("Unsent draft");
  await editor.press("ControlOrMeta+a");
  await editor.press("Backspace");
  await expect(editor).toHaveText("");
  await page.locator('input[type="file"]').last().setInputFiles({
    name: "draft-notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Synthetic draft attachment"),
  });
  const removal = page.getByRole("button", { name: "Remove draft-notes.txt" });
  await expect(removal).toBeVisible();
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("");
  await expect(removal).toBeVisible();
  await removal.click();
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Older prompt");
});

test("task input history keeps native movement across wrapped visual lines", async ({ page, request }) => {
  const company = await read(await request.post("/api/companies", { data: { name: "Pending history fixture" } }));
  const issue = await read(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Pending recall task" } }));
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const editor = page.getByTestId("task-chat-composer-input").getByRole("textbox", { name: "editable markdown" });
  await expect(editor).toBeVisible();
  await send(editor, "First history entry");
  const wrapped = "A single paragraph should keep native caret movement across wrapped lines ".repeat(12).trim();
  await send(editor, wrapped);

  await editor.press("ArrowUp");
  await expect(editor).toHaveText(wrapped);
  await editor.evaluate(element => {
    const paragraph = element.querySelector("p")!;
    const end = document.createRange();
    end.selectNodeContents(paragraph);
    end.collapse(false);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(end);
  });
  await editor.press("ArrowUp");
  await expect(editor).toHaveText(wrapped);
  await editor.press("Escape");
  await expect(editor).toHaveText("");
});


test("task input history reverses while an older page is pending", async ({ page, request }) => {
  const company = await read(await request.post("/api/companies", { data: { name: "Reverse history fixture" } }));
  const issue = await read(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Reverse history task" } }));
  const path = `/api/issues/${issue.id}/comments`;
  for (let index = 0; index <= 54; index++) {
    await read(await request.post(path, { data: { body: `Reverse history ${index}`, clientRequestId: randomUUID() } }));
  }
  let indicateArrival!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>(resolve => { indicateArrival = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === path && url.searchParams.get("order") === "desc" &&
    url.searchParams.get("limit") === "50" && url.searchParams.has("after"), async route => {
    const response = await route.fetch();
    indicateArrival();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });

  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const editor = page.getByTestId("task-chat-composer-input").getByRole("textbox", { name: "editable markdown" });
  await expect(editor).toBeVisible();
  try {
    for (let index = 54; index >= 5; index--) {
      await editor.press("ArrowUp");
      await expect(editor).toHaveText(`Reverse history ${index}`);
    }
    await arrived;
    await editor.press("ArrowUp");
    await expect(editor).toHaveText("Reverse history 5");
    await editor.press("ArrowDown");
    await expect(editor).toHaveText("Reverse history 6");
  } finally {
    release();
  }
  await expect(editor).toHaveText("Reverse history 6");
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Reverse history 5");
  await editor.press("ArrowUp");
  await expect(editor).toHaveText("Reverse history 4");
});

test("task input history displays cached entries without making a request for each key", async ({ page, request }) => {
  const company = await read(await request.post("/api/companies", { data: { name: "Immediate history fixture" } }));
  const issue = await read(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Immediate history task" } }));
  const path = `/api/issues/${issue.id}/comments`;
  for (let index = 0; index <= 15; index++) {
    await read(await request.post(path, { data: { body: `Cached input ${index}`, clientRequestId: randomUUID() } }));
  }
  const queuePath = `/api/issues/${issue.id}/queued-comments`;
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const editor = page.getByTestId("task-chat-composer-input").getByRole("textbox", { name: "editable markdown" });
  await expect(editor).toBeVisible();
  const warmed = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === path && url.searchParams.get("order") === "desc" && url.searchParams.get("limit") === "50";
  });
  await editor.focus();
  await warmed;
  const requests: string[] = [];
  page.on("request", event => {
    const url = new URL(event.url());
    if (url.pathname === queuePath || url.pathname === path || url.pathname.startsWith(path + "/") ||
      (url.pathname === `/api/issues/${issue.id}/activity` && url.searchParams.get("view") === "comment-inputs")) requests.push(url.pathname);
  });
  const steps = [
    ["ArrowUp", "Cached input 15"], ["ArrowUp", "Cached input 14"], ["ArrowUp", "Cached input 13"],
    ["ArrowDown", "Cached input 14"], ["ArrowDown", "Cached input 15"], ["ArrowDown", ""],
    ["ArrowUp", "Cached input 15"], ["Escape", ""],
  ];
  const timings: number[] = [];
  for (const [key, expected] of steps) {
    await editor.evaluate((element, name) => {
      performance.clearMarks("input-history-key");
      performance.clearMarks("input-history-rendered");
      performance.clearMeasures("input-history-preview");
      window.addEventListener("keydown", () => {
        performance.mark("input-history-key");
        const observer = new MutationObserver(() => {
          if (element.textContent !== name) return;
          performance.mark("input-history-rendered");
          performance.measure("input-history-preview", "input-history-key", "input-history-rendered");
          observer.disconnect();
        });
        observer.observe(element, { childList: true, subtree: true, characterData: true });
      }, { once: true, capture: true });
    }, expected);
    await editor.press(key);
    await expect(editor).toHaveText(expected);
    await expect.poll(() => page.evaluate(() => performance.getEntriesByName("input-history-preview").length)).toBe(1);
    timings.push(await page.evaluate(() => performance.getEntriesByName("input-history-preview")[0]!.duration));
  }
  expect(requests).toEqual([]);
  console.log("INPUT HISTORY KEY TO PREVIEW ms", timings.map(value => value.toFixed(1)).join(", "),
    "max", Math.max(...timings).toFixed(1), "comment and queue requests", requests.length);
});
