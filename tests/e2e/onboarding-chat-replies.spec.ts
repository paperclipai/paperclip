import { test, expect } from "@playwright/test";
import {
  choiceReplies,
  expectWelcomeCardAboveComposer,
  installLaunchIntercepts,
  runOnboardingWizard,
  typedFixtureReply,
} from "./onboarding-chat.shared";

test.describe("Chat launch after onboarding wizard", () => {
  test.describe("browser analytics", () => {
    test.use({ serviceWorkers: "block" });

    for (const input of ["composer", "welcome answer"] as const) {
      test(`measures the first displayed reply to the onboarding ${input}`, async ({ page, baseURL }) => {
        test.setTimeout(180_000);
        await installLaunchIntercepts(page, baseURL, true);
        const captures: { actor: string; properties: Record<string, string> }[] = [];
        await page.exposeFunction("recordChatDisplay", (actor: string, properties: Record<string, string>) => {
          captures.push({ actor, properties });
        });
        await page.addInitScript(() => {
          window.addEventListener("load", () => {
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent("paperclip:product-analytics-client", {
                detail: {
                  userId: "local-board",
                  client: {
                    capture(event: string, properties: Record<string, string>) {
                      if (event === "agent_chat_reply_displayed") {
                        (window as unknown as {
                          recordChatDisplay: (actor: string, properties: Record<string, string>) => void;
                        }).recordChatDisplay("local-board", properties);
                      }
                    },
                  },
                },
              }));
            }, 0);
          });
        });
        await runOnboardingWizard(page, `E2E-ChatDisplay-${Date.now()}`);
        await expect(page).toHaveURL(/\/chats\/[^/]+$/);
        const choices = page.getByTestId("task-chat-composer-takeover");
        const sent = page.waitForRequest(req => req.url().endsWith("/api/onboarding/telemetry")
          && req.postDataJSON()?.event === "agent_chat_message_sent");
        if (input === "composer") {
          await choices.getByRole("button", { name: /^Dismiss / }).click();
          const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
          await editor.fill("build a website");
          await page.getByTestId("task-chat-composer-send").click();
        } else {
          await choices.getByRole("radio", { name: "Interview me about my goals" }).click();
          expect(captures).toHaveLength(0);
          await choices.getByRole("button", { name: /send|submit|continue/i }).click();
        }
        const reply = input === "composer" ? typedFixtureReply : choiceReplies.interview;
        const { chatId, messageId } = (await sent).postDataJSON();
        expect(chatId).toBeTruthy();
        expect(messageId).toBeTruthy();
        await expect(page.getByText(reply, { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect.poll(() => captures).toEqual([{ actor: "local-board",
          properties: { surface: "onboarding_chat", reply_kind: "response_to_user", chat_id: chatId, message_id: messageId } }]);
        await page.reload();
        await expect(page.getByText(reply, { exact: true })).toBeVisible();
        expect(captures).toHaveLength(1);
      });
    }
  });

  for (const [option, reply] of [
    ["Help me accomplish a task", choiceReplies.do_task],
    ["Tell me what Paperclip can do", choiceReplies.show_capabilities],
  ]) {
    test(`scripted welcome answers “${option}”`, async ({ page, baseURL }) => {
      await installLaunchIntercepts(page, baseURL, true);
      const companyName = `E2E-Welcome-Choice-${Date.now()}`;
      await runOnboardingWizard(page, companyName);
      const choices = page.getByTestId("task-chat-composer-takeover");
      // The option's text field takes the message box's place, outside the card.
      const answer = page.getByTestId("task-chat-composer-takeover-field");
      const field = answer.getByTestId("question-option-answer-composer").locator('[contenteditable="true"]');
      await expect(field).toHaveCount(0);
      await choices.getByRole("radio", { name: option }).click();
      const task = "Build a website for my neighborhood book exchange.";
      const wantsTask = option === "Help me accomplish a task";
      if (wantsTask) {
        await expect(field).toBeVisible();
        await answer.getByRole("button", { name: "Continue" }).click();
        await expect(choices).toBeVisible();
        await field.fill("discard this draft");
        await choices.getByRole("radio", { name: "Interview me about my goals" }).click();
        await expect(field).toHaveCount(0);
        await choices.getByRole("radio", { name: option }).click();
        await field.fill(task);
        await expectWelcomeCardAboveComposer(page);
        const companies = await (await page.request.get("/api/companies")).json();
        const company = companies.find((candidate: {name: string}) => candidate.name === companyName);
        expect(await (await page.request.get(`/api/companies/${company.id}/heartbeat-runs`)).json()).toEqual([]);
      } else {
        await expect(field).toHaveCount(0);
      }
      await (wantsTask ? answer : choices).getByRole("button", { name: "Continue" }).click();
      const expected = wantsTask ? `${task} — ${reply}` : reply;
      await expect(page.getByText(expected, { exact: true })).toBeVisible({ timeout: 30_000 });
      if (wantsTask) {
        await page.reload();
        await expect(page.getByTestId("task-chat-human-bubble")).toContainText(task);
        await expect(page.getByText(expected, { exact: true })).toBeVisible();
      }
    });
  }
});
