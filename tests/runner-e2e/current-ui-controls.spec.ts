import { expect, test } from "@playwright/test";
import { taskCreate } from "./product-journeys/basic-flows.js";
import { inboxTriage, openPersonalInbox } from "./product-journeys/inbox-triage-flow.js";
import { newProjectButton } from "./product-journeys/project-context-flow.js";
import { storyArtifactDownloadLink } from "./story-artifact.js";
import { taskProperties } from "./product-journeys/task-properties.js";
import { showPropertyRow } from "./product-journeys/task-panel.js";
import type { JourneyContext, JourneyEvidence, TargetSession } from "./product-journeys/types.js";

const id = "11111111-2222-4333-8444-555555555555";

test("task creation reopens the saved task while an unrelated resource is still loading", async ({ page }) => {
  const origin = "https://task-create.test";
  const campaign = "browser-reload";
  const title = `Journey QA create ${campaign}`;
  const prompt = "Keep this task for me to review. No agent work is required.";
  const issue = { id, companyId: "company", identifier: "QA-1", title, description: prompt,
    assigneeUserId: "owner", assigneeAgentId: null, titleNeedsGeneration: false };
  let finishImage!: () => void;
  const image = new Promise<void>(resolve => { finishImage = resolve; });
  let detailLoads = 0;
  page.setDefaultNavigationTimeout(2000);
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/companies/company/issues") return route.fulfill({ status: 201, json: issue });
    if (path === "/background.png") {
      await image;
      return route.fulfill({ status: 204 });
    }
    const body = path === "/QA/search"
      ? `<button onclick="document.querySelector('dialog').showModal()">Create task from this query</button>
        <dialog aria-label="New task"><input aria-label="Task title"><textarea aria-label="editable markdown"></textarea>
        <button onclick="document.querySelector('#assignees').hidden=false">Select assignee</button>
        <div id="assignees" hidden><input type="search" aria-label="Search assignees">
        <button role="option" onclick="this.parentElement.hidden=true">Me</button></div>
        <button onclick="fetch('/api/companies/company/issues',{method:'POST'}).then(() => this.closest('dialog').close())">Create task</button>
        </dialog>`
      : path === "/QA/issues"
        ? `<main id="main-content"><a href="/QA/issues/QA-1" onclick="event.preventDefault(); history.pushState({}, '', this.href);"> ${title}</a></main>`
        : `<main id="main-content"><header data-testid="issue-detail-header"><h2>${title}</h2></header>
          <p>${prompt}</p><img src="/background.png" alt=""></main>`;
    if (path === "/QA/issues/QA-1") detailLoads++;
    return route.fulfill({ contentType: "text/html", body });
  });
  const context = { page, company: { id: issue.companyId, issuePrefix: "QA" }, user: { id: "owner" },
    api: { origin, get: async (path: string) => path.endsWith("/runs") ? [] : issue },
  } as unknown as JourneyContext;
  const evidence: JourneyEvidence = { checks: [], outcome: "passed", startingState: "recipe", phases: [], resourceDisposition: "released", privacy: "private" };
  try {
    await taskCreate(context, { own: async () => {} }, campaign, evidence);
    expect(detailLoads).toBe(1);
    expect(evidence.checks).toEqual([
      { id: "browser-created-task-persisted", passed: true },
      { id: "no-agent-work", passed: true },
    ]);
  } finally {
    finishImage();
  }
});

test("Inbox triage verifies the owned task without reading the full Mine collection", async ({ page }) => {
  const origin = "https://inbox-controls.test";
  const title = "Journey QA inbox triage owned-campaign";
  const issue = { id, title, identifier: "QA-1", companyId: "company", assigneeUserId: "owner", assigneeAgentId: null, status: "in_progress", isUnreadForMe: false, archivedAt: null as string | null };
  const comment = { id: "comment", issueId: id, companyId: issue.companyId, body: "Inbox fixture update owned-campaign", authorUserId: "author", authorAgentId: null };
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/mark-read") { issue.isUnreadForMe = false; return route.fulfill({ json: {} }); }
    if (path === "/archive") { issue.archivedAt = new Date().toISOString(); return route.fulfill({ json: {} }); }
    const unread = path.endsWith("/unread");
    const row = (unread ? issue.isUnreadForMe : !issue.archivedAt)
      ? `<div data-inbox-item data-issue-row-details="${id}"><button onclick="fetch('/mark-read')">Mark as read</button><button onclick="fetch('/archive')">Archive</button></div>`
      : unread ? "No new inbox items." : "Inbox zero.";
    return route.fulfill({ contentType: "text/html", body: path.includes("/issues/")
      ? `<h1>${title}</h1>`
      : `<main id="main-content"><input placeholder="Search tasks..."><div>${row}</div></main>` });
  });
  const context = {
    page, company: { id: issue.companyId, issuePrefix: "QA" }, user: { id: "owner" },
    fixtures: { inboxAuthor: { userId: "author", postComment: async () => comment } },
    api: {
      origin, post: async () => issue,
      delete: async () => { issue.isUnreadForMe = true; },
      patch: async () => { issue.status = "blocked"; issue.archivedAt = null; },
      get: async (path: string) => {
        if (path.endsWith("/runs")) return [];
        if (path.endsWith("/comments/comment")) return comment;
        const query = new URL(path, origin).searchParams;
        if (query.has("inboxArchivedByUserId")) {
          if (issue.status === "blocked" && query.get("q") !== title) throw new Error("Full Mine collection unavailable");
          return issue.archivedAt ? [] : [{ ...issue }];
        }
        return [{ ...issue }];
      },
    },
  } as unknown as JourneyContext;
  const evidence: JourneyEvidence = { checks: [], outcome: "passed", startingState: "recipe", phases: [], resourceDisposition: "released", privacy: "private" };
  await inboxTriage(context, { own: async () => {} }, "owned-campaign", evidence);
  expect(evidence.checks.slice(-2)).toEqual([
    { id: "inbox-relevant-activity-resurfaced", passed: true },
    { id: "no-agent-work", passed: true },
  ]);
});

test("Mine waits for tasks when the inbox loads after the default assertion timeout", async ({ page }) => {
  test.setTimeout(20_000);
  const origin = "https://inbox-controls.test";
  await page.route(`${origin}/QA/inbox/mine`, route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<main id="main-content">
      <input type="search" placeholder="Search tasks…" value="saved search">
      <div role="status" aria-label="Loading tasks">Loading</div>
      <script>setTimeout(() => {
        document.querySelector('[role=status]').replaceWith(Object.assign(document.createElement('div'), {
          innerHTML: '<div data-inbox-item>Resurfaced task</div>'
        }));
      }, 6000);</script>
    </main>`,
  }));
  const context = { page, api: { origin }, company: { issuePrefix: "QA" } } as JourneyContext;
  await openPersonalInbox(context, "mine");
  await expect(page.getByText("Resurfaced task")).toBeVisible();
});

test("property reads select Properties from an open panel and exclude inactive duplicate rows", async ({ page }) => {
  const row = (value: string) => `<div data-property-row><span data-property-label="Project">Project</span><span data-property-value>${value}</span></div>`;
  await page.setContent(`<aside inert aria-hidden="true">${row("Stale project")}</aside>
    <aside><button role="tab" onclick="document.querySelector('#properties').hidden=false">Properties</button><section id="properties" hidden>${row("Saved project")}</section></aside>`);
  const property = await showPropertyRow(page, "Project");
  await expect(property.locator("[data-property-value]")).toHaveText("Saved project");
});

test("property reads cannot use an inert row when the panel has no open control", async ({ page }) => {
  await page.setContent('<aside inert aria-hidden="true"><div data-property-row><span data-property-label="Project">Project</span><span data-property-value>Saved project</span></div></aside>');
  await expect(showPropertyRow(page, "Project")).rejects.toThrow();
});

test("assignment opens the current side panel again after reload and verifies the saved user", async ({ page }) => {
  const origin = "https://assignment-controls.test", title = "Owned assignment task", userId = "owned-user";
  let assigned = false;
  await page.route(`${origin}/**`, async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/assign") {
      assigned = true;
      await route.fulfill({ json: {} });
      return;
    }
    await route.fulfill({ contentType: "text/html", body: pathname === "/QA/issues"
      ? `<a href="/QA/issues/QA-201">${title}</a>`
      : `<button aria-label="Toggle side panel" aria-pressed="false" onclick="const p=document.querySelector('aside');p.removeAttribute('inert');p.removeAttribute('aria-hidden');p.style.width='300px';this.setAttribute('aria-pressed','true')">Open</button>
        <aside inert aria-hidden="true" style="width:0;overflow:hidden"><div style="width:300px" data-property-row><span data-property-label="Assignee">Assignee</span><div data-property-value><button onclick="document.querySelector('#choices').hidden=false">${assigned ? "You" : "Unassigned"}</button></div></div></aside>
        <div id="choices" hidden><button onclick="fetch('/assign',{method:'POST'}).then(()=>this.parentElement.hidden=true)">Assign to me</button></div>` });
  });
  const context = { page, company: { issuePrefix: "QA" }, user: { id: userId }, capabilities: ["company", "board-user", "task-write"],
    fixtures: { backlogTask: { id, title, identifier: "QA-201" } }, api: { origin,
      get: async (route: string) => route.endsWith("/runs") ? [] : { assigneeUserId: assigned ? userId : null, assigneeAgentId: null, status: "backlog" } },
  } as unknown as JourneyContext;
  const evidence: JourneyEvidence = { checks: [], outcome: "passed", startingState: "recipe", phases: [], resourceDisposition: "released", privacy: "private" };
  await taskProperties(context, {} as TargetSession, "owned-campaign", evidence);
  expect(evidence.checks).toEqual([{ id: "assignment-persisted", passed: true }, { id: "no-agent-work", passed: true }]);
  await expect(page.getByRole("button", { name: "You", exact: true })).toBeVisible();
});

test("finds the attachment download link in legacy and Artifacts V1 markup only", async ({ page }) => {
  const markup = {
    legacy: `<a href="/api/attachments/${id}/content?download=1">Download</a>`,
    // Artifacts V1: an icon-only "Open raw" link precedes the icon-only download link.
    v1: `<span>slugify.zip</span><a href="/api/attachments/${id}/content" aria-label="Open raw slugify.zip"><svg width="8" height="8"></svg></a>`
      + `<a href="/api/attachments/${id}/content?download=1" download="slugify.zip" aria-label="Download slugify.zip"><svg width="8" height="8"></svg></a>`,
    none: `<a href="/api/attachments/${id}/content" aria-label="Open raw slugify.zip">Open</a>`
      + `<a href="/api/attachments/other/content?download=1" aria-label="Download other.zip">Download</a>`,
  };
  for (const kind of ["legacy", "v1"] as const) {
    await page.setContent(markup[kind]);
    await expect(storyArtifactDownloadLink(page, id)).toHaveAttribute("href", `/api/attachments/${id}/content?download=1`);
  }
  await page.setContent(markup.none);
  await expect(storyArtifactDownloadLink(page, id)).toHaveCount(0);
});

test("opens new-project creation with the previous or current toolbar label only", async ({ page }) => {
  for (const label of ["Add Project", "Create project"]) {
    await page.setContent(`<button>Create project template</button><button>${label}</button>`);
    await expect(newProjectButton(page)).toHaveText(label);
  }
  await page.setContent(`<button>Create project template</button><button>New issue</button>`);
  await expect(newProjectButton(page)).toHaveCount(0);
});

test("property reads reopen a panel reset during workspace initialization", async ({ page }) => {
  await page.setContent(`
    <button aria-label="Toggle side panel" aria-pressed="false" onclick="
      this.setAttribute('aria-pressed','true');
      if (!this.dataset.initialized) {
        this.dataset.initialized = 'true';
        this.setAttribute('aria-pressed','false');
      } else {
        document.querySelector('aside').removeAttribute('inert');
      }">Open</button>
    <aside inert><div data-property-row><span data-property-label="Labels">Saved label</span></div></aside>`);
  await expect(await showPropertyRow(page, "Labels")).toHaveText("Saved label");
});

test("task replies survive the composer upgrade on focus", async ({ page }) => {
  const { submitTaskReply } = await import("./user-actions.js");
  await page.setContent(`
    <div data-testid="task-chat-composer-input">
      <textarea data-testid="lazy-markdown-editor-fallback"></textarea>
    </div>
    <button data-testid="task-chat-composer-send" disabled>Send</button>
    <output></output>
    <script>
      const fallback = document.querySelector("textarea");
      const send = document.querySelector("button");
      fallback.onfocus = () => setTimeout(() => {
        const editor = document.createElement("div");
        editor.contentEditable = "true";
        editor.oninput = () => send.disabled = !editor.textContent;
        send.onclick = () => document.querySelector("output").textContent = editor.textContent;
        fallback.replaceWith(editor);
      }, 50);
    </script>
  `);
  await submitTaskReply(page, "Add a separator.", () => 2000);
  await expect(page.locator("output")).toHaveText("Add a separator.");
});
