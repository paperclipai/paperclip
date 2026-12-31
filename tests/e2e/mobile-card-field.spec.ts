import { expect, test, type APIRequestContext, type APIResponse, type Page } from "@playwright/test";
import { answerForm } from "../runner-e2e/answer-field.js";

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

/** Takes away the height that a phone's keyboard covers. */
const openKeyboard = (page: Page) => page.setViewportSize({ width: 390, height: 340 });

test("a rejection note stays reachable above the phone keyboard", async ({ page, request }) => {
  const saved = await openCard(page, request, {
    kind: "request_confirmation", title: "Review the plan",
    payload: {
      version: 1, prompt: "Start the work?", acceptLabel: "Start", rejectLabel: "Request changes", rejectRequiresReason: true,
      detailsMarkdown: "Check the recorded evidence before you decide.",
    },
  });
  const card = page.getByTestId("task-chat-composer-takeover");
  const field = page.getByTestId("task-chat-composer-takeover-field");
  const message = page.getByTestId("task-chat-composer-input");

  await card.getByRole("button", { name: "Request changes", exact: true }).tap();
  const note = field.getByRole("textbox");
  await expect(note).toBeFocused();
  await expect(message).toBeHidden();
  await openKeyboard(page);
  await expect(card.getByTestId("task-chat-composer-takeover-body")).toBeHidden();
  await note.fill("Shorter, please");
  const send = field.getByRole("button", { name: "Request changes", exact: true });
  const back = field.getByRole("button", { name: "Back to message" });
  for (const part of [card, note, send, back]) await expect(part).toBeInViewport({ ratio: 1 });

  await back.tap();
  await expect(message).toBeVisible();
  await expect(field).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 664 });
  await card.getByRole("button", { name: "See more" }).tap();
  await expect(card.getByText("Unsent note: Shorter, please")).toBeVisible();
  await card.getByRole("button", { name: "Request changes", exact: true }).tap();
  await expect(note).toHaveValue("Shorter, please");
  await send.tap();
  await expect.poll(async () => (await saved()).status).toBe("rejected");
  expect((await saved()).result.reason).toBe("Shorter, please");
});

test("a question set moves between its written answers and the message box", async ({ page, request }) => {
  const saved = await openCard(page, request, {
    kind: "ask_user_questions", title: "Three questions",
    payload: { version: 1, submitLabel: "Send answers", questions: [
      { id: "scope", prompt: "What should it cover?", required: true, selectionMode: "single",
        options: [{ id: "all", label: "Everything" }, { id: "else", label: "Something else", freeText: true }] },
      // A lone free-text option is a written answer.
      { id: "why", prompt: "Why now?", required: true, selectionMode: "single",
        options: [{ id: "answer", label: "Answer", freeText: true }] },
      { id: "when", prompt: "When do you need it?", required: true, selectionMode: "single",
        options: [{ id: "week", label: "This week" }, { id: "later", label: "Later" }] },
    ] },
  });
  const card = page.getByTestId("task-chat-composer-takeover");
  const field = page.getByTestId("task-chat-composer-takeover-field");
  const input = field.locator("[contenteditable='true'], textarea").first();
  const writeIn = card.getByRole("radio", { name: "Something else" });

  await writeIn.tap();
  await openKeyboard(page);
  await input.fill("Only the inbox");
  await expect(card.getByText("1 of 3")).toBeVisible();
  await field.getByRole("button", { name: "Next", exact: true }).tap();
  await expect(card.getByText("2 of 3")).toBeVisible();
  await expect(input).toBeFocused();
  await input.fill("People asked");
  await expect(field.getByRole("button", { name: "Next", exact: true })).toBeInViewport({ ratio: 1 });
  await field.getByRole("button", { name: "Next", exact: true }).tap();
  await expect(field).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 664 });
  await expect(page.getByTestId("task-chat-composer-input")).toBeVisible();
  await card.getByRole("radio", { name: "This week" }).tap();
  await card.getByRole("button", { name: "Send answers", exact: true }).tap();
  await expect.poll(async () => (await saved()).status).toBe("answered");
  await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
});

test("an optional written answer can be skipped above the phone keyboard", async ({ page, request }) => {
  const saved = await openCard(page, request, {
    kind: "ask_user_questions", title: "Two questions",
    payload: { version: 1, questionSet: { schema: "paperclip.question_set.v1", submitLabel: "Send answers", questions: [
      { id: "why", prompt: "Why now?", required: true, answerMode: "text" },
      { id: "who", prompt: "Who is it for?", required: false, answerMode: "text" },
    ] } },
  });
  const field = page.getByTestId("task-chat-composer-takeover-field");
  await page.getByTestId("question-text-answer-open").tap();
  await openKeyboard(page);
  // The Runner journeys look for the card and its open field in this one element.
  await expect(answerForm(page)).toBeVisible();
  await expect(answerForm(page).getByTestId("task-chat-composer-takeover-field")).toBeVisible();
  await field.getByRole("textbox").fill("People asked");
  await field.getByRole("button", { name: "Next", exact: true }).tap();
  const actions = ["Back to message", "Skip", "Send answers"].map(name => field.getByRole("button", { name, exact: true }));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 340 });
    for (const action of actions) await expect(action).toBeInViewport({ ratio: 1 });
    expect(await field.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    // A second row would cover the question on a common phone.
    if (width === 390) expect((await actions[0]!.boundingBox())!.y).toBe((await actions[2]!.boundingBox())!.y);
  }
  await actions[1]!.tap();
  await expect.poll(async () => (await saved()).status).toBe("answered");
});
