import { expect, test } from "@playwright/test";
import { idle, json, send, setup } from "./agent-chat.shared";

test.use({ trace: "retain-on-failure" });
test.setTimeout(180_000);

for (const { asker, plan } of [
  { asker: "task", plan: "task-question-fixture" },
  { asker: "subtask", plan: "subtask-question" },
])
  test(`a question from a handed-off ${asker} is answered in the coordinator chat`, async ({ page, request }) => {
    const f = await setup(request);
    try {
      await page.goto(f.route);
      await send(page, { action: "handoff", name: "Welcome note", plan });
      const question = page.getByTestId("coordinator-chat-pending-question");
      await expect(question).toHaveCount(1, { timeout: 45_000 });
      await expect(question).toContainText("Who is the welcome note for?");
      await expect(question).toContainText("Alpha needs your input on");
      const chat = await json(await request.get(f.chatPath));
      const tasks = await json(await request.get(`/api/companies/${f.company.id}/issues`));
      const task = tasks.find((item: any) => !item.parentId);
      const asking = asker === "task" ? task : tasks.find((item: any) => item.parentId === task.id);
      await expect(question.getByRole("link", { name: new RegExp(asking.identifier) })).toHaveAttribute("href", new RegExp(`/issues/${asking.identifier}#interaction-`));

      await question.getByRole("radio", { name: "Garden club", exact: true }).click();
      await question.getByRole("button", { name: "Submit answers", exact: true }).click();
      await expect(question).toHaveCount(0, { timeout: 20_000 });
      await expect.poll(async () => (await json(await request.get(`/api/issues/${asking.id}/comments`))).map((comment: any) => comment.body), { timeout: 45_000 })
        .toContain("Written for: garden");
      await expect.poll(async () => (await json(await request.get(`/api/issues/${task.id}`))).status, { timeout: 45_000 }).toBe("done");
      await idle(request, f.chatPath, 2);
      await expect(page.getByText("Delegated work completed:").getByRole("link", { name: new RegExp(`${task.identifier}\\b`) })).toHaveCount(1, { timeout: 45_000 });
      expect((await json(await request.get(`/api/issues/${chat.id}/interactions`))).filter((item: any) => item.kind === "ask_user_questions")).toEqual([]);
    } finally { await f.restore(); }
  });

test("a subtask that finishes after its parent is reported in the coordinator chat", async ({ page, request }) => {
  const f = await setup(request);
  try {
    await page.goto(f.route);
    await send(page, { action: "handoff", name: "Welcome note", plan: "late-subtask" });
    const question = page.getByTestId("coordinator-chat-pending-question");
    await expect(question).toHaveCount(1, { timeout: 45_000 });
    const tasks = await json(await request.get(`/api/companies/${f.company.id}/issues`));
    const parent = tasks.find((item: any) => !item.parentId);
    const subtask = tasks.find((item: any) => item.parentId === parent.id);
    const report = (identifier: string) => page.getByText("Delegated work completed:").getByRole("link", { name: new RegExp(`${identifier}\\b`) });
    await expect(report(parent.identifier)).toHaveCount(1, { timeout: 45_000 });
    await expect(report(subtask.identifier)).toHaveCount(0);

    await question.getByRole("radio", { name: "Garden club", exact: true }).click();
    await question.getByRole("button", { name: "Submit answers", exact: true }).click();
    await expect.poll(async () => (await json(await request.get(`/api/issues/${subtask.id}`))).status, { timeout: 45_000 }).toBe("done");
    await expect(report(subtask.identifier)).toHaveCount(1, { timeout: 90_000 });
    await expect(report(parent.identifier)).toHaveCount(1);
  } finally { await f.restore(); }
});
