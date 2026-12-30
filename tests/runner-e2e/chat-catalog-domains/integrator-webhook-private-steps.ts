import type { Page } from "@playwright/test";
/** Closed failure steps the private webhook child may report. */
export const WEBHOOK_PRIVATE_STEPS = ["request", "launch", "open-triggers", "reveal-key", "finish-setup", "invalid-delivery", "valid-delivery"] as const;
export type WebhookPrivateStep = typeof WEBHOOK_PRIVATE_STEPS[number];

/** The routine page lists each webhook as a row that opens its dialog; the dialog replaces the key and shows the new one once. */
export async function replaceWebhookKey(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Open (?:GitHub webhook|Webhook)(?: · .+)?$/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Replace key", exact: true }).click();
}
/** Closing the dialog of a webhook that is still being set up is what makes it live. */
export async function finishWebhookSetup(page: Page): Promise<void> {
  await page.getByRole("dialog").getByRole("button", { name: /^(?:Finish without testing|Done)$/ }).click();
}
