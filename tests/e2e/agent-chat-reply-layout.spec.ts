import { expect, test, type APIResponse, type Page } from "@playwright/test";

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "narrow", width: 390, height: 664 },
] as const;

for (const viewport of VIEWPORTS) {
  test(`reply reference replaces reserved coordinator spacer without shifting agent header (${viewport.name})`, async ({ page, request }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });

    const company = await json(await request.post("/api/companies", {
      data: { name: `Reply Layout ${viewport.name} ${Date.now()}` },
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
    const childTaskA = await json(await request.post(`${base}/issues`, {
      data: {
        title: "Fix root cause of task monitors getting stuck in deferral loop on chat conversations",
        status: "done",
      },
    }));
    const childTaskB = await json(await request.post(`${base}/issues`, {
      data: {
        title: "Verify reply reference layout stability across desktop and mobile viewports",
        status: "todo",
      },
    }));

    // Two user messages so replying to userComment1 is not suppressed as immediately preceding.
    const userComment1 = {
      id: "comment-user-1",
      companyId: company.id,
      issueId: chat.id,
      authorAgentId: null,
      authorUserId: "user-alex",
      body: "can we fix the root cause please so that monitors do not get stuck in a deferral loop",
      createdAt: "2026-12-29T05:00:00.000Z",
      updatedAt: "2026-12-29T05:00:00.000Z",
      authorType: "user",
    };
    const userComment2 = {
      id: "comment-user-2",
      companyId: company.id,
      issueId: chat.id,
      authorAgentId: null,
      authorUserId: "user-alex",
      body: "also let me know once the monitor fix is deployed",
      createdAt: "2026-12-29T05:00:02.000Z",
      updatedAt: "2026-12-29T05:00:02.000Z",
      authorType: "user",
    };

    const baseAgentComment = {
      id: "comment-agent-1",
      companyId: company.id,
      issueId: chat.id,
      authorAgentId: agent.id,
      authorUserId: null,
      body: "Started investigating the monitor deferral loop.",
      createdAt: "2026-12-29T05:00:05.000Z",
      updatedAt: "2026-12-29T05:00:05.000Z",
      authorType: "agent",
    };

    // Existing handoffs created before the user prompt so attaching reportCommentIds / reportingRunId
    // only updates the reply reference slot without inserting a new standalone card between userComment2 and the agent turn.
    const baseHandoffA = {
      id: "handoff-1",
      issueId: childTaskA.id,
      identifier: childTaskA.identifier,
      title: childTaskA.title,
      status: childTaskA.status,
      priority: "medium",
      createdAt: "2026-12-29T04:59:50.000Z",
      updatedAt: "2026-12-29T05:00:05.000Z",
    };
    const baseHandoffB = {
      id: "handoff-2",
      issueId: childTaskB.id,
      identifier: childTaskB.identifier,
      title: childTaskB.title,
      status: childTaskB.status,
      priority: "medium",
      createdAt: "2026-12-29T04:59:55.000Z",
      updatedAt: "2026-12-29T05:00:05.000Z",
    };

    let mockComments: Record<string, unknown>[] = [userComment1, userComment2, baseAgentComment];
    let mockHandoffs: Record<string, unknown>[] = [];
    let mockRuns: Record<string, unknown>[] = [];

    const chatRefPattern = [chat.id, chat.identifier]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");

    const recentCommentsPayload = () => ({
      comments: mockComments,
      latestCommentId: mockComments.length ? mockComments[mockComments.length - 1]!.id : null,
      oldestCommentId: mockComments.length ? mockComments[0]!.id : null,
      hasMore: false,
    });

    await page.route("**/api/companies/by-prefix/*/chats/*/bootstrap**", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const payload = await response.json();
      const runningRuns = mockRuns.filter((run) => run.status === "running");
      if (payload?.bootstrap) {
        payload.bootstrap = {
          ...payload.bootstrap,
          recentComments: recentCommentsPayload(),
          recentRuns: mockRuns,
          liveRuns: runningRuns,
          activeRun: runningRuns[0] ?? null,
        };
      }
      return route.fulfill({ response, json: payload });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/comments(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: mockComments });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/recent-comments(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: recentCommentsPayload() });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/chat-handoffs(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({
        json: {
          items: mockHandoffs,
          nextCursor: null,
        },
      });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/runs(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: mockRuns });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/live-runs(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: mockRuns.filter((run) => run.status === "running") });
    });
    await page.route(new RegExp(`/api/issues/(?:${chatRefPattern})/active-run(?:\\?|$)`), (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: mockRuns.find((run) => run.status === "running") ?? null });
    });
    await page.route(`**/api/companies/${company.id}/live-runs**`, (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: mockRuns.filter((run) => run.status === "running") });
    });

    const routePath = `/${company.issuePrefix}/chats/${agent.id}`;

    // Measure the agent header's offset below the immediately preceding human message (`userComment2`).
    // Using a content-space anchor keeps measurements independent of viewport scroll anchoring.
    async function loadAndMeasureHeaderOffset(p: Page, headerTestId: "task-chat-agent-identity" | "task-chat-runner-identity-row") {
      await p.goto(routePath);
      const header = p.getByTestId(headerTestId).first();
      await expect(header).toBeVisible({ timeout: 20_000 });
      const prevHuman = p.locator('[data-conversation-message="human"]').last();
      await expect(prevHuman).toBeVisible();
      const [headerBox, prevHumanBox] = await Promise.all([header.boundingBox(), prevHuman.boundingBox()]);
      expect(headerBox).toBeTruthy();
      expect(prevHumanBox).toBeTruthy();
      return {
        headerBox: headerBox!,
        offsetFromPrevMessage: headerBox!.y - (prevHumanBox!.y + prevHumanBox!.height),
      };
    }

    // 1. Baseline: spacer reserved above agent identity when no reply reference exists yet.
    const baseline = await loadAndMeasureHeaderOffset(page, "task-chat-agent-identity");
    const spacer = page.getByTestId("task-chat-reply-slot-spacer").first();
    await expect(spacer).toBeVisible();
    const spacerBox = await spacer.boundingBox();
    expect(spacerBox).toBeTruthy();
    expect(Math.abs(spacerBox!.height - 28)).toBeLessThanOrEqual(1);
    expect(spacerBox!.y + spacerBox!.height).toBeLessThanOrEqual(baseline.headerBox.y + 1);

    // 2. User-message reply reference (MessageReplyLine) replaces spacer with 0px shift.
    mockComments = [
      userComment1,
      userComment2,
      { ...baseAgentComment, replyToCommentId: userComment1.id },
    ];
    const replyLineMetrics = await loadAndMeasureHeaderOffset(page, "task-chat-agent-identity");
    const replyLine = page.getByTestId("task-chat-reply-line").first();
    await expect(replyLine).toBeVisible();
    await expect(page.getByTestId("task-chat-reply-slot-spacer")).toHaveCount(0);
    const replyLineBox = await replyLine.boundingBox();
    expect(replyLineBox).toBeTruthy();
    expect(replyLineBox!.y + replyLineBox!.height).toBeLessThanOrEqual(replyLineMetrics.headerBox.y + 1);
    expect(Math.abs(replyLineMetrics.offsetFromPrevMessage - baseline.offsetFromPrevMessage)).toBeLessThanOrEqual(1);
    const replyAvatarBox = await page.getByTestId("task-chat-agent-avatar").first().boundingBox();
    const replyConnectorBox = await page.getByTestId("message-connector").first().boundingBox();
    expect(replyAvatarBox).toBeTruthy();
    expect(replyConnectorBox).toBeTruthy();
    // Vertical breathing room between connector stem bottom and avatar container top (pb-1.5 = 6px).
    expect(replyAvatarBox!.y - (replyConnectorBox!.y + replyConnectorBox!.height)).toBeGreaterThanOrEqual(5);
    // Horizontal centering: vertical stem sits at x=2 inside the 16px SVG, centered over the 20px avatar slot.
    expect(Math.abs((replyConnectorBox!.x + 2) - (replyAvatarBox!.x + replyAvatarBox!.width / 2))).toBeLessThanOrEqual(1.5);

    // 3. Single reported task (ReportedTaskRows) replaces spacer with 0px shift.
    mockComments = [userComment1, userComment2, baseAgentComment];
    mockHandoffs = [{ ...baseHandoffA, reportCommentIds: [baseAgentComment.id] }];
    const reportedSingleMetrics = await loadAndMeasureHeaderOffset(page, "task-chat-agent-identity");
    const reportedSingle = page.getByTestId("reported-task-rows").first();
    await expect(reportedSingle).toBeVisible();
    await expect(page.getByTestId("task-chat-reply-slot-spacer")).toHaveCount(0);
    const reportedSingleBox = await reportedSingle.boundingBox();
    expect(reportedSingleBox).toBeTruthy();
    expect(reportedSingleBox!.y + reportedSingleBox!.height).toBeLessThanOrEqual(reportedSingleMetrics.headerBox.y + 1);
    expect(Math.abs(reportedSingleMetrics.offsetFromPrevMessage - baseline.offsetFromPrevMessage)).toBeLessThanOrEqual(1);

    // 4. Grouped reported tasks (TaskCountToggle) replaces spacer with 0px shift.
    mockHandoffs = [
      { ...baseHandoffA, reportCommentIds: [baseAgentComment.id] },
      { ...baseHandoffB, reportCommentIds: [baseAgentComment.id] },
    ];
    const reportedGroupedMetrics = await loadAndMeasureHeaderOffset(page, "task-chat-agent-identity");
    await expect(page.getByTestId("task-count-toggle").first()).toBeVisible();
    expect(Math.abs(reportedGroupedMetrics.offsetFromPrevMessage - baseline.offsetFromPrevMessage)).toBeLessThanOrEqual(1);

    // 5. Source task (FromTaskLine) replaces spacer with 0px shift.
    mockHandoffs = [];
    mockComments = [
      userComment1,
      userComment2,
      {
        ...baseAgentComment,
        metadata: {
          version: 1,
          chatMessage: {
            sourceTaskId: childTaskA.id,
            sourceTaskIdentifier: childTaskA.identifier,
          },
        },
      },
    ];
    const sourceTaskMetrics = await loadAndMeasureHeaderOffset(page, "task-chat-agent-identity");
    const fromTaskLine = page.getByTestId("from-task-line").first();
    await expect(fromTaskLine).toBeVisible();
    await expect(page.getByTestId("task-chat-reply-slot-spacer")).toHaveCount(0);
    const fromTaskBox = await fromTaskLine.boundingBox();
    expect(fromTaskBox).toBeTruthy();
    expect(fromTaskBox!.y + fromTaskBox!.height).toBeLessThanOrEqual(sourceTaskMetrics.headerBox.y + 1);
    expect(Math.abs(sourceTaskMetrics.offsetFromPrevMessage - baseline.offsetFromPrevMessage)).toBeLessThanOrEqual(1);

    // 6. Live runner header -> FromTaskLine -> saved reply handoff preserves vertical header alignment.
    const liveRunId = "run-live-1";
    mockComments = [userComment1, userComment2];
    mockHandoffs = [];
    mockRuns = [
      {
        id: liveRunId,
        companyId: company.id,
        agentId: agent.id,
        agentName: agent.name,
        status: "running",
        invocationSource: "assignment",
        adapterType: "paperclip_runner",
        startedAt: "2026-12-29T05:00:03.000Z",
        finishedAt: null,
        createdAt: "2026-12-29T05:00:03.000Z",
        updatedAt: "2026-12-29T05:00:04.000Z",
        contextSnapshot: { issueId: chat.id },
      },
    ];
    const liveBefore = await loadAndMeasureHeaderOffset(page, "task-chat-runner-identity-row");
    const liveSpacer = page.getByTestId("task-chat-reply-slot-spacer").first();
    await expect(liveSpacer).toBeVisible();
    const liveSpacerBox = await liveSpacer.boundingBox();
    expect(liveSpacerBox).toBeTruthy();
    expect(liveSpacerBox!.y + liveSpacerBox!.height).toBeLessThanOrEqual(liveBefore.headerBox.y + 1);

    // Live run picks up a reporting task (FromTaskLine replaces spacer above runner header).
    mockHandoffs = [{ ...baseHandoffA, reportingRunId: liveRunId }];
    const liveWithFrom = await loadAndMeasureHeaderOffset(page, "task-chat-runner-identity-row");
    const liveFrom = page.getByTestId("from-task-line").first();
    await expect(liveFrom).toBeVisible();
    await expect(page.getByTestId("task-chat-reply-slot-spacer")).toHaveCount(0);
    const liveFromBox = await liveFrom.boundingBox();
    expect(liveFromBox).toBeTruthy();
    expect(liveFromBox!.y + liveFromBox!.height).toBeLessThanOrEqual(liveWithFrom.headerBox.y + 1);
    expect(Math.abs(liveWithFrom.offsetFromPrevMessage - liveBefore.offsetFromPrevMessage)).toBeLessThanOrEqual(1);

    // Saved handoff: run settles and saved agent bubble with replyTo replaces the live tail.
    mockRuns = [
      {
        ...mockRuns[0],
        status: "succeeded",
        finishedAt: "2026-12-29T05:00:05.000Z",
      },
    ];
    mockHandoffs = [];
    mockComments = [
      userComment1,
      userComment2,
      { ...baseAgentComment, runId: liveRunId, replyToCommentId: userComment1.id },
    ];
    const settled = await loadAndMeasureHeaderOffset(page, "task-chat-agent-identity");
    await expect(page.getByTestId("task-chat-reply-line").first()).toBeVisible();
    expect(Math.abs(settled.offsetFromPrevMessage - liveBefore.offsetFromPrevMessage)).toBeLessThanOrEqual(2);
  });
}
