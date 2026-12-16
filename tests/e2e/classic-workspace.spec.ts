import { expect, test } from "@playwright/test";
import { json, setup } from "./agent-chat.shared";

test("expanding an already visible plan briefly highlights it and preserves keyboard focus", async ({ page, request }) => {
  const company = await json(await request.post("/api/companies", { data: { name: "Plan focus" } }));
  const preference = await json(await request.get("/api/workspace-preferences/me"));
  const preferenceUrl = `/api/companies/${company.id}/workspace-preferences/me`;
  try {
    await json(await request.put(preferenceUrl, { data: { coordinatorWorkspaceEnabled: false } }));
    const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title: "Review the launch", status: "backlog" },
    }));
    await json(await request.put(`/api/issues/${issue.id}/documents/plan`, {
      data: { title: "Launch plan", body: "# Launch plan\n\nReview the checklist.\n\n" + Array.from({ length: 80 }, (_, index) => "## Step " + (index + 1) + "\n\nPlan details.\n\n").join(""), format: "markdown" },
    }));
    await json(await request.put(`/api/issues/${issue.id}/documents/notes`, {
      data: { title: "Launch notes", body: "Record the decisions.", format: "markdown" },
    }));
    await page.setViewportSize({ width: 1440, height: 900 });
    const taskUrl = `/${company.issuePrefix}/issues/${issue.identifier}`;
    await page.goto(taskUrl);
    const card = page.getByRole("link", { name: "Open Launch plan revision 1", exact: true });
    const pane = page.getByRole("tabpanel", { name: "Launch plan", exact: true });
    await expect(pane.getByText("Review the checklist.")).toBeVisible();
    await card.click();
    await expect(pane).toBeFocused();
    await pane.evaluate((element) => { element.scrollTop = 900; });
    await expect.poll(() => pane.evaluate((element) => element.scrollTop)).toBe(900);
    await page.getByRole("tab", { name: "Properties", exact: true }).click();
    await page.getByRole("tab", { name: "Launch plan", exact: true }).click();
    await expect.poll(() => pane.evaluate((element) => element.scrollTop)).toBe(900);
    await page.getByRole("tab", { name: "Properties", exact: true }).click();
    await card.click();
    await expect(pane.getByText("Review the checklist.")).toBeVisible();
    await expect(pane).not.toBeFocused();
    await card.click();
    await expect(pane).toBeFocused();
    await expect(pane).toHaveCSS("animation-name", "plan-pane-attention");
    await pane.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)).then(() => undefined));
    await expect(pane).toHaveCSS("outline-color", /(?:, 0| \/ 0)\)$/);
    await expect(pane).toBeFocused();
    await card.press("Enter");
    await expect(pane).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(pane.getByRole("button", { name: "Open comments on plan" })).toBeFocused();
    await card.press("Enter");
    await expect(pane).toBeFocused();
    await page.goto(`${taskUrl}#document-notes`);
    const notes = page.getByRole("tabpanel", { name: "Launch notes", exact: true });
    await expect(notes.getByText("Record the decisions.")).toBeVisible();
    await expect(notes).not.toBeFocused();
  } finally {
    await json(await request.put(preferenceUrl, { data: { coordinatorWorkspaceEnabled: preference.coordinatorWorkspaceEnabled } }));
    await request.delete(`/api/companies/${company.id}`);
  }
});

test("Coordinator is standard and Classic is an explicit personal experiment", async ({ page, request }) => {
  const original = await json(await request.get("/api/workspace-preferences/me"));
  const f = await setup(request);
  const settingsUrl = `/${f.company.issuePrefix}/company/settings/instance/experimental`;
  const preferencePath = `/api/companies/${f.company.id}/workspace-preferences/me`;
  try {
    expect(original.coordinatorWorkspaceEnabled).toBe(true);
    await page.goto(f.route);
    await expect(page.getByRole("navigation", { name: "Workspace navigation" })).toBeVisible();
    await page.goto(settingsUrl);
    const classic = page.getByRole("switch", { name: "Enable classic workspace", exact: true });
    await expect(classic).toBeEnabled();
    await expect(classic).not.toBeChecked();
    await expect(page.getByRole("switch", { name: "Enable coordinator workspace", exact: true })).toHaveCount(0);

    await classic.click();
    await expect(classic).toBeChecked();
    await expect.poll(async () => (await json(await request.get("/api/workspace-preferences/me"))).coordinatorWorkspaceEnabled).toBe(false);
    await page.goto(f.route);
    await expect(page.getByRole("navigation", { name: "Workspace navigation" })).toHaveCount(0);
    await page.goto(settingsUrl);
    await page.reload();
    await expect(classic).toBeChecked();

    await classic.click();
    await expect(classic).not.toBeChecked();
    await page.goto(f.route);
    await expect(page.getByRole("navigation", { name: "Workspace navigation" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("navigation", { name: "Workspace navigation" })).toBeVisible();
    await page.goto(settingsUrl);
    await expect(classic).not.toBeChecked();
  } finally {
    await request.put(preferencePath, { data: { coordinatorWorkspaceEnabled: original.coordinatorWorkspaceEnabled } });
    await f.restore();
  }
});

for (const mode of ["classic", "streamlined", "mobile"] as const) {
  test(`task sidebar restores its native body: ${mode}`, async ({ page, request }) => {
    await page.setViewportSize(mode === "mobile" ? { width: 390, height: 844 } : { width: 1560, height: 960 });
    const settings = "/api/instance/settings/experimental";
    const { enableClassicTaskInterface, enableStreamlinedUi } = await json(await request.get(settings));
    const company = await json(await request.post("/api/companies", { data: { name: `Scroll fixture ${mode}` } }));
    const preferenceUrl = "/api/companies/" + company.id + "/workspace-preferences/me";
    const { coordinatorWorkspaceEnabled } = await json(await request.get("/api/workspace-preferences/me"));
    try {
      await json(await request.patch(settings, {
        data: { enableClassicTaskInterface: false, enableStreamlinedUi: mode === "streamlined" },
      }));
      await json(await request.put(preferenceUrl, {
        data: { coordinatorWorkspaceEnabled: mode === "streamlined" },
      }));
      const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
        data: { title: "Scroll restoration fixture", status: "backlog" },
      }));
      const other = await json(await request.post(`/api/companies/${company.id}/issues`, {
        data: { title: "Unrelated task", status: "backlog" },
      }));
      const issuePath = `/${company.issuePrefix}/issues/${issue.identifier}`;
      const body = Array.from({ length: 80 }, (_, index) =>
        `## Section ${index + 1}\n\nThe native sidebar should keep this reading position.\n\n`,
      ).join("");
      const document = await json(await request.put(`/api/issues/${issue.id}/documents/spec`, {
        data: { title: "Scroll fixture document", body, format: "markdown", baseRevisionId: null },
      }));
      await json(await request.post(`/api/issues/${issue.id}/comments`, {
        data: { body: `[Open fixed document](#document-spec&revision=${document.latestRevisionId})

[Open approval document](#document-spec&revision=${document.latestRevisionId}&interaction=approval-fixture)` },
      }));
      const mobile = mode === "mobile";
      const pane = mobile ? page.getByTestId("mobile-task-side-panel") : page.locator("aside").filter({
        has: page.getByRole("button", { name: "Open a new tab", exact: true }),
      });
      const viewport = pane.locator("[data-side-panel-content-viewport][role=tabpanel]");
      const end = viewport.getByRole("heading", { name: "Section 80", exact: true });
      await page.goto(issuePath);
      const composer = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
      await composer.fill("Unsent task draft");
      await page.getByRole("link", { name: "Open fixed document" }).click();
      await expect(end).toBeAttached();
      await expect(viewport).toBeVisible();
      const owner = await viewport.evaluate((node) => ({
        overflow: getComputedStyle(node).overflowY, range: node.scrollHeight - node.clientHeight,
      }));
      expect(owner.overflow).toBe("auto");
      expect(owner.range).toBeGreaterThan(900);
      const top = () => viewport.evaluate((node) => node.scrollTop);
      await viewport.evaluate((node) => { node.scrollTop = 900; });
      await expect.poll(top).toBe(900);
      if (mobile) {
        await pane.getByRole("button", { name: "Close side panel" }).evaluate((button) => {
          const body = button.closest("[data-testid=mobile-task-side-panel]")?.querySelector("[data-side-panel-content-viewport]");
          if (body) body.scrollTop = 975;
          (button as HTMLButtonElement).click();
        });
        await expect(pane).toHaveCount(0);
        await page.getByRole("link", { name: "Open fixed document" }).click();
      } else {
        const revision = `**/api/issues/${issue.id}/documents/spec/revisions/${document.latestRevisionId}`;
        let releaseRevision!: () => void;
        const holdRevision = new Promise<void>((resolve) => { releaseRevision = resolve; });
        await page.route(revision, async (route) => {
          await holdRevision;
          await route.continue();
        });
        try {
          await page.reload();
          await expect(viewport).toBeVisible();
          await expect(end).toHaveCount(0);
          expect(await top()).toBe(0);
        } finally {
          releaseRevision();
        }
      }
      await expect(end).toBeAttached();
      const expected = mobile ? 975 : 900;
      console.log("G1_NATIVE_SCROLL_OWNER", mode, owner, "before", expected, "after", await top());
      await expect.poll(top).toBe(expected);
      if (mobile) {
        await pane.getByRole("button", { name: "Close side panel" }).click();
        await expect(pane).toHaveCount(0);
      }
      await expect(composer).toContainText("Unsent task draft");
      if (mode === "classic") {
        await page.getByRole("link", { name: "Open approval document" }).click();
        await expect(page).toHaveURL(/interaction=approval-fixture/);
        await expect(end).toBeAttached();
        await viewport.evaluate((node) => { node.scrollTop = 1160; });
        await expect.poll(top).toBe(1160);
        await pane.getByRole("tab", { name: "Properties", exact: true }).click();
        await expect(viewport).toHaveAttribute("id", "side-panel-content-properties");
        await expect.poll(top).toBe(0);
        await pane.locator(`[data-side-panel-tab-target="document:spec:${document.latestRevisionId}"]`).click();
        await expect.poll(top).toBe(1160);
        await expect(page).toHaveURL(/interaction=approval-fixture/);
      }
      if (!mobile) {
        await pane.getByRole("button", { name: "Open a new tab", exact: true }).click();
        const artifacts = page.getByRole("option", { name: /Artifacts/ });
        await expect(artifacts).toBeVisible();
        await artifacts.evaluate((option) => {
          const viewport = option.ownerDocument.querySelector("[data-side-panel-content-viewport][role=tabpanel]");
          if (viewport) viewport.scrollTop = 1010;
          (option as HTMLElement).click();
        });
        await expect(viewport).toHaveAttribute("id", "side-panel-content-artifacts");
        await expect.poll(top).toBe(0);
        await pane.locator(`[data-side-panel-tab-target="document:spec:${document.latestRevisionId}"]`).click();
        await expect.poll(top).toBe(1010);
        await viewport.hover();
        await page.mouse.wheel(0, 300);
        await expect.poll(top).toBeGreaterThan(1010);
        const final = await top();
        await page.goto(`/${company.issuePrefix}/issues/${other.identifier}`);
        await expect(page.getByText("Unrelated task", { exact: true }).first()).toBeVisible();
        await expect(end).toHaveCount(0);
        await page.goto(issuePath);
        await expect(page.getByRole("link", { name: "Open fixed document" })).toBeVisible();
        const showProperties = page.getByRole("button", { name: "Show properties", exact: true });
        const returnedClosed = await showProperties.isVisible();
        if (returnedClosed) await showProperties.click();
        await expect(end).toBeAttached();
        await expect.poll(top).toBe(final);
        console.log("G1_TASK_RETURN", mode, { returnedClosed, before: final, after: await top() });
      }
    } finally {
      await json(await request.put(preferenceUrl, { data: { coordinatorWorkspaceEnabled } }));
      expect((await json(await request.get("/api/workspace-preferences/me"))).coordinatorWorkspaceEnabled).toBe(coordinatorWorkspaceEnabled);
      await json(await request.patch(settings, { data: { enableClassicTaskInterface, enableStreamlinedUi } }));
      await request.delete(`/api/companies/${company.id}`);
    }
  });
}
