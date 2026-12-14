import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "@playwright/test";

for (const mobile of [false, true]) {
  test(`task plugin views open and focus in the ${mobile ? "drawer" : "side panel"}`, async ({ page, request }) => {
    const layout = mobile ? "mobile" : "desktop";
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    const companyResponse = await request.post("/api/companies", { data: { name: "Plugin panel fixture" } });
    expect(companyResponse.ok()).toBe(true);
    const company = await companyResponse.json();
    const issueResponse = await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Root task fixture", status: "todo" } });
    expect(issueResponse.ok()).toBe(true);
    const issue = await issueResponse.json();

    const packagePath = await mkdtemp(join(tmpdir(), "task-view-"));
    let pluginId: string | undefined;
    try {
      await mkdir(join(packagePath, "ui"));
      await writeFile(join(packagePath, "package.json"), JSON.stringify({
        name: `${layout}-task-view-fixture`, version: "1.0.0",
        paperclipPlugin: { manifest: "./manifest.cjs", worker: "./worker.cjs" },
      }));
      const manifest = {
        id: `example.${layout}-task-view`, apiVersion: 1, version: "1.0.0", displayName: "Fixture",
        description: "Task view regression fixture", author: "Paperclip test",
        categories: ["automation"], capabilities: ["ui.detailTab.register"],
        entrypoints: { worker: "./worker.cjs", ui: "./ui" },
        ui: { slots: [
          { type: "taskDetailView", id: "cards", displayName: "Cards", entityTypes: ["issue"], exportName: "Cards" },
          { type: "detailTab", id: "operation", displayName: "Operation", entityTypes: ["issue"], exportName: "Operation" },
          { type: "detailTab", id: "web-operation", displayName: "Web operation", entityTypes: ["issue"], exportName: "WebOperation" },
        ] },
      };
      await writeFile(join(packagePath, "manifest.cjs"), "module.exports = " + JSON.stringify(manifest));
      await writeFile(join(packagePath, "worker.cjs"), `
        const readline = require("node:readline");
        readline.createInterface({ input: process.stdin }).on("line", line => {
          const { id, method } = JSON.parse(line);
          if (id == null) return;
          const result = method === "initialize" ? { ok: true, supportedMethods: [] } : { status: "ok" };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + String.fromCharCode(10));
        });
      `);
      await writeFile(join(packagePath, "ui", "index.js"), `
        import React from "react";
        const h = React.createElement;
        export function Cards({ openTaskPluginView }) {
          return h("div", { "data-testid": "${layout}-plugin-cards" }, ...["first", "second", "missing", "web"].map(viewKey =>
            h("button", { key: viewKey, onClick: event => {
              const slotId = viewKey === "missing" ? "missing" : viewKey === "web" ? "web-operation" : "operation";
              const accepted = openTaskPluginView?.({ slotId, viewKey });
              event.currentTarget.dataset.result = String(accepted);
            } }, viewKey)));
        }
        export function Operation({ context, viewKey }) {
          return h("output", null, context.entityId + ":" + viewKey);
        }
        export const WebOperation = "paperclip-${layout}-operation";
        customElements.define(WebOperation, class extends HTMLElement {
          set viewKey(value) { this.textContent = value; }
        });
      `);
      const installed = await request.post("/api/plugins/install", { data: { packageName: packagePath, isLocalPath: true } });
      expect(installed.ok(), await installed.text()).toBe(true);
      pluginId = (await installed.json()).id;
      const root = `/${company.issuePrefix}/issues/${issue.identifier}`;
      await page.goto(root);
      const cards = page.getByTestId(`${layout}-plugin-cards`);
      const first = cards.locator("button").filter({ hasText: /^first$/ });
      const missing = cards.locator("button").filter({ hasText: /^missing$/ });
      await missing.click();
      await first.click();
      await expect(first).toHaveAttribute("data-result", "true", { timeout: 3000 });
      await expect(missing).toHaveAttribute("data-result", "false");
      await expect(page.getByText(`${issue.id}:first`, { exact: true })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`${root}$`));
      const drawer = page.getByRole("dialog", { name: "Task side panel" });
      if (mobile) {
        await expect(drawer).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
      }
      await cards.getByRole("button", { name: "second", exact: true }).click();
      await expect(page.getByText(`${issue.id}:second`, { exact: true })).toBeVisible();
      if (mobile) {
        await drawer.getByRole("button", { name: /^Switch tabs,/ }).click();
        const pluginTabs = page.locator('[data-mobile-tab-select^="plugin-view:"]');
        await expect(pluginTabs).toHaveCount(2);
        await page.locator('[data-mobile-tab-select^="plugin-view:"]:not([aria-current="true"])').click();
      } else {
        await first.click();
      }
      await expect(page.getByText(`${issue.id}:first`, { exact: true })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`${root}$`));
      if (!mobile) {
        await expect(page.locator('[id^="side-panel-tab-plugin-view:"]')).toHaveCount(2);
      } else {
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
      }
      const web = cards.locator("button").filter({ hasText: /^web$/ });
      await web.click();
      await expect(web).toHaveAttribute("data-result", "true");
      await expect(page.locator(`paperclip-${layout}-operation`)).toHaveText("web");
    } finally {
      if (pluginId) await request.delete(`/api/plugins/${pluginId}`);
      await rm(packagePath, { recursive: true, force: true });
    }
  });
}
