import type { Locator, Page } from "@playwright/test";

/** The task a page address or link names: `/<prefix>/issues/<ref>`. */
export function taskRefFromHref(href: string, base: string): string | undefined {
  try {
    const parts = new URL(href, base).pathname.split("/").map(decodeURIComponent);
    const at = parts.indexOf("issues");
    return at >= 0 ? parts[at + 1] || undefined : undefined;
  } catch { return undefined; }
}

/**
 * Finish following a chat's task link. A task link clicked in a chat opens the
 * task beside the conversation and leaves the address alone; its "Open task"
 * control leads to the full page. A link to one of the task's documents opens
 * that document instead, with an "Open source task" link. Wait until the panel (or the address, when
 * the link navigated) names the expected task, then land on that full page.
 * A panel that shows any other task never satisfies this.
 */
export async function settleOpenedTask(page: Page, task: { id: string; identifier?: string | null }, options: { timeout?: number } = {}) {
  const expected = [task.id, task.identifier].filter((ref): ref is string => !!ref);
  const names = (href: string) => expected.includes(taskRefFromHref(href, page.url()) ?? "");
  const deadline = Date.now() + (options.timeout ?? 30_000);
  const openTask = page.getByTestId("right-task-open-full")
    .or(page.getByRole("link", { name: "Open source task", exact: true })).filter({ visible: true }).first();
  let shown = "no task";
  while (!names(page.url())) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`The task link did not open ${task.identifier ?? task.id}; the side panel showed ${shown}`);
    const href = await openTask.count() ? await openTask.getAttribute("href", { timeout: Math.min(remaining, 1000) }).catch(() => null) : null;
    shown = (href && taskRefFromHref(href, page.url())) || "no task";
    if (href && names(href)) {
      const opened = await openTask.elementHandle({ timeout: remaining });
      await openTask.click({ timeout: remaining });
      await page.waitForURL(url => names(url.href), { timeout: Math.max(1, deadline - Date.now()) });
      // The address changes just before the page does. Until the panel is gone its own title and menu still answer.
      // A full page load takes the old document with it, so a control that can no longer be read is gone too.
      while (await opened?.evaluate(element => element.isConnected).catch(() => false)) {
        if (Date.now() >= deadline) throw new Error(`The side panel stayed open after ${task.identifier ?? task.id} opened`);
        await page.waitForTimeout(50);
      }
      return;
    }
    await page.waitForTimeout(Math.min(100, remaining));
  }
}

/**
 * The conversation's own message box. A task the person opened stays beside the conversation when they come back, and
 * its panel has a message box too; the conversation's comes first on the page.
 */
export function conversationComposer(page: Page): Locator {
  return page.getByTestId("task-chat-composer-input").first();
}

/** The input of a question's answer field, looked up from the field's test id. A question with a length limit or a pattern
 * shows a plain text box that carries the test id itself; every other one wraps its editor. */
export const answerInput = (field: Locator): Locator => field.locator('xpath=descendant-or-self::*[self::textarea or @contenteditable="true"]').first();
