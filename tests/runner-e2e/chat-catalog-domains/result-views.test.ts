import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import type { ChatCatalogContext } from "../chat-catalog-contract.js";
import { openCompletedTask } from "../completion-update-flow.js";
import { inspectResult } from "./integrator-support.js";
import { libraryArtifact } from "./internal-website-delivery.js";

const executablePath = process.env.PAPERCLIP_RUNNER_E2E_CHROMIUM_EXECUTABLE;
const origin = "http://results.test";
let browser: Browser;
async function serve(bodies: Record<string, string>): Promise<Page> {
  const page = await browser.newPage(); page.setDefaultTimeout(1000);
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body: bodies[new URL(route.request().url()).pathname] ?? "<p>Not found</p>" }));
  return page;
}
/** A task page whose thread opened at its end: the title is hidden in the thread and shown in the bar. */
const scrolledTask = (title: string) => `<header data-task-header><span role="heading" aria-level="2">${title}</span></header>
  <main data-testid="task-chat-thread"><div aria-busy="false"><div data-testid="issue-detail-header"><h2 style="visibility:hidden">${title}</h2></div><p>Done</p></div></main>`;

describe.skipIf(!executablePath && process.env.CI)("views of a delivered result", () => {
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  it("opens a finished task whose title moved into the page bar, and rejects another or a missing task", async () => {
    const page = await serve({ "/COM/issues/COM-1": scrolledTask("Website"), "/COM/issues/COM-2": scrolledTask("Logo") });
    await openCompletedTask(page, `${origin}/COM/issues/COM-1`, "Website", 1000);
    for (const task of ["COM-2", "COM-3"]) await expect(openCompletedTask(page, `${origin}/COM/issues/${task}`, "Website", 200)).rejects.toThrow();
    await page.close();
  });

  it("follows a routine result link through the side panel, and rejects a panel for another task", async () => {
    for (const opened of ["COM-1", "COM-2"]) {
      const page = await serve({ "/COM/issues/COM-1": "<h1>Launch summary</h1>", "/COM/chats/ceo": `<div id="comment-1"><a href="/COM/issues/COM-1">COM-1</a></div><div data-testid="task-chat-composer-input">Send</div><aside></aside>
        <script>document.querySelector("a").onclick = event => { event.preventDefault(); document.querySelector("aside").innerHTML = '<a data-testid="right-task-open-full" href="/COM/issues/${opened}">Open task</a>'; };</script>` });
      await page.goto(`${origin}/COM/chats/ceo`);
      const evidence: unknown[] = [];
      const ctx = { input: { page, api: { baseURL: origin }, evidence: async (_name: string, data: unknown) => { evidence.push(data); } } } as unknown as ChatCatalogContext;
      const inspected = inspectResult(ctx, "/COM/issues/COM-1", "Launch summary", "/COM/issues/COM-1");
      if (opened === "COM-1") {
        await inspected; expect(evidence).toMatchObject([{ url: `${origin}/COM/issues/COM-1`, renderedReplyLink: true }]); expect(page.url()).toBe(`${origin}/COM/chats/ceo`);
      } else { await expect(inspected).rejects.toThrow("the side panel showed COM-2"); expect(evidence).toEqual([]); }
      await page.close();
    }
  }, 60_000);

  it("finds a library file by its full name when the shown name is shortened, and rejects absent or hidden files", async () => {
    const page = await browser.newPage();
    const file = (name: string, shown = name, style = "") => `<span title="${name}" style="display:block;${style}"><span aria-hidden="true" style="visibility:hidden;position:absolute">${name}</span>${shown}</span>`;
    await page.setContent(file("website-v1.html") + file("Shortened headline (v2).html", "Short…(v2).html") + file("hidden.html", "hidden.html", "visibility:hidden"));
    expect(await libraryArtifact(page, "website-v1.html").isVisible()).toBe(true);
    expect(await libraryArtifact(page, "Shortened headline (v2)").isVisible()).toBe(true);
    for (const absent of ["website-v3.html", "Shortened headline", "hidden.html"]) expect(await libraryArtifact(page, absent).isVisible()).toBe(false);
    await page.close();
  });
});
