import { expect, test } from "@playwright/test";

import { createLocalAgentJwt } from "../../server/src/agent-auth-jwt";

import { idle, json, send, setup } from "./agent-chat.shared";

test.use({ trace: "retain-on-failure" });
test.setTimeout(120_000);

/**
 * Agent chat session reset and sidebar navigation coverage split out of
 * agent-chat-sessions.spec.ts so serial E2E shards stay under 75s.
 */
test("Stop then queued /new resets unpause the conversation without losing history", async ({
  page,
  request,
}) => {
  const f = await setup(request);
  try {
    await page.goto(f.route);
    await send(page, { action: "hold" });
    await expect
      .poll(async () => {
        const chat = await json(await request.get(f.chatPath));
        return (
          chat &&
          (
            await json(await request.get(`/api/issues/${chat.id}/comments`))
          ).some(
            (c: any) => c.body === "Provider is streaming and ready to stop.",
          )
        );
      }, { timeout: 30_000 })
      .toBe(true);
    const issue = await json(await request.get(f.chatPath));
    const active = (
      await json(await request.get(`/api/issues/${issue.id}/live-runs`))
    )[0];
    await page.getByTestId("task-chat-composer-stop").click();
    await expect
      .poll(
        async () =>
          (await json(await request.get(`/api/heartbeat-runs/${active.id}`)))
            .status,
      )
      .toBe("cancelled");
    const staleToken = createLocalAgentJwt(
      f.agent.id,
      f.company.id,
      "process",
      active.id,
    );
    expect(staleToken).toBeTruthy();
    const late = await request.post(`/api/issues/${issue.id}/comments`, {
      headers: { Authorization: `Bearer ${staleToken}` },
      data: { body: "Forbidden late response" },
    });
    expect([403, 409]).toContain(late.status());
    const mutation = await request.post(
      `/api/companies/${f.company.id}/projects`,
      {
        headers: { Authorization: `Bearer ${staleToken}` },
        data: { name: "Cancelled project" },
      },
    );
    expect([403, 409]).toContain(mutation.status());
    expect(
      await json(await request.get(`/api/companies/${f.company.id}/projects`)),
    ).toHaveLength(0);
    await send(page, "/new");
    await send(page, "/new");
    await send(page, "Fresh followup");
    await idle(request, f.chatPath, 2);
    const fresh = await json(await request.get(f.chatPath));
    expect(fresh.id).toBe(issue.id);
    expect(fresh.conversationSessionGeneration).toBe(2);
    await expect(
      page.getByText("Reply generation 2: Fresh followup", { exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(page.getByText("New session", { exact: true })).toHaveCount(2);
    await expect(
      page.getByRole("separator", { name: "Run completed", exact: true }),
    ).toHaveCount(0);
    const runs = await json(
      await request.get(`/api/companies/${f.company.id}/heartbeat-runs`),
    );
    const detailed = await Promise.all(
      runs.map((run: any) =>
        request.get(`/api/heartbeat-runs/${run.id}`).then(json),
      ),
    );
    expect(
      detailed.filter((run) => run.contextSnapshot?.conversationReset),
    ).toHaveLength(2);
    expect(
      detailed
        .filter((run) => run.contextSnapshot?.conversationReset)
        .every((run) => !run.sessionIdAfter),
    ).toBe(true);
  } finally {
    await f.restore();
  }
});

test("Coordinator agent switching preserves drafts and opens one conversation only on send", async ({ page, request }) => {
  const f = await setup(request, { agentCount: 2 });
  try {
    await page.goto(f.route);
    await expect(page.getByRole("navigation", { name: "Workspace navigation" })).toBeVisible();
    const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
    const switcher = page.locator('[data-desktop-contextual-nav="agent-chat"]');
    const switchTo = async (name: string) => {
      await switcher.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("option", { name: new RegExp(`^${name}\\b`) }).click();
      await expect(switcher).toHaveAccessibleName(`Switch agent. Currently ${name}`);
    };
    await expect(switcher).toHaveAccessibleName("Switch agent. Currently Alpha");
    await expect(page.getByRole("complementary", { name: "Chat contacts", exact: true })).toHaveCount(0);
    await editor.fill("Unsent Coordinator draft for Alpha");
    await switchTo("Beta");
    await expect(editor).toHaveText("");
    expect(await json(await request.get(`/api/companies/${f.company.id}/chats/${f.agents[1].id}`))).toBeNull();
    await switchTo("Alpha");
    await expect(editor).toContainText("Unsent Coordinator draft for Alpha");
    await page.reload();
    await expect(editor).toContainText("Unsent Coordinator draft for Alpha");
    expect(await json(await request.get(f.chatPath))).toBeNull();
    await editor.fill("");
    await send(page, "Coordinator conversation acceptance");
    await idle(request, f.chatPath);
    const chat = await json(await request.get(f.chatPath));
    await switchTo("Beta");
    await switchTo("Alpha");
    await expect(page.getByText("Coordinator conversation acceptance", { exact: true })).toBeVisible();
    expect((await json(await request.get(f.chatPath))).id).toBe(chat.id);
    expect(await json(await request.get(`/api/companies/${f.company.id}/chats`))).toHaveLength(1);
  } finally {
    await f.restore();
  }
});

test("secondary chat navigation preserves layout, unique conversations, history, and drafts", async ({
  page,
  request,
}) => {
  const originalExperimental = await json(await request.get("/api/instance/settings/experimental"));
  const f = await setup(request, { agentCount: 6 });
  const originalWorkspace = await json(await request.get("/api/workspace-preferences/me"));
  try {
    await page.route("**/api/workspace-preferences/me", (route) =>
      route.fulfill({
        json: { ...originalWorkspace, coordinatorWorkspaceEnabled: false },
      }),
    );
    await page.route("**/api/instance/settings/experimental", (route) =>
      route.fulfill({
        json: { ...originalExperimental, enableStreamlinedUi: true },
      }),
    );
    await page.goto(`/${f.company.issuePrefix}/dashboard`);
    await page.getByRole("link", { name: /^Chat(?:\s|$)/ }).click();
    expect(await json(await request.get(`/api/companies/${f.company.id}/primary-agent/me`))).toMatchObject({
      primaryAgentId: f.agents[0].id, initialized: true,
    });
    const switcher = page.locator('[data-desktop-contextual-nav="agent-chat"]');
    const chatNames = ["Alpha", "Beta", "Delta", "Epsilon", "Gamma", "Zeta"];
    await expect(switcher).toHaveAccessibleName("Switch agent. Currently Alpha");
    await expect(page.getByRole("navigation", { name: "Agent conversations" })).toHaveCount(0);
    expect(await json(await request.get(f.chatPath))).toBeNull();
    expect(await json(await request.get(`/api/companies/${f.company.id}/heartbeat-runs`))).toHaveLength(0);

    const openPicker = async () => {
      await switcher.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      return dialog;
    };
    const switchAgent = async (name: string) => {
      const dialog = await openPicker();
      await dialog.getByRole("option", { name: new RegExp(`^${name}\\b`) }).click();
      await expect(switcher).toHaveAccessibleName(`Switch agent. Currently ${name}`);
    };

    const initialDialog = await openPicker();
    for (const name of chatNames) {
      await expect(initialDialog.getByRole("option", { name: new RegExp(`^${name}\\b`) })).toBeVisible();
    }
    await page.keyboard.press("Escape");

    const chatListPath = `/api/companies/${f.company.id}/chats`;
    const betaPath = `${chatListPath}/${f.agents[1].id}`;
    await switchAgent("Beta");
    expect(await json(await request.get(betaPath))).toBeNull();
    expect(await json(await request.get(chatListPath))).toHaveLength(0);
    expect(await json(await request.get(`/api/companies/${f.company.id}/heartbeat-runs`))).toHaveLength(0);
    await send(page, "Beta conversation acceptance");
    const beta = await idle(request, betaPath);
    expect(beta.conversationAgentId).toBe(f.agents[1].id);
    expect(await json(await request.get(chatListPath))).toHaveLength(1);
    await switchAgent("Alpha");
    await switchAgent("Beta");
    expect((await json(await request.get(betaPath))).id).toBe(beta.id);
    expect(await json(await request.get(chatListPath))).toHaveLength(1);
    await switchAgent("Alpha");
    const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
    await editor.fill("Unsent draft for Alpha");
    await switchAgent("Beta");
    await expect(editor).toHaveText("");
    await switchAgent("Alpha");
    await expect(editor).toContainText("Unsent draft for Alpha");

    const searchDialog = await openPicker();
    const search = searchDialog.getByPlaceholder("Search by name or role…");
    await search.fill("No matching agent");
    await expect(searchDialog.getByText("No agents match “No matching agent”", { exact: true })).toBeVisible();
    await search.fill("Beta");
    await expect(searchDialog.getByRole("option", { name: /^Beta\b/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(editor).toContainText("Unsent draft for Alpha");

    await page.getByRole("link", { name: /^Chat(?:\s|$)/ }).click();
    await expect(switcher).toHaveAccessibleName("Switch agent. Currently Alpha");
    await expect(editor).toContainText("Unsent draft for Alpha");
    await page.goto(`/${f.company.issuePrefix}/dashboard`);
    await expect(page).toHaveURL(/\/dashboard$/);
    await json(await request.post(`/api/issues/${beta.id}/comments`, {
      data: {
        body: "Background activity",
        clientRequestId: "00000000-0000-4000-8000-000000000099",
      },
    }));
    await idle(request, betaPath);
    await page.getByRole("link", { name: /^Chat(?:\s|$)/ }).click();
    await expect(switcher).toHaveAccessibleName("Switch agent. Currently Alpha");
    await switchAgent("Beta");
    await expect(page.getByText("Background activity", { exact: true })).toBeVisible();
    expect((await json(await request.get(betaPath))).id).toBe(beta.id);
    expect(await json(await request.get(chatListPath))).toHaveLength(1);
    await json(await request.post(`/api/agents/${f.agents[1].id}/terminate`));
    await page.goto(`/${f.company.issuePrefix}/chats`);
    const postTerminateDialog = await openPicker();
    await expect(postTerminateDialog.getByRole("option", { name: /^Alpha\b/ })).toBeVisible();
    await expect(postTerminateDialog.getByRole("option", { name: /^Beta\b/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto(`/${f.company.issuePrefix}/chats/${f.agents[1].id}`);
    await expect(page).toHaveURL(new RegExp(`/chats/${f.agents[1].id}$`));
    await expect(page.getByText("Background activity", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Background activity", { exact: true })).toBeVisible();
  } finally {
    await f.restore();
  }
});

test("chat top-nav kebab menu opens the agent tasks and configuration pages", async ({
  page,
  request,
}) => {
  const f = await setup(request, { agentCount: 2 });
  try {
    await page.goto(`/${f.company.issuePrefix}/chats/${f.agents[1].urlKey}`);
    const betaMenuButton = page.getByRole("button", { name: "More actions for Beta", exact: true });
    await expect(betaMenuButton).toBeVisible();

    await betaMenuButton.click();
    const menuItems = page.getByRole("menuitem");
    await expect(menuItems).toHaveCount(2);
    await expect(menuItems.nth(0)).toHaveText("Configure Beta");
    await expect(menuItems.nth(1)).toHaveText("View Beta's Tasks");
    await menuItems.nth(1).click();
    await expect(page).toHaveURL(/\/issues\?participantAgentId=[^&]+&view=all$/);
    await expect(page.getByRole("heading", { level: 1, name: "Beta's Tasks" })).toBeVisible();
    await expect(page.locator('button[title="Filters: 1"]')).toBeVisible();

    await page.goto(`/${f.company.issuePrefix}/chats/${f.agents[1].urlKey}`);
    await betaMenuButton.click();
    await menuItems.nth(0).click();
    await expect(page).toHaveURL(/\/agents\/[^/]+\/runtime$/);
    await expect(page.getByRole("heading", { name: "Harness / Runtime", exact: true })).toBeVisible();
  } finally {
    await f.restore();
  }
});
