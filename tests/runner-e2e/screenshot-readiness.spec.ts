import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { captureLoadedContinuation, waitForTaskIdentity, waitForTaskChatRendered } from "./continuation-screenshot.js";
import { captureProductScreenshot } from "./product-journeys/product-screenshot.js";

const shell = (busy: boolean, title = "Continuation example") => `
  <main data-testid="task-chat-thread"><div aria-busy="${busy}">
    <div data-testid="issue-detail-header"><h2>${title}</h2></div>
    ${busy ? '<div data-testid="task-chat-history-loading">Loading conversation</div>' : '<p>Saved note is ready</p>'}
  </div></main>`;

test("captures the authenticated task after its layout takes more than two seconds to settle", async ({ page }, testInfo) => {
  const origin = "https://fixture.invalid";
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body: `
    <main id="main-content">Write an answer</main>
    <style>
      main { animation: expand 3s linear both; }
      @keyframes expand { from { width: 100px; } to { width: 500px; } }
    </style>
  ` }));
  await page.goto(`${origin}/RUN/issues/RUN-1`, { waitUntil: "domcontentloaded" });
  const screenshotPath = testInfo.outputPath("question.png");
  await captureProductScreenshot(page, origin, screenshotPath);
  const screenshot = await readFile(screenshotPath);
  expect(screenshot.readUInt32BE(16)).toBe(500);
});

test("captures the pending answer when its font loads after the first capture window", async ({ page }, testInfo) => {
  const origin = "https://fixture.invalid";
  const font = await readFile(new URL("../../ui/public/fonts/InterVariable.woff2", import.meta.url));
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body: `
    <main id="main-content"><p>Reference</p><textarea aria-label="Write an answer"></textarea></main>
    <style>
      @font-face { font-family: Delayed; src: url('/delayed.woff2'); }
      main { font-family: Delayed, sans-serif; }
    </style>
  ` }));
  await page.route(`${origin}/delayed.woff2`, async route => {
    await new Promise(resolve => setTimeout(resolve, 6000));
    await route.fulfill({ contentType: "font/woff2", body: font });
  });
  await page.goto(`${origin}/RUN/issues/RUN-1`, { waitUntil: "domcontentloaded" });
  expect(await page.evaluate(() => document.fonts.check("16px Delayed"))).toBe(false);
  const screenshotPath = testInfo.outputPath("pending-answer.png");
  await captureProductScreenshot(page, origin, screenshotPath);
  const screenshot = await readFile(screenshotPath);
  expect(screenshot.subarray(1, 4).toString()).toBe("PNG");
  expect(await page.evaluate(() => document.fonts.check("16px Delayed"))).toBe(true);
  await page.getByRole("textbox", { name: "Write an answer" }).fill("A saved reference");
  await expect(page.getByRole("textbox")).toHaveValue("A saved reference");
});

test("capture waits through app loading and conversation loading", async ({ page }) => {
  await page.setContent(`<p>App loading</p><script>
    setTimeout(() => document.body.innerHTML = ${JSON.stringify(shell(true))}, 150);
    setTimeout(() => document.body.innerHTML = ${JSON.stringify(shell(false))}, 450);
  </script>`);
  let captured = "";
  await captureLoadedContinuation(page, "Continuation example", async () => {
    captured = await page.locator("body").innerText();
    await page.screenshot();
  }, 3000);
  expect(captured).toContain("Saved note is ready");
  expect(captured).not.toContain("Loading");
});

for (const state of ["app-loader", "history-loader", "wrong-task"] as const) {
  test(`does not capture ${state} as a successful checkpoint`, async ({ page }) => {
    await page.setContent(state === "app-loader" ? "<p>App loading</p>" : shell(state === "history-loader", state === "wrong-task" ? "Unrelated task" : undefined));
    let captures = 0;
    await expect(captureLoadedContinuation(page, "Continuation example", async () => {
      captures++;
    }, 250)).rejects.toThrow();
    expect(captures).toBe(0);
  });
}


test("mutable titles do not change task identity, but wrong routes and identifiers fail", async ({ page }) => {
  await page.route("https://fixture.invalid/**", route => route.fulfill({ contentType: "text/html",
    body: `<nav aria-label="breadcrumb"><span aria-current="page"><span>Renamed task</span><span data-slot="task-title-identifier">RUN-1</span></span></nav>${shell(false, "Renamed task")}` }));
  await page.goto("https://fixture.invalid/RUN/issues/RUN-1");
  await waitForTaskIdentity(page, "/RUN/issues/RUN-1", "RUN-1", 500);
  await waitForTaskChatRendered(page, undefined, 500);
  for (const [route, identifier] of [["/RUN/issues/RUN-2", "RUN-1"], ["/RUN/issues/RUN-1", "RUN-2"], ["/RUN/issues/RUN-1", "RUN"]]) {
    await expect(waitForTaskIdentity(page, route, identifier, 150)).rejects.toThrow();
  }
  await expect(waitForTaskChatRendered(page, "Original task title", 150)).rejects.toThrow();
  // An identifier in the mutable title or outside the breadcrumb is not identity.
  await page.setContent(`<nav aria-label="breadcrumb"><span aria-current="page"><span>RUN-1 renamed task</span><span data-slot="task-title-identifier">RUN-2</span></span></nav><span data-slot="task-title-identifier">RUN-1</span>${shell(false)}`);
  await expect(waitForTaskIdentity(page, "/RUN/issues/RUN-1", "RUN-1", 150)).rejects.toThrow();
});

test("the current task is identifiable before and after its heading enters the bar", async ({ page }) => {
  const route = "/RUN/issues/RUN-1";
  const id = '<span data-slot="task-title-identifier">RUN-1</span>';
  const identity = `<h2>Saved task</h2>${id}`;
  await page.route("https://fixture.invalid/**", route => route.fulfill({ contentType: "text/html", body: "" }));
  await page.goto(`https://fixture.invalid${route}`);
  for (const collapsed of [false, true]) {
    await page.setContent(`
      <nav aria-label="breadcrumb" data-task-header><div aria-current="page" ${collapsed ? "" : "hidden"}>${identity}</div></nav>
      <main data-testid="task-chat-thread"><div aria-busy="false">
        <div data-testid="issue-detail-header" ${collapsed ? "hidden" : ""}>
          <div data-slot="task-detail-metadata">${identity}</div>
        </div>
        <p>Saved message</p>
      </div></main>
    `);
    await waitForTaskIdentity(page, route, "RUN-1", 500);
    await waitForTaskChatRendered(page, "Saved task", 500);
    await expect(waitForTaskChatRendered(page, "Unrelated task", 150)).rejects.toThrow();
  }
});

test("captures a returned chat when fonts settle after ten seconds", async ({ page }, testInfo) => {
  test.setTimeout(25_000);
  const origin = "https://fixture.invalid";
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body: `
    <main id="main-content">Saved reply</main>
    <style>
      @font-face { font-family: Chat; src: url('/chat.woff2'); }
      main { font-family: Chat, sans-serif; }
    </style>
  ` }));
  await page.route(`${origin}/chat.woff2`, async route => {
    await new Promise(resolve => setTimeout(resolve, 11_000));
    await route.fulfill({ path: new URL("../../ui/public/fonts/InterVariable.woff2", import.meta.url).pathname });
  });
  await page.goto(`${origin}/RUN/chats/agent`, { waitUntil: "domcontentloaded" });
  const file = testInfo.outputPath("returned.png");
  await captureProductScreenshot(page, origin, file, Date.now() + 20_000);
  expect(await page.evaluate(() => document.fonts.check("16px Chat"))).toBe(true);
  expect((await readFile(file)).subarray(1, 4).toString()).toBe("PNG");
});
