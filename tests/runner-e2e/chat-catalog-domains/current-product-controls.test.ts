import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { openSecureKeyField } from "./external-private-browser-steps.js";
import { finishWebhookSetup, replaceWebhookKey } from "./integrator-webhook-private-steps.js";
import { openChatLink } from "./runtime-chat-disabled.js";

const executablePath = process.env.PAPERCLIP_RUNNER_E2E_CHROMIUM_EXECUTABLE;
let browser: Browser;
async function show(html: string): Promise<Page> {
  const page = await browser.newPage(); page.setDefaultTimeout(1500);
  await page.setContent(html);
  return page;
}
const clicks = (page: Page) => page.evaluate(() => (window as unknown as { clicks: string[] }).clicks);

describe.skipIf(!executablePath && process.env.CI)("controls the chat catalog uses in the current product", () => {
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  it("opens Morgan's chat from its row, not from the row's Pin or More actions button", async () => {
    const page = await show(`<script>window.clicks=[]</script><a href="#chat" aria-label="Open chat with Morgan" onclick="clicks.push('chat')">Morgan</a>
      <button aria-label="Pin Morgan" onclick="clicks.push('pin')">p</button><button aria-label="More actions for Morgan" onclick="clicks.push('more')">m</button>
      <a href="#other" aria-label="Open chat with Morgan Lee">Morgan Lee</a>`);
    await openChatLink(page, "Morgan").click();
    expect(await clicks(page)).toEqual(["chat"]);
    await expect(openChatLink(page, "Riley").click()).rejects.toThrow();
    await page.close();
  });

  const webhook = (title: string, finish: string) => `<script>window.clicks=[]</script><button aria-label="Open ${title}" onclick="document.querySelector('[role=dialog]').hidden=false">${title}</button>
    <div role="dialog" hidden><button onclick="clicks.push('replace')">Replace key</button><button onclick="clicks.push('finish')">${finish}</button></div>`;
  it.each([["Webhook", "Finish without testing"], ["Webhook · Test service", "Done"], ["GitHub webhook · Pushes", "Done"]])("replaces the key of %s and finishes with %s", async (title, finish) => {
    const page = await show(webhook(title, finish));
    await replaceWebhookKey(page); await finishWebhookSetup(page);
    expect(await clicks(page)).toEqual(["replace", "finish"]);
    await page.close();
  });
  it("does not accept a routine without a webhook, or one that cannot replace its key", async () => {
    const none = await show(webhook("Daily schedule", "Done")); await expect(replaceWebhookKey(none)).rejects.toThrow(); await none.close();
    const fixed = await show(webhook("Webhook", "Done").replace("Replace key", "Key")); await expect(replaceWebhookKey(fixed)).rejects.toThrow(); await fixed.close();
  });

  const address = (field: string) => `<input type="url" aria-label="MCP server URL"><button onclick="document.querySelector('#next').hidden=false">Continue</button>
    <div id="next" hidden>${field}<button disabled>Check link</button></div>`;
  it("reaches the key field while Check link still waits for a key", async () => {
    const page = await show(address(`<label for="k">App key</label><input id="k" type="password">`));
    const key = await openSecureKeyField(page, "https://tools.example.test/mcp");
    await key.waitFor({ state: "visible" });
    expect(await page.getByLabel("MCP server URL").inputValue()).toBe("https://tools.example.test/mcp");
    await page.close();
  });
  it("does not accept a setup page that never asks for the key", async () => {
    const page = await show(address(""));
    const key = await openSecureKeyField(page, "https://tools.example.test/mcp");
    await expect(key.waitFor({ state: "visible" })).rejects.toThrow();
    await page.close();
  });
});
