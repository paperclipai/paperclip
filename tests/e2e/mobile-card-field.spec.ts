import { expect, test, type APIRequestContext, type APIResponse, type Locator, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true });

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

async function openCard(page: Page, request: APIRequestContext, interaction: Record<string, unknown>) {
  const company = await json(await request.post("/api/companies", { data: { name: `Card field ${Date.now()}` } }));
  const experimental = await json(await request.get("/api/instance/settings/experimental"));
  const preferences = await json(await request.get("/api/workspace-preferences/me"));
  await page.route("**/api/instance/settings/experimental", route => route.fulfill({
    json: { ...experimental, enableAgentChat: true, enableClassicTaskInterface: false },
  }));
  await page.route("**/api/workspace-preferences/me", route => route.fulfill({
    json: { ...preferences, coordinatorWorkspaceEnabled: true },
  }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: {
    title: "Answer a card on a phone", status: "backlog",
  } }));
  const saved = await json(await request.post(`/api/issues/${issue.id}/interactions`, { data: { continuationPolicy: "none", ...interaction } }));
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  await expect(page.getByTestId("task-chat-composer-takeover")).toBeVisible();
  return async () => (await json(await request.get(`/api/issues/${issue.id}/interactions`)))
    .find((row: { id: string }) => row.id === saved.id);
}

/** A phone's keyboard shrinks only the visual viewport. */
const setVisibleHeight = (page: Page, height: number) => page.evaluate(value => {
  Object.defineProperty(window.visualViewport!, "height", { configurable: true, get: () => value });
  window.visualViewport!.dispatchEvent(new Event("resize"));
}, height);
const openKeyboard = (page: Page) => setVisibleHeight(page, 340);
async function expectAboveKeyboard(...parts: Locator[]) {
  for (const part of parts) {
    await expect(part).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => { const box = await part.boundingBox(); return box ? box.y + box.height : Infinity; }).toBeLessThanOrEqual(340);
  }
}

test("a rejection note takes the message box's place and stays above the phone keyboard", async ({ page, request }) => {
  const saved = await openCard(page, request, {
    kind: "request_confirmation", title: "Review the plan",
    payload: {
      version: 1, prompt: "Start the work?", acceptLabel: "Start", rejectLabel: "Request changes", rejectRequiresReason: true,
      detailsMarkdown: "Check the recorded evidence before you decide.",
    },
  });
  const card = page.getByTestId("task-chat-composer-takeover");
  const message = page.getByTestId("task-chat-composer-input");
  const note = card.getByRole("textbox");
  const send = card.getByRole("button", { name: "Request changes", exact: true });
  const back = page.getByRole("button", { name: "Back to message" });
  await expect(back).toBeHidden();

  await send.tap();
  await expect(note).toBeFocused();
  await expect(message).toBeHidden();
  await openKeyboard(page);
  await note.fill("Shorter, please");
  await expectAboveKeyboard(note, send, back);

  await back.tap();
  await expect(message).toBeVisible();
  await expect(message.locator("[contenteditable='true'], textarea").first()).toBeFocused();
  await expect(note).toBeHidden();
  await setVisibleHeight(page, 664);
  await card.getByRole("button", { name: "See more" }).tap();
  await expect(note).toHaveValue("Shorter, please");
  await send.tap();
  await expect.poll(async () => (await saved()).status).toBe("rejected");
  expect((await saved()).result.reason).toBe("Shorter, please");
});

test("Back to message clears a write-in option and keeps its text", async ({ page, request }) => {
  await openCard(page, request, {
    kind: "ask_user_questions", title: "Scope",
    payload: { version: 1, submitLabel: "Send answers", questions: [
      { id: "scope", prompt: "What should it cover?", required: true, selectionMode: "single", options: [
        { id: "all", label: "Everything" }, { id: "inbox", label: "The inbox" }, { id: "tasks", label: "Tasks" },
        { id: "else", label: "Something else", freeText: true },
      ] },
    ] },
  });
  const card = page.getByTestId("task-chat-composer-takeover");
  const message = page.getByTestId("task-chat-composer-input");
  const writeIn = card.getByRole("radio", { name: "Something else" });
  const input = card.locator("[contenteditable='true'], textarea").first();

  await writeIn.tap();
  await openKeyboard(page);
  await input.fill("Only the search page");
  await expectAboveKeyboard(input, card.getByRole("button", { name: "Send answers" }));
  await page.getByRole("button", { name: "Back to message" }).tap();
  await expect(message).toBeVisible();
  await setVisibleHeight(page, 664);
  await card.getByRole("button", { name: "See more" }).tap();
  await expect(writeIn).not.toBeChecked();
  await expect(message).toBeVisible();
  await writeIn.tap();
  await expect(input).toHaveText("Only the search page");
});

test("a written question leaves the message box until it is used", async ({ page, request }) => {
  const saved = await openCard(page, request, {
    kind: "ask_user_questions", title: "Two questions",
    payload: { version: 1, questionSet: { schema: "paperclip.question_set.v1", submitLabel: "Send answers", questions: [
      { id: "why", prompt: "Why now?", required: true, answerMode: "text" },
      { id: "when", prompt: "When?", required: true, answerMode: "single_select", options: [{ id: "week", label: "This week" }, { id: "later", label: "Later" }] },
    ] } },
  });
  const card = page.getByTestId("task-chat-composer-takeover");
  const message = page.getByTestId("task-chat-composer-input");
  const answer = card.locator("[contenteditable='true'], textarea").first();
  await expect(answer).toBeVisible();
  await expect(message).toBeVisible();
  await answer.tap();
  await expect(message).toBeHidden();
  await answer.fill("People asked");
  await card.getByRole("button", { name: "Next", exact: true }).tap();
  await expect(message).toBeVisible();
  await card.getByRole("radio", { name: "This week" }).tap();
  await card.getByRole("button", { name: "Send answers", exact: true }).tap();
  await expect.poll(async () => (await saved()).status).toBe("answered");
});

test("a card shows its whole text field when the keyboard leaves no room for its actions", async ({ page, request }) => {
  await openCard(page, request, {
    kind: "request_item_verdicts", title: "Review two posts",
    payload: { version: 1, prompt: "Review each post.", verdicts: ["approve", "reject"], requireReasonOn: ["reject"], items: [{ id: "one", label: "Launch recap" }, { id: "two", label: "Changelog" }] },
  });
  const card = page.getByTestId("task-chat-composer-takeover");
  await card.getByRole("button", { name: "reject", exact: true }).tap();
  await setVisibleHeight(page, 240);
  await expect(card.getByRole("textbox")).toBeInViewport({ ratio: 1 });
});
