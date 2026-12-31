import type { Locator, Page } from "@playwright/test";

/**
 * The composer card together with its text field. An open field has the message
 * box's place, outside the card, and then also holds the card's submit button.
 */
export const answerForm = (page: Page): Locator =>
  page.locator('[data-testid="task-chat-composer-takeover"], [data-testid="task-chat-composer-takeover-field"]');

/** Opens a text question's field, as a tap on the card does, and returns it. */
export async function openTextAnswer(form: Pick<Locator, "getByTestId">, timeout?: number): Promise<Locator> {
  const field = form.getByTestId("question-text-answer-composer").last();
  const open = form.getByTestId("question-text-answer-open").last();
  await open.or(field).waitFor({ state: "visible", timeout });
  if (await open.isVisible()) await open.click({ timeout });
  await field.waitFor({ state: "visible", timeout });
  return field;
}
