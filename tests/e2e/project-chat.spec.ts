import { expect, test } from "@playwright/test";
import { setup } from "./agent-chat.shared";
import { chatProblems, composerInput, createProjectChat, openProjectChat, PEOPLE_ONLY, readWholeChat, recipient, say, sendTo } from "./project-chat.shared";

test.setTimeout(120_000);

test("one project chat reaches several agents, and each answers only its own messages", async ({ page }) => {
  const request = page.request;
  const fixture = await setup(request);
  try {
    const project = await createProjectChat(request, fixture.company.id, ["Mayer", "Cliptoon"]);
    await openProjectChat(page, `/${fixture.company.issuePrefix}/projects/${project.id}`);
    const main = page.locator("#main-content");
    const sent = [
      { to: "Mayer", text: "plan the launch" },
      { to: "Cliptoon", text: "draw the hero" },
      { to: PEOPLE_ONLY, text: "back after lunch" },
      { to: "Mayer", text: "book the room" },
    ];
    for (const message of sent) {
      await sendTo(page, message.to);
      await say(page, message.text);
    }
    await expect(async () => {
      const { entries, working } = await readWholeChat(request, project.id);
      expect(working).toBe(false);
      const author = entries.find((entry) => entry.author.type === "user")!.author.name!;
      expect(chatProblems(entries, sent.map((message) => ({ ...message, author })))).toEqual([]);
    }).toPass({ timeout: 60_000 });
    for (const text of ["Mayer answers plan the launch", "Cliptoon answers draw the hero", "Mayer answers book the room", "back after lunch"]) {
      await expect(main.getByText(text)).toHaveCount(1);
    }

    await sendTo(page, "Cliptoon");
    await composerInput(page).click();
    await page.keyboard.type("half a thought");
    await sendTo(page, "Mayer");
    await expect(composerInput(page)).toContainText("half a thought");
    await page.reload();
    await expect(recipient(page)).toContainText("Mayer");
    await expect(composerInput(page)).toContainText("half a thought");
    await expect(main.getByText("Cliptoon answers draw the hero")).toHaveCount(1);
  } finally {
    await fixture.restore();
  }
});

test("changing the agent keeps one feed in place, and a reply picks the agent it answers", async ({ page }) => {
  const request = page.request;
  const fixture = await setup(request);
  try {
    const project = await createProjectChat(request, fixture.company.id, ["Mayer", "Cliptoon"]);
    await openProjectChat(page, `/${fixture.company.issuePrefix}/projects/${project.id}`);
    const main = page.locator("#main-content");
    const messages = ["Mayer answers plan the launch", "Cliptoon answers draw the hero"];
    await sendTo(page, "Mayer");
    await say(page, "plan the launch");
    await sendTo(page, "Cliptoon");
    await say(page, "draw the hero");
    for (const text of messages) await expect(main.getByText(text)).toHaveCount(1);

    const drawer = page.locator(".properties-panel-docked").first();
    if (!await drawer.isVisible()) await page.keyboard.press("]");
    await expect(drawer).toBeVisible();
    await page.evaluate((texts) => {
      const state = window as unknown as { projectChat: { missing: number; loading: number; stop: boolean } };
      state.projectChat = { missing: 0, loading: 0, stop: false };
      document.querySelector("[data-testid='task-chat-scroller']")!.setAttribute("data-kept", "");
      document.querySelector(".properties-panel-docked")!.setAttribute("data-kept", "");
      const watch = () => {
        const feed = document.querySelector("#main-content")?.textContent ?? "";
        if (texts.some((text) => !feed.includes(text))) state.projectChat.missing += 1;
        if (document.querySelector("[data-testid='task-chat-history-loading']")) state.projectChat.loading += 1;
        if (!state.projectChat.stop) requestAnimationFrame(watch);
      };
      watch();
    }, messages);
    for (const name of ["Mayer", PEOPLE_ONLY, "Cliptoon", "Mayer"]) {
      await sendTo(page, name);
      for (const text of messages) await expect(main.getByText(text)).toHaveCount(1);
    }
    expect(await page.evaluate(() => {
      const { projectChat } = window as unknown as { projectChat: { missing: number; loading: number; stop: boolean } };
      projectChat.stop = true;
      return projectChat;
    })).toMatchObject({ missing: 0, loading: 0 });
    await expect(page.locator("[data-testid='task-chat-scroller'][data-kept]")).toHaveCount(1);
    await expect(page.locator(".properties-panel-docked[data-kept]")).toHaveCount(1);

    const answer = main.locator("[data-thread-anchor]").filter({ hasText: messages[1]! });
    await answer.hover();
    await answer.getByRole("button", { name: "Reply" }).click();
    await expect(recipient(page)).toContainText("To Cliptoon");
    await expect(page.getByTestId("composer-reply-target").filter({ visible: true })).toContainText("Replying to Cliptoon");
    await expect(composerInput(page)).toBeFocused();
    await say(page, "make it blue");
    await expect(main.getByText("Cliptoon answers make it blue")).toHaveCount(1);
    await expect(main.getByTestId("task-chat-reply-line")).toHaveCount(1);

    await sendTo(page, "Mayer");
    await say(page, "ask me about the banner");
    await sendTo(page, "Cliptoon");
    await main.getByRole("button", { name: "Answer question: Which colour should it be?" }).click();
    await expect(recipient(page)).toContainText("To Mayer");
    await main.getByRole("radio", { name: "Blue" }).click();
    await main.getByRole("button", { name: "Submit answers" }).click();
    await expect(main.getByText("Mayer got the answer")).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await expect(main.getByText("Mayer got the answer")).toBeVisible({ timeout: 30_000 });
    const shown = await main.locator("[data-testid='project-chat-rows'] > *").allInnerTexts();
    const position = (text: string) => shown.findIndex((row) => row.includes(text));
    expect(position("To Mayer\n\nask me about the banner")).toBeLessThan(position("Blue"));
    expect(position("Blue")).toBeLessThan(position("Mayer got the answer"));
  } finally {
    await fixture.restore();
  }
});
