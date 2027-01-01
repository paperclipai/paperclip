import { expect, test, type APIResponse } from "@playwright/test";

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "narrow", width: 390, height: 720 },
] as const;

for (const viewport of VIEWPORTS) {
  test(`toggling emoji reactions on user and agent messages causes 0px vertical layout shift (${viewport.name})`, async ({ page, request }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });

    const company = await json(await request.post("/api/companies", {
      data: { name: `Reaction Layout ${viewport.name} ${Date.now()}` },
    }));
    const base = `/api/companies/${company.id}`;
    const experimental = await json(await request.get("/api/instance/settings/experimental"));
    const preferences = await json(await request.get("/api/workspace-preferences/me"));
    await page.route("**/api/instance/settings/experimental", (route) => route.fulfill({
      json: { ...experimental, enableAgentChat: true, enableClassicTaskInterface: false },
    }));
    await page.route("**/api/workspace-preferences/me", (route) => route.fulfill({
      json: { ...preferences, coordinatorWorkspaceEnabled: true },
    }));

    const agent = await json(await request.post(`${base}/agents`, {
      data: {
        name: "Mayer",
        adapterType: "process",
        adapterConfig: { command: "/usr/bin/false" },
        runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
      },
    }));
    const chat = await json(await request.post(`${base}/chats/${agent.id}`, { data: {} }));

    // Create a real comment first so we get the authenticated viewer's exact authorUserId.
    const realComment = await json(await request.post(`/api/issues/${chat.id}/comments`, {
      data: { body: "Check this layout when reactions appear." },
    }));
    const viewerUserId = realComment.authorUserId as string;

    const userCommentId = "11111111-1111-4111-8111-111111111111";
    const agentCommentId = "22222222-2222-4222-8222-222222222222";
    const followUpCommentId = "33333333-3333-4333-8333-333333333333";

    type MockReaction = {
      emoji: string;
      actors: Array<{ type: "user" | "agent"; id: string; createdAt: string }>;
    };
    const reactionsByComment = new Map<string, MockReaction[]>();

    const buildComments = () => [
      {
        id: userCommentId,
        companyId: company.id,
        issueId: chat.id,
        authorAgentId: null,
        authorUserId: viewerUserId,
        body: "Check this layout when reactions appear.",
        createdAt: "2026-12-29T05:00:00.000Z",
        updatedAt: "2026-12-29T05:00:00.000Z",
        authorType: "user",
        reactions: reactionsByComment.get(userCommentId) ?? [],
      },
      {
        id: agentCommentId,
        companyId: company.id,
        issueId: chat.id,
        authorAgentId: agent.id,
        authorUserId: null,
        body: "Here is the task response that should not shift tools or messages below it.",
        createdAt: "2026-12-29T05:00:05.000Z",
        updatedAt: "2026-12-29T05:00:05.000Z",
        authorType: "agent",
        reactions: reactionsByComment.get(agentCommentId) ?? [],
      },
      {
        id: followUpCommentId,
        companyId: company.id,
        issueId: chat.id,
        authorAgentId: null,
        authorUserId: viewerUserId,
        body: "Following message sentinel.",
        createdAt: "2026-12-29T05:00:10.000Z",
        updatedAt: "2026-12-29T05:00:10.000Z",
        authorType: "user",
        reactions: reactionsByComment.get(followUpCommentId) ?? [],
      },
    ];

    const chatRefPattern = [chat.id, chat.identifier]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");

    const recentCommentsPayload = () => {
      const comments = buildComments();
      return {
        comments,
        latestCommentId: comments[comments.length - 1]!.id,
        oldestCommentId: comments[0]!.id,
        hasMore: false,
      };
    };

    await page.route("**/api/companies/by-prefix/*/chats/*/bootstrap**", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const payload = await response.json();
      if (payload?.bootstrap) {
        payload.bootstrap = {
          ...payload.bootstrap,
          recentComments: recentCommentsPayload(),
          recentRuns: [],
          liveRuns: [],
          activeRun: null,
        };
      }
      return route.fulfill({ response, json: payload });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/comments(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: buildComments() });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/recent-comments(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: recentCommentsPayload() });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/comment-reactions(?:\\?|$)`), async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const body = route.request().postDataJSON() as { commentId: string; emoji: string; remove?: boolean };
      const current = reactionsByComment.get(body.commentId) ?? [];
      const next = body.remove
        ? current.filter((entry) => entry.emoji !== body.emoji)
        : [
            ...current.filter((entry) => entry.emoji !== body.emoji),
            { emoji: body.emoji, actors: [{ type: "user" as const, id: viewerUserId, createdAt: "2026-12-29T05:00:15.000Z" }] },
          ];
      reactionsByComment.set(body.commentId, next);
      return route.fulfill({ json: { commentId: body.commentId, reactions: next } });
    });

    await page.goto(`/${company.issuePrefix}/chats/${agent.id}`);
    const agentRow = page.locator('[data-conversation-message="agent"]').first();
    await expect(agentRow).toBeVisible({ timeout: 20_000 });
    const ownRow = page.locator('[data-conversation-message="human"]').first();
    const followUpRow = page.locator('[data-conversation-message="human"]').last();
    await expect(ownRow).toBeVisible();
    await expect(followUpRow).toBeVisible();

    const measure = () =>
      page.evaluate(() => {
        const humans = [...document.querySelectorAll<HTMLElement>('[data-conversation-message="human"]')];
        const agentEl = document.querySelector<HTMLElement>('[data-conversation-message="agent"]');
        const agentFooter = agentEl?.querySelector<HTMLElement>('[data-testid="task-chat-bubble-footer"]');
        if (!agentEl || !agentFooter || humans.length < 2) {
          throw new Error("Expected two human messages and one agent message");
        }
        return {
          agentTop: agentEl.getBoundingClientRect().top,
          agentFooterTop: agentFooter.getBoundingClientRect().top,
          followUpTop: humans[humans.length - 1]!.getBoundingClientRect().top,
        };
      });

    const baseline = await measure();

    // 1. Add a 👍 reaction to the agent response -> 0px shift on its footer tools and following message.
    await agentRow.hover();
    await agentRow.getByTestId("task-chat-react").click();
    await page.getByRole("button", { name: "React with 👍" }).click();
    const agentReaction = agentRow.getByTestId("task-chat-reactions").getByRole("button", { name: /👍/ });
    await expect(agentReaction).toBeVisible();

    const afterAgentReact = await measure();
    expect(Math.abs(afterAgentReact.agentFooterTop - baseline.agentFooterTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterAgentReact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    // 2. Remove the 👍 reaction from the agent response -> 0px shift.
    await agentReaction.click();
    await expect(agentRow.getByTestId("task-chat-reactions")).toHaveCount(0);

    const afterAgentUnreact = await measure();
    expect(Math.abs(afterAgentUnreact.agentFooterTop - baseline.agentFooterTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterAgentUnreact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    // 3. Add a 👍 reaction to the viewer's own blue bubble -> 0px shift on agent response and following message.
    await ownRow.hover();
    await ownRow.getByTestId("task-chat-react").click();
    await page.getByRole("button", { name: "React with 👍" }).click();
    const ownReaction = ownRow.getByTestId("task-chat-reactions").getByRole("button", { name: /👍/ });
    await expect(ownReaction).toBeVisible();

    const afterOwnReact = await measure();
    expect(Math.abs(afterOwnReact.agentTop - baseline.agentTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterOwnReact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    // 4. Remove the 👍 reaction from the viewer's own bubble -> 0px shift.
    await ownReaction.click();
    await expect(ownRow.getByTestId("task-chat-reactions")).toHaveCount(0);

    const afterOwnUnreact = await measure();
    expect(Math.abs(afterOwnUnreact.agentTop - baseline.agentTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterOwnUnreact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);
  });
}
