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
