import { test, expect, request as pwRequest, type APIRequestContext, type Page } from "@playwright/test";
import { seedReturningAnnouncementVisit } from "./helpers/announcement-visit";

/**
 * E2E (N-13): the in-app announcement well ("Introducing Connectors" upsell)
 *
 * stays hidden while a new company's onboarding first task is open, so it
 * cannot cover the onboarding questions or the account menu in the user's
 * first session. Placement (never covering the account menu once shown) is
 * covered by announcement-placement.spec.ts.
 */

const PORT = Number(process.env.PAPERCLIP_E2E_PORT ?? 3199);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ANNOUNCEMENT_ID = "2026-12-17-slack";
const SETTLE_WAIT_MS = 4_500; // ANNOUNCEMENT_SETTLE_MS (3 s) plus slack.
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function createCompany(board: APIRequestContext, name: string) {
  const res = await board.post(`${BASE_URL}/api/companies`, { data: { name: `${name}-${Date.now()}` } });
  if (!res.ok()) throw new Error(`POST /api/companies → ${res.status()}: ${await res.text()}`);
  const company = await res.json();
  // A company without agents lands on "Create your first agent"; add one so the normal shell renders.
  const agentRes = await board.post(`${BASE_URL}/api/companies/${company.id}/agents`, {
    data: { name: "Chief of staff", role: "ceo", adapterType: "process", adapterConfig: { command: "true" } },
  });
  if (!agentRes.ok()) throw new Error(`POST agents → ${agentRes.status()}: ${await agentRes.text()}`);
  const agent = await agentRes.json();
  return { agentId: agent.id as string, id: company.id as string, prefix: (company.issuePrefix ?? company.prefix) as string };
}

async function createIssue(board: APIRequestContext, companyId: string, data: Record<string, unknown>) {
  const res = await board.post(`${BASE_URL}/api/companies/${companyId}/issues`, { data });
  if (!res.ok()) throw new Error(`POST issues → ${res.status()}: ${await res.text()}`);
  return res.json() as Promise<{ id: string; identifier: string; originKind: string | null }>;
}

async function mockAnnouncementFeed(page: Page, eligibleCompanies: Set<string>) {
  await page.route(url => url.pathname === "/api/announcements/current", (route) => {
    const companyId = new URL(route.request().url()).searchParams.get("companyId");
    return route.fulfill({ json: companyId && eligibleCompanies.has(companyId) ? {
      id: ANNOUNCEMENT_ID,
      eyebrow: "Introducing Slack",
      title: "Chat with any agent in Slack",
      description: "Mention your agents in Slack and follow the work in Paperclip.",
      image: { path: `assets/${"a".repeat(64)}.png`, alt: "Two Paperclip agents chatting in Slack." },
      primaryAction: { kind: "route", label: "Connect Slack", path: "/apps" },
    } : null });
  });
  await page.route(`**/api/announcements/${ANNOUNCEMENT_ID}/image`, (route) =>
    route.fulfill({ contentType: "image/png", body: ONE_PIXEL_PNG }));
  await page.route(`**/api/announcements/${ANNOUNCEMENT_ID}/dismiss`, (route) => route.fulfill({ status: 204 }));
  await page.route("**/api/workspace-preferences/me", (route) => route.fulfill({ json: {
    userId: "local-board", coordinatorWorkspaceEnabled: false, updatedAt: null,
  } }));
}

test.describe("Announcement well (N-13)", () => {
  let board: APIRequestContext;
  const companyIds: string[] = [];

  test.beforeAll(async () => {
    board = await pwRequest.newContext({ baseURL: BASE_URL });
  });

  test.afterAll(async () => {
    for (const id of companyIds) await board.delete(`${BASE_URL}/api/companies/${id}`).catch(() => {});
    await board.dispose();
  });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test("Slack stays hidden until both an idle return and real task creation", async ({ page }) => {
    const eligible = new Set<string>();
    await mockAnnouncementFeed(page, eligible);
    const company = await createCompany(board, "E2E-Chat-Onboarding");
    companyIds.push(company.id);
    const start = await board.post(`${BASE_URL}/api/companies/${company.id}/chats/${company.agentId}/onboarding`, { data: {} });
    expect(start.ok(), await start.text()).toBe(true);
    const path = `/${company.prefix}/chats/${company.agentId}`;
    const well = page.getByRole("complementary", { name: "Paperclip announcements" });
    await page.clock.install();
    for (const navigate of [() => page.goto(path), () => page.reload()]) {
      await Promise.all([page.waitForResponse("**/api/announcements/current"), navigate()]);
      await page.clock.fastForward(SETTLE_WAIT_MS);
      await expect(well).toHaveCount(0);
    }
    await expect(page.getByRole("link", { name: "Connect apps", exact: true })).toHaveAttribute("href", /\/apps/);
    const now = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(now + 30 * 60_000);
    const returned = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/announcements/current" && url.searchParams.get("companyId") === company.id;
    });
    await page.keyboard.press("Shift");
    expect(await (await returned).json()).toBeNull();
    await page.clock.fastForward(SETTLE_WAIT_MS);
    await expect(well).toHaveCount(0);

    await createIssue(board, company.id, { title: "Draft a launch email", status: "backlog" });
    eligible.add(company.id);
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/announcements/current"),
      page.reload(),
    ]);
    await page.clock.fastForward(SETTLE_WAIT_MS);
    await expect(well.getByRole("link", { name: "Connect Slack" })).toBeVisible();
  });

  test("an open legacy onboarding task hides Slack even after real task creation", async ({ page }) => {
    await seedReturningAnnouncementVisit(page, { alreadyReturned: true });
    const eligible = new Set<string>();
    await mockAnnouncementFeed(page, eligible);
    const company = await createCompany(board, "E2E-N13-Onboarding");
    companyIds.push(company.id);
    const firstTask = await createIssue(board, company.id, {
      title: "Plan our launch", status: "todo", onboardingFirstTask: true,
    });
    expect(firstTask.originKind).toBe("onboarding_first_task");
    await createIssue(board, company.id, { title: "Draft a launch email", status: "backlog" });
    eligible.add(company.id);

    const eventsPath = `/api/companies/${company.id}/events/ws`;
    await page.addInitScript((path) => {
      const sockets: WebSocket[] = [];
      const browser = window as Window & { onboardingEventSockets?: WebSocket[] };
      browser.onboardingEventSockets = sockets;
      window.WebSocket = class extends window.WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (new URL(this.url).pathname === path) sockets.push(this);
        }
      };
    }, eventsPath);
    const readOnboardingTask = (status: "todo" | "done") => page.waitForResponse(async response => {
      const url = new URL(response.url());
      if (!response.ok() || url.pathname !== `/api/companies/${company.id}/issues`
        || url.searchParams.get("originKind") !== "onboarding_first_task" || url.searchParams.get("view") !== "index") return false;
      const tasks = await response.json() as Array<{ id: string; status: string }>;
      return tasks.some(task => task.id === firstTask.id && task.status === status);
    });
    await Promise.all([
      readOnboardingTask("todo"),
      page.goto(`/${company.prefix}/issues/${firstTask.identifier}`),
    ]);
    await expect(page.getByRole("button", { name: "Open account menu" })).toBeVisible();
    await page.waitForTimeout(SETTLE_WAIT_MS);
    await page.screenshot({ path: test.info().outputPath("onboarding-task.png") });
    const well = page.getByRole("complementary", { name: "Paperclip announcements" });
    await expect(well).toHaveCount(0);

    // A status change from a different request is delivered through the
    // company's live socket. Wait for its handshake before sending the update.
    await page.bringToFront();
    await page.waitForFunction(() => {
      const browser = window as Window & { onboardingEventSockets?: WebSocket[] };
      return document.visibilityState === "visible" &&
        browser.onboardingEventSockets?.some((socket) => socket.readyState === WebSocket.OPEN);
    }, undefined, { timeout: 10_000 });

    // Positive control on the same page: once onboarding finishes, the same
    // mocked announcement renders without a reload. This proves the absence
    // above comes from the onboarding gate, not from a broken feed mock.
    await Promise.all([
      readOnboardingTask("done"),
      (async () => {
        const finish = await board.patch(`${BASE_URL}/api/issues/${firstTask.id}`, { data: { status: "done" } });
        if (!finish.ok()) throw new Error(`PATCH issue → ${finish.status()}: ${await finish.text()}`);
      })(),
    ]);
    await expect(well).toBeVisible({ timeout: 20_000 });
    await expect(well.getByRole("link", { name: "Connect Slack" })).toBeVisible();
  });
});
