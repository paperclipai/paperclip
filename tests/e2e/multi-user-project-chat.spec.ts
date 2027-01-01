import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { json } from "./agent-chat.shared";
import {
  chatProblems, composerInput, createProjectChat, openProjectChat, PEOPLE_ONLY, readWholeChat, recipient, say, sendTo,
  type SentMessage,
} from "./project-chat.shared";

const BASE = process.env.PAPERCLIP_E2E_BASE_URL ?? "http://127.0.0.1:3105";
const HOME = process.env.PAPERCLIP_E2E_DATA_DIR ?? process.env.PAPERCLIP_HOME;
const CONFIG = process.env.PAPERCLIP_E2E_CONFIG_PATH ?? path.resolve(".paperclip/config.json");
const SEED = Number(process.env.PAPERCLIP_E2E_CHAT_SEED ?? 1);
const TURNS = Number(process.env.PAPERCLIP_E2E_CHAT_TURNS ?? 14);
const AGENTS = ["Mayer", "Cliptoon", "Piper"];
const PEOPLE = ["Dana", "Sam", "Mia"];
const run = Date.now().toString(36);

test.setTimeout(240_000);

function randomFrom(seed: number) {
  let state = seed * 7919 + 1;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

function bootstrapInvite() {
  if (!HOME) throw new Error("Set PAPERCLIP_E2E_DATA_DIR or PAPERCLIP_HOME to the home folder of the server under test");
  const output = execFileSync("pnpm", ["--filter", "@paperclipai/db", "exec", "tsx",
    path.resolve("packages/db/scripts/create-auth-bootstrap-invite.ts"), "--config", CONFIG, "--base-url", BASE],
  { encoding: "utf8", env: { ...process.env, PAPERCLIP_HOME: HOME }, stdio: ["ignore", "pipe", "pipe"] });
  return output.trim().split("/invite/").at(-1)!;
}

async function signUp(browser: Browser, name: string) {
  const context = await browser.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  const page = await context.newPage();
  await json(await page.request.post("/api/auth/sign-up/email", {
    data: { name, email: `${name.toLowerCase()}-${run}@paperclip.local`, password: "paperclip-project-chat-password" },
  }));
  return page;
}

const acceptInvite = async (page: Page, token: string) =>
  json(await page.request.post(`/api/invites/${token}/accept`, { data: { requestType: "human" } }));

test("three people and three agents share one project chat without mixing anything up", async ({ browser }) => {
  const pages = await Promise.all(PEOPLE.map((name) => signUp(browser, name)));
  const [dana, sam, mia] = pages as [Page, Page, Page];
  await acceptInvite(dana, bootstrapInvite());
  const company = await json(await dana.request.post("/api/companies", { data: { name: `Project chat ${run}` } }));
  for (const page of [sam, mia]) {
    const invite = await json(await dana.request.post(`/api/companies/${company.id}/invites`, {
      data: { allowedJoinTypes: "human", humanRole: "operator" },
    }));
    await acceptInvite(page, invite.token ?? invite.inviteUrl.split("/invite/")[1]);
  }
  await json(await dana.request.patch("/api/instance/settings/experimental", {
    data: { enableAgentChat: true, enableClassicTaskInterface: false },
  }));
  const project = await createProjectChat(dana.request, company.id, AGENTS);
  const url = `/${company.issuePrefix}/projects/${project.id}`;
  await Promise.all(pages.map((page) => openProjectChat(page, url)));

  const sent: SentMessage[] = [];
  await test.step("people write at the same time, change agents, reload and lose their connection", async () => {
    await Promise.all(pages.map(async (page, person) => {
      const random = randomFrom(SEED * 10 + person);
      const targets = [...AGENTS, ...AGENTS, PEOPLE_ONLY];
      for (let turn = 0; turn < TURNS; turn += 1) {
        const event = random();
        if (event < 0.1) {
          await page.reload();
          await expect(recipient(page)).toBeVisible({ timeout: 30_000 });
        } else if (event < 0.2) {
          await page.context().setOffline(true);
          await page.waitForTimeout(300);
          await page.context().setOffline(false);
        }
        const to = targets[Math.floor(random() * targets.length)]!;
        await sendTo(page, to);
        const text = `${run} ${PEOPLE[person]} ${turn} end`;
        await say(page, text);
        sent.push({ author: PEOPLE[person]!, to, text });
      }
    }));
  });

  await test.step("everything is stored once, answered once, and answered by the right agent", async () => {
    await expect(async () => {
      const { entries, working } = await readWholeChat(dana.request, project.id);
      expect(working).toBe(false);
      expect(chatProblems(entries, sent)).toEqual([]);
    }).toPass({ timeout: 90_000 });
  });

  await test.step("everyone sees the newest messages exactly once", async () => {
    const { entries } = await readWholeChat(dana.request, project.id);
    const newest = entries.filter((entry) => entry.author.type === "user").slice(-6);
    for (const page of pages) {
      for (const entry of newest) {
        await expect(page.locator("[data-thread-anchor]").filter({ hasText: entry.body }).filter({ hasNotText: "answers" })).toHaveCount(1);
      }
    }
  });

  await test.step("only the person who wrote to an agent can steer that conversation", async () => {
    const timeline = await json(await sam.request.get(`/api/projects/${project.id}/chat-timeline`));
    const danas = timeline.lanes.find((lane: { userName: string }) => lane.userName === "Dana");
    const write = await sam.request.post(`/api/issues/${danas.issueId}/comments`, { data: { body: "taking over" } });
    expect(write.ok()).toBe(false);
    const change = await sam.request.patch(`/api/issues/${danas.issueId}`, { data: { title: "Mine now" } });
    expect(change.ok()).toBe(false);
    await expect(composerInput(sam)).toBeVisible();
  });
});
