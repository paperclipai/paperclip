import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { idle, json, send, setup } from "./agent-chat.shared";

test.use({ trace: "retain-on-failure" });
test.setTimeout(120_000);

const editor = (page: Page) =>
  page.getByTestId("task-chat-composer-input").last().locator('[contenteditable="true"],textarea').first();
const undoButtons = (page: Page) => page.getByTestId("task-chat-undo-message");
const hold = `fixture:${Buffer.from(JSON.stringify({ action: "hold" })).toString("base64url")}`;

async function undo(page: Page) {
  await undoButtons(page).click();
  const dialog = page.getByTestId("undo-message-dialog");
  await expect(dialog).toContainText("Only the conversation is undone.");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(dialog).toHaveCount(0, { timeout: 45_000 });
}

test("a stopped or answered message goes back to the composer, and the agent forgets it", async ({ page, request }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-undo-browser-"));
  const f = await setup(request);
  try {
    const owner = await json(await request.post(`/api/companies/${f.company.id}/agents`, { data: {
      name: "Undo fixture", role: "engineer", adapterType: "claude_local", runner: "legacy",
      adapterConfig: {
        engine: "acp", cwd: root, stateDir: path.join(root, "state"),
        // Holds its first turn until it is stopped, then answers every later one.
        agentCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.resolve("scripts/mcp-fixtures/servers/acp-stop-agent.mjs"))}`,
        // The ACP fixture has no provider login. Use a fixture key to keep setup offline.
        env: { ANTHROPIC_API_KEY: "acp-stop-fixture-key", PAPERCLIP_STOP_FIXTURE_ROOT: root, PAPERCLIP_STOP_FIXTURE_FINISH_TASK: "1" },
      },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    } }));
    await expect.poll(async () => (await json(await request.get(`/api/agents/${owner.id}`))).lifecycleState,
      { timeout: 45_000 }).toBe("ready");
    const issue = await json(await request.post(`/api/companies/${f.company.id}/issues`, { data: {
      title: "Paint the shed", status: "backlog", assigneeAgentId: owner.id,
    } }));
    const attachments = async () => json(await request.get(`/api/issues/${issue.id}/attachments`));
    const prompts = async () => (await readFile(path.join(root, "prompts"), "utf8").catch(() => ""))
      .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const idleTask = () => expect.poll(async () =>
      (await json(await request.get(`/api/issues/${issue.id}/live-runs`))).length, { timeout: 45_000 }).toBe(0);

    // Send a message with a file, then stop the agent.
    await page.goto(`/${f.company.issuePrefix}/issues/${issue.identifier}`);
    await page.locator('input[type="file"]').last().setInputFiles({
      name: "brief.txt", mimeType: "text/plain", buffer: Buffer.from("The brief"),
    });
    const chips = page.getByTestId("task-chat-composer-attachments");
    await expect(chips).toContainText("brief.txt");
    await expect.poll(async () => (await attachments()).length).toBe(1);
    await send(page, "Paint the shed crimson");
    await expect.poll(async () => (await prompts()).length, { timeout: 45_000 }).toBe(1);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await idleTask();

    // Cancel changes nothing.
    await undoButtons(page).click();
    await page.getByTestId("undo-message-dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(undoButtons(page)).toHaveCount(1);

    await undo(page);
    await expect(editor(page)).toHaveText("Paint the shed crimson");
    await expect(editor(page)).toBeFocused();
    await expect(chips).toContainText("brief.txt");
    await expect(undoButtons(page)).toHaveCount(0);
    // The stopped attempt is not offered for a retry once its message is gone.
    await expect(page.getByTestId("task-execution-retry")).toHaveCount(0);

    // Change the message and send it again, with the same file.
    await editor(page).fill("Paint the shed green");
    await expect(editor(page)).toHaveText("Paint the shed green");
    await page.getByTestId("task-chat-composer-send").last().click();
    const reply = page.getByText("Answered the pending follow-up once.", { exact: false });
    await expect(reply).toBeVisible({ timeout: 45_000 });
    await idleTask();
    const comments = await json(await request.get(`/api/issues/${issue.id}/comments`));
    const resent = comments.find((comment: any) => comment.authorUserId && comment.body.includes("shed green"));
    expect(await attachments()).toMatchObject([{ issueCommentId: resent.id }]);

    // Undo after the agent has answered removes the answer too.
    await undo(page);
    await expect(editor(page)).toHaveText("Paint the shed green");
    await expect(chips).toContainText("brief.txt");
    await expect(reply).toHaveCount(0);
    await editor(page).fill("Paint the shed blue");
    await expect(editor(page)).toHaveText("Paint the shed blue");
    await page.getByTestId("task-chat-composer-send").last().click();
    await expect(reply).toBeVisible({ timeout: 45_000 });
    await idleTask();

    // Each turn after an undo starts a session that never saw the undone message.
    const sent = (await prompts()).map((prompt) => ({ sessionId: prompt.sessionId, text: JSON.stringify(prompt.prompt) }));
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((prompt) => prompt.sessionId)).size).toBe(3);
    expect(sent[0].text).toContain("crimson");
    expect(sent[1].text).toContain("green");
    expect(sent[1].text).not.toContain("crimson");
    expect(sent[2].text).toContain("blue");
    expect(sent[2].text).not.toMatch(/crimson|green/);

    // Both undos are on record in the company's activity log.
    await page.goto(`/${f.company.issuePrefix}/activity`);
    await expect(page.getByText(/undid their last message/)).toHaveCount(2);
  } finally {
    await f.restore();
    await rm(root, { recursive: true, force: true });
  }
});

test("undo stops a working agent, keeps earlier turns and what the person has typed since", async ({ page, request }) => {
  const f = await setup(request);
  try {
    await page.goto(f.route);
    await send(page, "First question");
    const earlier = page.getByText("Reply generation 0: First question", { exact: true });
    await expect(earlier).toBeVisible({ timeout: 45_000 });
    const chat = await idle(request, f.chatPath);
    await send(page, hold);
    const working = page.getByText("Provider is streaming and ready to stop.", { exact: true });
    await expect(working).toBeVisible({ timeout: 45_000 });
    await editor(page).fill("A newer thought");

    // Only the last message has the button.
    await expect(undoButtons(page)).toHaveCount(1);
    await undoButtons(page).click();
    await expect(page.getByTestId("undo-message-dialog")).toContainText("will be stopped first");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("undo-message-dialog")).toHaveCount(0, { timeout: 45_000 });
    expect(await json(await request.get(`/api/issues/${chat.id}/live-runs`))).toHaveLength(0);

    // The draft survives a reload, and the undone turn does not come back.
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(editor(page)).toContainText(hold);
      await expect(editor(page)).toContainText("A newer thought");
      await expect(earlier).toBeVisible();
      await expect(working).toHaveCount(0);
      await expect(page.getByTestId("task-execution-retry")).toHaveCount(0);
    }
  } finally { await f.restore(); }
});
