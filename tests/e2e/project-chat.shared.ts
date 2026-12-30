import path from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import type { ProjectChatTimelineEntry, ProjectChatTimelinePage } from "@paperclipai/shared";
import { json } from "./agent-chat.shared";

export const PROJECT_CHATS_STORAGE_KEY = "paperclip.experimental-project-based-chats";
export const PEOPLE_ONLY = "Only people";

export async function createProjectChat(request: APIRequestContext, companyId: string, names: string[]) {
  for (const name of names) {
    await json(await request.post(`/api/companies/${companyId}/agents`, { data: {
      name,
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: [path.resolve("tests/e2e/fixtures/project-chat-agent.mjs")], graceSec: 1 },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    } }));
  }
  return json(await request.post(`/api/companies/${companyId}/projects`, { data: { name: "Website relaunch" } }));
}

export const recipient = (page: Page) => page.getByTestId("project-chat-recipient").filter({ visible: true }).first();
export const composerInput = (page: Page) =>
  page.locator('[data-testid="task-chat-composer-stack"] [contenteditable="true"]').filter({ visible: true }).first();

export async function openProjectChat(page: Page, url: string) {
  await page.addInitScript((key) => localStorage.setItem(key, "true"), PROJECT_CHATS_STORAGE_KEY);
  await page.goto(url);
  await expect(recipient(page)).toBeVisible({ timeout: 30_000 });
}

export async function sendTo(page: Page, name: string) {
  await recipient(page).click();
  await page.getByPlaceholder("Send to…").fill(name);
  await page.keyboard.press("Enter");
  await expect(recipient(page)).toContainText(name);
}

export async function say(page: Page, text: string) {
  await composerInput(page).click();
  await page.keyboard.type(text);
  await page.getByRole("button", { name: "Send", exact: true }).filter({ visible: true }).click();
  await expect(composerInput(page)).not.toContainText(text);
}

export async function readWholeChat(request: APIRequestContext, projectId: string) {
  let entries: ProjectChatTimelineEntry[] = [];
  let cursor: string | null = null;
  let working = false;
  do {
    const page: ProjectChatTimelinePage = await json(await request.get(`/api/projects/${projectId}/chat-timeline`, {
      params: cursor ? { cursor } : {},
    }));
    working ||= page.lanes.some((lane) => lane.working);
    entries = [...page.entries, ...entries];
    cursor = page.nextCursor;
  } while (cursor);
  return { entries, working };
}

export interface SentMessage {
  author: string;
  to: string;
  text: string;
}

export function chatProblems(entries: ProjectChatTimelineEntry[], sent: SentMessage[]) {
  const problems: string[] = [];
  for (const message of sent) {
    const copies = entries.filter((entry) => entry.author.type === "user" && entry.body === message.text);
    const [stored] = copies;
    if (copies.length !== 1 || !stored) {
      problems.push(`${message.text}: stored ${copies.length} times`);
      continue;
    }
    const to = stored.recipient.type === "people" ? PEOPLE_ONLY : stored.recipient.name;
    if (to !== message.to) problems.push(`${message.text}: went to ${to} instead of ${message.to}`);
    if (stored.author.name !== message.author) problems.push(`${message.text}: shown as written by ${stored.author.name}`);
    const answers = entries.filter((entry) => entry.author.type === "agent" && entry.body.includes(`[${stored.id}]`));
    const expected = message.to === PEOPLE_ONLY ? 0 : 1;
    if (answers.length !== expected) problems.push(`${message.text}: answered ${answers.length} times`);
    for (const answer of answers) {
      if (answer.author.name !== message.to || answer.recipient.id !== stored.author.id || answer.laneId !== stored.laneId) {
        problems.push(`${message.text}: answered by ${answer.author.name} for ${answer.recipient.name}`);
      }
    }
  }
  return problems;
}
