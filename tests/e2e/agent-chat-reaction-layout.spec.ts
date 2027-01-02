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
  test(`toggling emoji reactions on user, runless agent, and attached-turn messages causes 0px vertical layout shift (${viewport.name})`, async ({ page, request }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.emulateMedia({ reducedMotion: "reduce" });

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
        adapterType: "claude_local",
        runner: "legacy",
        adapterConfig: { command: "/usr/bin/false" },
        runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
      },
    }));
    const chat = await json(await request.post(`${base}/chats/${agent.id}`, { data: {} }));

    // Create a real comment first so we get the authenticated viewer's exact authorUserId.
    const realComment = await json(await request.post(`/api/issues/${chat.id}/comments`, {
      data: {
        body: "Check this layout when reactions appear.",
        clientRequestId: `reaction-layout-${viewport.name}-${Date.now()}`,
      },
    }));
    const viewerUserId = realComment.authorUserId as string;

    const userCommentId = "11111111-1111-4111-8111-111111111111";
    const agentCommentId = "22222222-2222-4222-8222-222222222222";
    const attachedTurnRunId = "55555555-5555-4555-8555-555555555555";
    const attachedAgentCommentId = "33333333-3333-4333-8333-333333333333";
    const followUpCommentId = "44444444-4444-4444-8444-444444444444";

    // Anchor mock timestamps slightly after page-open time so AgentChat's
    // compactHistory deferral (`toMs(run.createdAt) <= openedAt`) does not skip
    // fetching the settled attached turn's persisted log on initial render.
    const baseMs = Date.now() + 60_000;
    const isoAt = (offsetSeconds: number) => new Date(baseMs + offsetSeconds * 1000).toISOString();

    const settledRunLogContent =
      [
        JSON.stringify({
          ts: isoAt(7),
          stream: "stdout",
          chunk: `${JSON.stringify({
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tool-read-1",
                  name: "Read",
                  input: { file_path: "ui/src/components/task-chat/TaskChatBubble.tsx" },
                },
              ],
            },
          })}\n`,
        }),
        JSON.stringify({
          ts: isoAt(8),
          stream: "stdout",
          chunk: `${JSON.stringify({
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-read-1",
                  content: "export function TaskChatBubble() {}",
                },
              ],
            },
          })}\n`,
        }),
      ].join("\n") + "\n";

    const settledRun = {
      runId: attachedTurnRunId,
      companyId: company.id,
      agentId: agent.id,
      agentName: agent.name,
      status: "succeeded",
      invocationSource: "assignment",
      adapterType: "claude_local",
      runtimeMode: "legacy",
      startedAt: isoAt(6),
      finishedAt: isoAt(9),
      createdAt: isoAt(6),
      updatedAt: isoAt(9),
      usageJson: null,
      resultJson: null,
      hasStoredOutput: true,
      hasLog: true,
      logRef: `${attachedTurnRunId}.ndjson`,
      logBytes: new TextEncoder().encode(settledRunLogContent).byteLength,
      workPreview: [{ at: isoAt(7), name: "Read", kind: "tool" as const }],
      contextSnapshot: { issueId: chat.id },
    };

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
        createdAt: isoAt(0),
        updatedAt: isoAt(0),
        authorType: "user",
        reactions: reactionsByComment.get(userCommentId) ?? [],
      },
      {
        id: agentCommentId,
        companyId: company.id,
        issueId: chat.id,
        authorAgentId: agent.id,
        authorUserId: null,
        body: "Runless response that should not shift tools or messages below it.",
        createdAt: isoAt(5),
        updatedAt: isoAt(5),
        authorType: "agent",
        reactions: reactionsByComment.get(agentCommentId) ?? [],
      },
      {
        id: attachedAgentCommentId,
        companyId: company.id,
        issueId: chat.id,
        authorAgentId: agent.id,
        authorUserId: null,
        createdByRunId: attachedTurnRunId,
        runId: attachedTurnRunId,
        body: "Attached-turn response whose summary row and expanded tools should not shift.",
        createdAt: isoAt(10),
        updatedAt: isoAt(10),
        authorType: "agent",
        reactions: reactionsByComment.get(attachedAgentCommentId) ?? [],
      },
      {
        id: followUpCommentId,
        companyId: company.id,
        issueId: chat.id,
        authorAgentId: null,
        authorUserId: viewerUserId,
        body: "Following message sentinel.",
        createdAt: isoAt(12),
        updatedAt: isoAt(12),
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
          recentRuns: [settledRun],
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
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/runs(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: [settledRun] });
    });
    await page.route(new RegExp(`/api/heartbeat-runs/${attachedTurnRunId}/events(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: [] });
    });
    await page.route(new RegExp(`/api/heartbeat-runs/${attachedTurnRunId}/log(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const url = new URL(route.request().url());
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return route.fulfill({
        json: {
          runId: attachedTurnRunId,
          store: "local_file",
          logRef: `${attachedTurnRunId}.ndjson`,
          content: offset === 0 ? settledRunLogContent : "",
          nextOffset: new TextEncoder().encode(settledRunLogContent).byteLength,
        },
      });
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
    const runlessAgentRow = page.locator('[data-conversation-message="agent"]').first();
    const attachedAgentRow = page.locator('[data-conversation-message="agent"]').nth(1);
    await expect(runlessAgentRow).toBeVisible({ timeout: 20_000 });
    await expect(attachedAgentRow).toBeVisible();
    const ownRow = page.locator('[data-conversation-message="human"]').first();
    const followUpRow = page.locator('[data-conversation-message="human"]').last();
    await expect(ownRow).toBeVisible();
    await expect(followUpRow).toBeVisible();

    // Expand the attached turn's tool history so we also measure the expanded tool block directly below the summary row.
    const turnSummary = attachedAgentRow.getByTestId("task-chat-turn-summary");
    await expect(turnSummary).toBeVisible({ timeout: 20_000 });
    await turnSummary.click();
    const expandedFold = attachedAgentRow.locator('.tc-turn-fold[data-folded="false"]');
    await expect(expandedFold).toBeVisible();
    await expect(expandedFold).toContainText("Read files");

    // Wait for any CSS transition / layout pass on the expanded tool fold to settle before capturing baseline.
    await expect
      .poll(async () => {
        const a = await followUpRow.evaluate((el) => el.getBoundingClientRect().top);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const b = await followUpRow.evaluate((el) => el.getBoundingClientRect().top);
        return Math.abs(b - a);
      })
      .toBeLessThanOrEqual(0.5);

    const measure = () =>
      page.evaluate(() => {
        const humans = [...document.querySelectorAll<HTMLElement>('[data-conversation-message="human"]')];
        const agents = [...document.querySelectorAll<HTMLElement>('[data-conversation-message="agent"]')];
        const runlessAgent = agents[0];
        const attachedAgent = agents[1];
        const agentFooter = runlessAgent?.querySelector<HTMLElement>('[data-testid="task-chat-bubble-footer"]');
        const summary = attachedAgent?.querySelector<HTMLElement>('[data-testid="task-chat-turn-summary"]');
        const toolFold = attachedAgent?.querySelector<HTMLElement>('.tc-turn-fold[data-folded="false"]');
        if (!runlessAgent || !attachedAgent || !agentFooter || !summary || !toolFold || humans.length < 2) {
          throw new Error("Expected two human messages, one runless agent message, and one expanded attached-turn agent message");
        }
        // Measure relative to the first message in the thread so scroll-into-view during hover/click on narrow viewports
        // does not masquerade as a vertical layout shift.
        const anchorTop = humans[0]!.getBoundingClientRect().top;
        return {
          runlessAgentTop: runlessAgent.getBoundingClientRect().top - anchorTop,
          runlessFooterTop: agentFooter.getBoundingClientRect().top - anchorTop,
          attachedSummaryTop: summary.getBoundingClientRect().top - anchorTop,
          attachedToolFoldTop: toolFold.getBoundingClientRect().top - anchorTop,
          followUpTop: humans[humans.length - 1]!.getBoundingClientRect().top - anchorTop,
        };
      });

    const baseline = await measure();

    // 1. Add and remove a 👍 reaction on the runless agent response -> 0px shift on its footer and messages below.
    await runlessAgentRow.hover();
    await runlessAgentRow.getByTestId("task-chat-react").click();
    await page.getByRole("button", { name: "React with 👍" }).click();
    const runlessReaction = runlessAgentRow.getByTestId("task-chat-reactions").getByRole("button", { name: /👍/ });
    await expect(runlessReaction).toBeVisible();

    const afterRunlessReact = await measure();
    expect(Math.abs(afterRunlessReact.runlessFooterTop - baseline.runlessFooterTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterRunlessReact.attachedSummaryTop - baseline.attachedSummaryTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterRunlessReact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    await runlessReaction.click();
    await expect(runlessAgentRow.getByTestId("task-chat-reactions")).toHaveCount(0);

    const afterRunlessUnreact = await measure();
    expect(Math.abs(afterRunlessUnreact.runlessFooterTop - baseline.runlessFooterTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterRunlessUnreact.attachedSummaryTop - baseline.attachedSummaryTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterRunlessUnreact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    // 2. Add and remove a 👍 reaction on the settled attached-turn response -> 0px shift on summary, expanded tools, and following message.
    await attachedAgentRow.hover();
    await attachedAgentRow.getByTestId("task-chat-react").click();
    await page.getByRole("button", { name: "React with 👍" }).click();
    const attachedReaction = attachedAgentRow.getByTestId("task-chat-reactions").getByRole("button", { name: /👍/ });
    await expect(attachedReaction).toBeVisible();

    const afterAttachedReact = await measure();
    expect(Math.abs(afterAttachedReact.attachedSummaryTop - baseline.attachedSummaryTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterAttachedReact.attachedToolFoldTop - baseline.attachedToolFoldTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterAttachedReact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    await attachedReaction.click();
    await expect(attachedAgentRow.getByTestId("task-chat-reactions")).toHaveCount(0);

    const afterAttachedUnreact = await measure();
    expect(Math.abs(afterAttachedUnreact.attachedSummaryTop - baseline.attachedSummaryTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterAttachedUnreact.attachedToolFoldTop - baseline.attachedToolFoldTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterAttachedUnreact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    // 3. Add and remove a 👍 reaction on the viewer's own blue bubble -> 0px shift on messages below.
    await ownRow.hover();
    await ownRow.getByTestId("task-chat-react").click();
    await page.getByRole("button", { name: "React with 👍" }).click();
    const ownReaction = ownRow.getByTestId("task-chat-reactions").getByRole("button", { name: /👍/ });
    await expect(ownReaction).toBeVisible();

    const afterOwnReact = await measure();
    expect(Math.abs(afterOwnReact.runlessAgentTop - baseline.runlessAgentTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterOwnReact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    await ownReaction.click();
    await expect(ownRow.getByTestId("task-chat-reactions")).toHaveCount(0);

    const afterOwnUnreact = await measure();
    expect(Math.abs(afterOwnUnreact.runlessAgentTop - baseline.runlessAgentTop)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(afterOwnUnreact.followUpTop - baseline.followUpTop)).toBeLessThanOrEqual(0.5);

    // 4. Adding multiple reactions on a message wraps cleanly without horizontal overflow.
    for (const emoji of ["👍", "❤️", "🎉", "😄"]) {
      await runlessAgentRow.hover();
      await runlessAgentRow.getByTestId("task-chat-react").click();
      await page.getByRole("button", { name: `React with ${emoji}` }).click();
    }
    await expect(runlessAgentRow.getByTestId("task-chat-reactions").locator("button")).toHaveCount(4);
    const hasOverflow = await runlessAgentRow.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(hasOverflow).toBe(false);
  });
}
