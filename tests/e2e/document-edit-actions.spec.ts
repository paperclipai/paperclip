import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Locator } from "@playwright/test";

const body = "# Editing notes\n\n" + Array.from({ length: 100 }, (_, index) => `Paragraph ${index + 1}.\n\n`).join("");

async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

async function openEditing(frame: Locator) {
  await frame.getByRole("button", { name: "Document actions", exact: true }).click();
  await frame.page().getByRole("menuitem", { name: "Edit document", exact: true }).click();
}

for (const mode of ["classic", "desktop", "mobile"] as const) {
  test(`document actions stay usable while scrolling (${mode})`, async ({ page, request }) => {
    const mobile = mode === "mobile";
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    const settings = await json(await request.get("/api/instance/settings/experimental"));
    await page.route("**/api/instance/settings/experimental", route => route.fulfill({
      json: { ...settings, enableClassicTaskInterface: mode === "classic" },
    }));
    await page.route("**/workspace-preferences/me", route => route.fulfill({
      json: { userId: "local-board", coordinatorWorkspaceEnabled: mode !== "classic", updatedAt: null },
    }));
    await page.addInitScript(() => localStorage.setItem("paperclip:panel-visible", "true"));
    const company = await json(await request.post("/api/companies", {
      data: { name: `Document editing ${randomUUID()}` },
    }));
    try {
      const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
        data: { title: "Edit the handoff document", status: "backlog" },
      }));
      const url = `/api/issues/${issue.id}/documents/notes`;
      await json(await request.put(url, { data: { format: "markdown", body } }));
      await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}${mobile ? "?from=inbox&fromHref=%2Finbox%2Fmine" : ""}`);
      let host: Locator | undefined;
      if (mode !== "classic") {
        if (mobile) {
          await page.getByRole("button", { name: "More actions", exact: true }).click();
          await page.getByRole("button", { name: "Properties", exact: true }).click();
        } else {
          await page.getByRole("button", { name: "Show properties", exact: true }).click();
        }
        host = mobile ? page.getByTestId("mobile-task-side-panel") : page.locator("aside")
          .filter({ has: page.getByRole("button", { name: "Open a new tab", exact: true }) });
        await host.getByRole("option", { name: "Artifacts", exact: true }).click();
      }
      const frame = (host ?? page).locator("#document-notes");
      await openEditing(frame);
      const bar = frame.getByRole("group", { name: "Document editing actions" });
      const editable = frame.locator('[contenteditable="true"]').first();
      await expect(editable).toBeVisible();
      await expect(bar).toBeVisible();
      await expect(frame.getByRole("radio", { name: "Bold", exact: true })).toBeVisible();
      await expect(bar.getByRole("button", { name: "Download document", exact: true })).toBeVisible();
      await expect(bar.getByRole("button", { name: "Return to preview", exact: true })).toBeVisible();
      const scroll = await editable.evaluate(el => {
        let viewport = el.parentElement;
        while (viewport && (!["auto", "scroll"].includes(getComputedStyle(viewport).overflowY)
          || viewport.scrollHeight - viewport.clientHeight < 1400)) viewport = viewport.parentElement;
        const scrollElement = viewport ?? document.scrollingElement!;
        scrollElement.scrollTop = 0;
        const bar = el.closest("[data-document-edit-surface]")!.querySelector('[role="group"]')!;
        const editorBelowBar = el.getBoundingClientRect().top >= bar.getBoundingClientRect().bottom;
        const top = viewport?.getBoundingClientRect().top ?? 0;
        scrollElement.scrollTop = 1400;
        return { offset: scrollElement.scrollTop, barTop: bar.getBoundingClientRect().top, top, editorBelowBar };
      });
      expect(scroll.offset).toBeGreaterThan(1000);
      expect(scroll.editorBelowBar).toBe(true);
      expect(scroll.barTop).toBeGreaterThanOrEqual(scroll.top - 1);
      await expect(bar.getByRole("button", { name: "Save", exact: true })).toBeInViewport();

      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let writes = 0;
      await page.route(routeUrl => routeUrl.pathname === url, async route => {
        if (route.request().method() !== "PUT") return route.continue();
        writes++;
        await pending;
        await route.continue();
      });

      try {
        await editable.evaluate(el => {
          (el as HTMLElement).focus({ preventScroll: true });
          window.getSelection()?.collapse(el, 0);
        });
        await page.keyboard.insertText("Saved edit ");
        if (mode === "classic") await page.keyboard.press("Control+s");
        else if (mode === "desktop") await page.keyboard.press("Meta+s");
        else await bar.getByRole("button", { name: "Save", exact: true }).click();
        await expect(bar.getByRole("status")).toHaveText("Saving…");
        await expect(bar.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
        await expect(bar.getByRole("button", { name: "Return to preview", exact: true })).toBeEnabled();
      } finally {
        release();
      }
      await expect.poll(async () => (await json(await request.get(url))).body).toContain("Saved edit");
      await expect(bar.getByRole("status")).toHaveText("Saved");
      await bar.getByRole("button", { name: "Save", exact: true }).click();
      await expect(editable).toBeVisible();
      expect(writes).toBe(1);
      await page.unroute(routeUrl => routeUrl.pathname === url);

      if (mobile) {
        const downloading = page.waitForEvent("download", { timeout: 10000 });
        await bar.getByRole("button", { name: "Download document", exact: true }).click();
        const download = await downloading;
        expect(download.suggestedFilename()).toBe("notes.md");
        await editable.getByText("Paragraph 1.", { exact: true }).click();
        await page.keyboard.insertText("Discard this edit ");
        await expect(editable).toContainText("Discard this edit");
        const declined = page.waitForEvent("dialog", { timeout: 10000 });
        page.once("dialog", dialog => dialog.dismiss());
        await page.keyboard.press("Escape");
        expect((await declined).message()).toBe("Discard unsaved changes?");
        await expect(editable).toContainText("Discard this edit");
        const accepted = page.waitForEvent("dialog", { timeout: 10000 });
        page.once("dialog", dialog => dialog.accept());
        await page.keyboard.press("Escape");
        expect((await accepted).message()).toBe("Discard unsaved changes?");
        await expect(bar).toHaveCount(0);
        await expect(host!).toBeVisible();
        expect((await json(await request.get(url))).body).not.toContain("Discard this edit");
        await frame.getByRole("button", { name: "Document actions", exact: true }).click();
        await expect(page.getByRole("menuitem", { name: "Copy document", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
      } else if (mode === "desktop") {
        const current = await json(await request.get(url));
        await json(await request.put(url, {
          data: { format: "markdown", body: current.body + "\n\nRemote edit", baseRevisionId: current.latestRevisionId },
        }));
        const conflict = page.waitForResponse(response => new URL(response.url()).pathname === url && response.status() === 409, { timeout: 15000 });
        await editable.getByText("Paragraph 1.", { exact: true }).click();
        await page.keyboard.insertText("Keep my local edit ");
        await expect(editable).toContainText("Keep my local edit");
        await page.keyboard.press("Control+s");
        await conflict;
        await expect(bar.getByRole("status")).toHaveText("Out of date");
        await expect(bar.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
        await expect(editable).toContainText("Keep my local edit");
        await expect(frame.getByRole("button", { name: "Reload remote", exact: true })).toBeVisible();
      }
    } finally {
      await request.delete(`/api/companies/${company.id}`);
    }
  });
}

test("keeps the save error visible when a remote lock removes the editing toolbar", async ({ page, request }) => {
  const settings = await json(await request.get("/api/instance/settings/experimental"));
  await page.route("**/api/instance/settings/experimental", route => route.fulfill({
    json: { ...settings, enableClassicTaskInterface: true },
  }));
  await page.route("**/workspace-preferences/me", route => route.fulfill({
    json: { userId: "local-board", coordinatorWorkspaceEnabled: false, updatedAt: null },
  }));
  const company = await json(await request.post("/api/companies", { data: { name: `Document lock ${randomUUID()}` } }));
  try {
    const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title: "Review the document", status: "backlog" },
    }));
    const url = `/api/issues/${issue.id}/documents/notes`;
    const original = "Original document text";
    await json(await request.put(url, { data: { format: "markdown", body: original } }));
    await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
    const frame = page.locator("#document-notes");
    await openEditing(frame);
    const toolbar = frame.getByRole("group", { name: "Document editing actions" });
    await expect(toolbar).toBeVisible();
    await page.route(target => target.pathname === url, async route => {
      if (route.request().method() === "PUT") await json(await request.post(`${url}/lock`));
      await route.continue();
    });
    const response = page.waitForResponse(candidate =>
      new URL(candidate.url()).pathname === url && candidate.request().method() === "PUT" && candidate.status() === 409);
    const editor = frame.locator('[contenteditable="true"]').first();
    await editor.press("End");
    await page.keyboard.insertText(" Unsaved local change");
    await page.keyboard.press("Control+s");
    await response;
    await expect(toolbar).toHaveCount(0);
    await expect(page.getByRole("alert").filter({ hasText: "Document is locked. Unlock it before editing." })).toBeVisible();
    expect((await json(await request.get(url))).body).toBe(original);
  } finally {
    await request.delete(`/api/companies/${company.id}`);
  }
});
