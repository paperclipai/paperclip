import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { answerInput, settleOpenedTask, taskRefFromHref } from "./chat-task-navigation.js";

const executablePath = process.env.PAPERCLIP_RUNNER_E2E_CHROMIUM_EXECUTABLE;
const origin = "http://chat.test";
const task = { id: "11111111-1111-4111-8111-111111111111", identifier: "COM-1" };
let browser: Browser;

/** A chat whose task link opens the side panel, as the product does, or navigates. */
async function chat(opens: "panel" | "document" | "wrong-document" | "page" | "wrong-panel" | "nothing"): Promise<Page> {
  const page = await browser.newPage();
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body: route.request().url().includes("/issues/")
    ? "<h1>Website task</h1>"
    : `<a id="reply" href="/COM/issues/COM-1">Website task</a><aside></aside><script>
        document.querySelector("#reply").onclick = event => {
          if (${JSON.stringify(opens)} === "page") return;
          event.preventDefault();
          const opens = ${JSON.stringify(opens)};
          const ref = { panel: "COM-1", document: "COM-1", "wrong-panel": "COM-10", "wrong-document": "COM-10" }[opens];
          const link = opens.endsWith("document") ? '<a href="/COM/issues/' + ref + '">Open source task <svg aria-hidden="true"></svg></a>'
            : '<a data-testid="right-task-open-full" href="/COM/issues/' + ref + '">Open task</a>';
          if (ref) setTimeout(() => { document.querySelector("aside").innerHTML =
            '<div data-right-task-panel="true">' + link + '<h1>Website task</h1></div>'; }, 50);
        };</script>` }));
  await page.goto(`${origin}/COM/chats/ceo`);
  await page.locator("#reply").click();
  return page;
}

describe("chat task link reference", () => {
  it("reads only the task part of an address", () => {
    expect(taskRefFromHref("/COM/issues/COM-1#comment-2", origin)).toBe("COM-1");
    expect(taskRefFromHref("/COM/projects/launch", origin)).toBeUndefined();
  });
});

describe.skipIf(!executablePath && process.env.CI)("following a chat task link", () => {
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  it.each(["panel", "document", "page"] as const)("reaches the full task when the link opens a %s", async opens => {
    const page = await chat(opens);
    await settleOpenedTask(page, task, { timeout: 5000 });
    expect(page.url()).toBe(`${origin}/COM/issues/COM-1`);
    await page.close();
  });
  it("waits for the side panel to give way to the page", async () => {
    const page = await browser.newPage();
    await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body:
      `<aside><a data-testid="right-task-open-full" href="/COM/issues/COM-1">Open task</a><button>More</button></aside><script>
        document.querySelector("a").onclick = event => { event.preventDefault(); history.pushState({}, "", "/COM/issues/COM-1");
          setTimeout(() => { document.body.innerHTML = "<h1>Website task</h1>"; }, 300); };</script>` }));
    await page.goto(`${origin}/COM/chats/ceo`);
    await settleOpenedTask(page, task, { timeout: 5000 });
    expect(await page.getByRole("button", { name: "More" }).count()).toBe(0);
    await page.close();
  });
  it.each([["wrong-panel", "COM-10"], ["wrong-document", "COM-10"], ["nothing", "no task"]] as const)("rejects a link that opens %s, even with the same title", async (opens, shown) => {
    const page = await chat(opens);
    await expect(settleOpenedTask(page, task, { timeout: 700 })).rejects.toThrow(`did not open COM-1; the side panel showed ${shown}`);
    expect(page.url()).toBe(`${origin}/COM/chats/ceo`);
    await page.close();
  });
  // fix4 (necessary-question): a question with a length limit shows a plain text box that carries the test id itself.
  it.each([
    ["plain text box", '<textarea data-testid="answer"></textarea>'],
    ["wrapped text box", '<div data-testid="answer"><textarea></textarea></div>'],
    ["rich editor", '<div data-testid="answer"><div contenteditable="true"></div></div>'],
  ])("finds the input of a question shown as a %s", async (_name, html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<textarea id="message"></textarea>${html}`);
      await answerInput(page.getByTestId("answer")).fill("Quillmere", { timeout: 2_000 });
      expect(await page.locator("#message").inputValue()).toBe("");
      expect(await page.getByTestId("answer").evaluate(node => (node.querySelector("textarea") ?? node as HTMLTextAreaElement).value ?? node.textContent)).toBe("Quillmere");
    } finally { await page.close(); }
  });
});
