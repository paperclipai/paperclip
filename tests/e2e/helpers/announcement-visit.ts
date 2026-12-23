import type { Page } from "@playwright/test";

export async function seedReturningAnnouncementVisit(page: Page, { alreadyReturned = false } = {}) {
  await page.addInitScript((returned) => {
    const key = "paperclip.board-visit.v1:local-board";
    if (returned) localStorage.setItem(`${key}:returned`, "1");
    if (!localStorage.getItem(key)) localStorage.setItem(key, String(Date.now() - 31 * 60_000));
  }, alreadyReturned);
}
