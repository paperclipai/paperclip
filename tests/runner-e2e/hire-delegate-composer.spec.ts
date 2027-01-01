import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { JourneyError } from "./product-journeys/types.js";
import { sendChatMessage } from "./chat-flow.js";
import { hireHandoffMentions, openSavedHireResult } from "./product-journeys/hire-delegate-flow.js";
import { sendHireHandoffMessage } from "./product-journeys/hire-delegate-composer.js";
import { composerResources as r, startHireComposerFixture } from "./hire-delegate-composer.fixture.js";

test.setTimeout(45_000);
let fixture: Awaited<ReturnType<typeof startHireComposerFixture>>;
test.beforeAll(async () => { fixture = await startHireComposerFixture(); });
test.afterAll(async () => { await fixture?.close(); });
const references = hireHandoffMentions({ companyId: r.companyId, leadId: r.leadId, projectId: r.projectId, campaignId: r.campaignId }, r.agentId,
  { id: r.agentId, companyId: r.companyId, reportsTo: r.leadId, name: `Morgan Reviewer ${r.campaignId}`, icon: "code" },
  { id: r.projectId, companyId: r.companyId, name: `Journey QA hire-delegate-reuse ${r.campaignId}`, color: "#336699" });
const message = (review = false) => `Have the existing ${references.teammate} ${review ? "review the checklist on QA-1 and write a separate saved review" : 'write a concise launch checklist as a saved Paperclip document with the line "Reference: HIREjourney1deadbeef"'}. Create exactly one task in ${references.project}, already assigned to that teammate when it is created. Link the result here.`;
async function open(page: Page, key: string, variant = "valid", mode = "production") {
  const url = new URL("/__hire.html", fixture.url); url.searchParams.set("case", key); url.searchParams.set("variant", variant); url.searchParams.set("mode", mode);
  await page.goto(url.href);
  await expect(page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]')).toBeVisible({ timeout: 30_000 });
}
async function saved(page: Page, key: string) { return (await page.request.get(new URL(`/__saved/${encodeURIComponent(key)}`, fixture.url).href)).json() as Promise<Array<{ id: string; body: string }>>; }

test("raw fill escapes mention syntax in the real production composer", async ({ page }) => {
  await open(page, "raw"); const text = message(); await sendChatMessage(page, text);
  await expect.poll(async () => (await saved(page, "raw")).length).toBe(1);
  const [row] = await saved(page, "raw"); expect(row!.body).not.toBe(text); expect(row!.body).toContain("\\[@");
});
for (const [review, mode] of [[false, "production"], [true, "streamlined"]] as const) {
  test(`normal mention controls preserve the exact ${review ? "review" : "checklist"} body in ${mode} composer`, async ({ page }) => {
    const key = mode; await open(page, key, "valid", mode); const text = message(review);
    let intentSaved = false;
    await sendHireHandoffMessage(page, text, references, Date.now() + 10_000, async () => {
      expect(await saved(page, key)).toEqual([]);
      await expect(page.locator('a[data-mention-kind]')).toHaveCount(2);
      intentSaved = true;
    });
    expect(intentSaved).toBe(true);
    await expect.poll(async () => (await saved(page, key)).length).toBe(1);
    expect(await saved(page, key)).toEqual([{ id: "1", body: text }]);
  });
}

test("reuse completes the exact draft when individual keystrokes are slow", async ({ page }) => {
  const key = "slow-review-typing";
  await open(page, key, "valid", "streamlined");
  await page.locator('[contenteditable="true"]').evaluate(editor => {
    editor.addEventListener("keydown", event => {
      if ((event as KeyboardEvent).key.length !== 1 || editor.querySelectorAll("a[data-mention-kind]").length !== 2) return;
      const busyUntil = performance.now() + 8;
      while (performance.now() < busyUntil) continue;
    });
  });
  page.setDefaultTimeout(1_000);
  const text = `Have the existing ${references.teammate} review the checklist on QA-1 and write a separate saved review. Create exactly one task in ${references.project}, already assigned to that same teammate when it is created. Include the actual checklist in the handoff. Preserve the original checklist and task. Link the completed review here. Do not hire another agent.`;
  await sendHireHandoffMessage(page, text, references, Date.now() + 10_000, async () => {
    expect(await saved(page, key)).toEqual([]);
    await expect(page.locator("a[data-mention-kind]")).toHaveCount(2);
  });
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

test("checklist handoff completes when a batch of plain-text keystrokes would time out", async ({ page }) => {
  const key = "slow-checklist-draft";
  await open(page, key, "valid", "streamlined");
  await page.locator('[contenteditable="true"]').evaluate(editor => {
    editor.addEventListener("keydown", event => {
      if ((event as KeyboardEvent).key.length !== 1) return;
      const busyUntil = performance.now() + 350;
      while (performance.now() < busyUntil) continue;
    });
  });

  page.setDefaultTimeout(5_000);
  const text = message();
  await sendHireHandoffMessage(page, text, references, Date.now() + 15_000, async () => {
    expect(await saved(page, key)).toEqual([]);
    await expect(page.locator("a[data-mention-kind]")).toHaveCount(2);
  });
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

test("handoff waits for the composer when chat history takes more than five seconds to reveal", async ({ page }) => {
  const key = "slow-history";
  await open(page, key, "valid", "streamlined");
  const composer = page.getByTestId("task-chat-composer-input");
  await composer.evaluate(element => {
    element.style.visibility = "hidden";
    window.setTimeout(() => { element.style.visibility = ""; }, 6_000);
  });
  await expect(composer).toBeHidden();

  const text = message();
  await sendHireHandoffMessage(page, text, references, Date.now() + 20_000, async () => {
    expect(await saved(page, key)).toEqual([]);
  });
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

test("handoff preserves the journey deadline while waiting for the editor", async ({ page }, testInfo) => {
  const key = "history-deadline";
  await open(page, key);
  await page.getByTestId("task-chat-composer-input").evaluate(element => {
    element.style.visibility = "hidden";
    window.setTimeout(() => { element.style.visibility = ""; }, 2_000);
  });

  let intentSaved = false;
  const failure = await sendHireHandoffMessage(page, message(), references, Date.now() + 500, async () => {
    intentSaved = true;
  }).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: "journey_operation_failed", retainFailure: expect.any(Function) });
  if (!(failure instanceof JourneyError)) throw failure;
  const directory = testInfo.outputPath("private");
  await failure.retainFailure!(directory);
  expect(JSON.parse(await readFile(`${directory}/hire-handoff-failure.json`, "utf8"))).toEqual({
    operation: "wait-for-editor", cause: "timeout",
  });
  expect(intentSaved).toBe(false);
  expect(await saved(page, key)).toEqual([]);
});

for (const variant of ["wrong-agent", "duplicate", "missing-project"] as const) {
  test(`normal mention controls reject ${variant} without sending`, async ({ page }, testInfo) => {
    await open(page, variant, variant);
    let intentSaved = false;
    const send = sendHireHandoffMessage(page, message(), references, Date.now() + (variant === "missing-project" ? 5_000 : 10_000), async () => { intentSaved = true; });
    if (variant !== "missing-project") await expect(send).rejects.toMatchObject({
      code: variant === "wrong-agent" ? "hire_handoff_mention_mismatch" : "hire_handoff_mention_ambiguous",
    });
    else {
      const error = await send.catch((failure: unknown) => failure);
      expect(error).toMatchObject({ outcome: "failed", code: "journey_operation_failed",
        retainFailure: expect.any(Function) });
      const directory = testInfo.outputPath("private");
      if (!(error instanceof JourneyError)) throw error;
      await error.retainFailure!(directory);
      expect(JSON.parse(await readFile(`${directory}/hire-handoff-failure.json`, "utf8"))).toEqual({
        operation: "select-project-mention", cause: "timeout",
      });
      await expect(page.locator('a[data-mention-kind="agent"]')).toHaveCount(1);
      await expect(page.locator('a[data-mention-kind="project"]')).toHaveCount(0);
    }
    expect(intentSaved).toBe(false);
    expect(await saved(page, variant)).toEqual([]);
  });
}

test("a failed intent save stops submission after valid composer preparation", async ({ page }) => {
  await open(page, "intent-save-failed");
  const failure = new Error("intent_save_failed");
  let attempts = 0;
  await expect(sendHireHandoffMessage(page, message(true), references, Date.now() + 10_000, async () => {
    attempts++;
    throw failure;
  })).rejects.toBe(failure);
  expect(attempts).toBe(1);
  expect(await saved(page, "intent-save-failed")).toEqual([]);
});

test("page loss after intent persistence keeps the intent without replaying Send", async ({ page }) => {
  await open(page, "page-loss-after-intent");
  const intents: string[] = [];
  await expect(sendHireHandoffMessage(page, message(true), references, Date.now() + 10_000, async () => {
    intents.push("review");
    await page.close();
  })).rejects.toMatchObject({ code: "journey_operation_failed" });
  expect(intents).toEqual(["review"]);
  expect(await saved(page, "page-loss-after-intent")).toEqual([]);
});

test("checklist selects the hire when mention options arrive after the query", async ({ page }) => {
  const key = "late-options";
  await open(page, key, key);
  const text = message();
  await sendHireHandoffMessage(page, text, references, Date.now() + 10_000);
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

for (const mode of ["full", "compact", "side panel"]) test(`saved hire result waits for navigation before reloading (${mode})`, async ({ page }) => {
  const compact = mode !== "full";
  const origin = "https://qa.example.test";
  const path = "/QA/issues/QA-2";
  await page.route(origin + "/**", route => route.fulfill({
    contentType: "text/html",
    body: new URL(route.request().url()).pathname === path
      ? `<div data-testid="issue-detail-header" ${compact ? "hidden" : ""}><h2>Saved review</h2></div>
         <nav data-task-header="desktop" ${compact ? "" : "hidden"}><div aria-current="page"><h2>Saved review</h2></div></nav>`
      : mode === "side panel"
        ? `<div id="comment-reply"><a data-side-panel-click href="${path}" onclick="event.preventDefault();
            setTimeout(() => document.querySelector('aside a').setAttribute('href', this.getAttribute('href')), 300)">Review</a></div>
           <aside><a data-testid="right-task-open-full" href="/QA/issues/QA-1">Open task</a></aside>`
        : `<div id="comment-reply"><a href="${path}" onclick="event.preventDefault();
          setTimeout(() => history.pushState({}, '', this.href), 300)">Review</a></div>`,
  }));
  await page.goto(origin + "/QA/chat");
  const comment = { id: "reply", authorAgentId: "lead", companyId: "company", issueId: "chat", createdByRunId: "callback" };
  expect(await openSavedHireResult(page, origin, "QA", [comment], "lead",
    { id: "review", identifier: "QA-2", title: "Saved review" }, Date.now() + 5000,
    { companyId: "company", chatId: "chat", runId: "callback" })).toBe(true);
});

test("handoff sends once when Send becomes temporarily unavailable after the trial click", async ({ page }) => {
  const key = "slow-send";
  await open(page, key, "valid", "streamlined");
  const text = message();
  let intents = 0;
  await sendHireHandoffMessage(page, text, references, Date.now() + 20_000, async () => {
    intents++;
    await page.getByTestId("task-chat-composer-send").evaluate(button => {
      button.style.pointerEvents = "none";
      window.setTimeout(() => { button.style.pointerEvents = ""; }, 6_000);
    });
  });
  expect(intents).toBe(1);
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

test("handoff keeps a committed agent mention when the click times out", async ({ page }) => {
  const key = "slow-mention-click";
  await open(page, key);
  await page.evaluate(() => {
    // The editor commits on pointerdown. Delay acknowledgement past the click budget.
    document.addEventListener("pointerdown", () => {
      const until = performance.now() + 5_200;
      while (performance.now() < until) continue;
    }, { once: true, capture: true });
  });
  const text = message();
  await sendHireHandoffMessage(page, text, references, Date.now() + 20_000);
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

test("handoff waits past five seconds for a mention option under load within the deadline", async ({ page }) => {
  const key = "slow-mention-option";
  await open(page, key, "valid", "streamlined");
  await page.evaluate(() => {
    // Delay the first mention dropdown's visibility past the old 5s per-step cap.
    const observer = new MutationObserver(() => {
      const menu = document.querySelector('[data-testid="mention-autocomplete-menu"]') as HTMLElement | null;
      if (menu && !menu.dataset.delayedOnce) {
        menu.dataset.delayedOnce = "1";
        menu.style.visibility = "hidden";
        window.setTimeout(() => { menu.style.visibility = ""; }, 5_500);
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  const text = message(true);
  await sendHireHandoffMessage(page, text, references, Date.now() + 25_000);
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});

test("reuse waits for a slow project chip before completing the handoff", async ({ page }) => {
  const key = "slow-project-chip";
  await open(page, key);
  await page.addStyleTag({ content: `
    @keyframes revealProject { from { visibility: hidden } to { visibility: visible } }
    a[data-mention-kind="project"] { animation: revealProject 6s steps(1, end) }
  ` });
  const text = message(true);
  await sendHireHandoffMessage(page, text, references, Date.now() + 20_000, async () => {
    await expect(page.locator('a[data-mention-kind="project"]')).toBeVisible();
    expect(await saved(page, key)).toEqual([]);
  });
  await expect.poll(() => saved(page, key)).toEqual([{ id: "1", body: text }]);
});
