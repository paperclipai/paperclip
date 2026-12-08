import { expect, test, type Locator } from "@playwright/test";

function measureReply(scroller: Locator) {
  return scroller.evaluate(async viewport => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const body = viewport.querySelector('[data-conversation-text="progress"], [data-conversation-text="final"]');
    if (!body) throw new Error("Missing reply");
    const lines = Array.from(body.querySelectorAll("p")).flatMap(paragraph => {
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      return Array.from(range.getClientRects(), rect => [rect.x, rect.y, rect.width, rect.height]);
    });
    return { lines, scrollHeight: viewport.scrollHeight };
  });
}

for (const layout of ["chat", "task"]) {
  for (const width of [390, 1280]) {
    test(`${layout} keeps a wrapped reply in place at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 670 });
      await page.route(url => url.pathname.startsWith("/api/"), route => route.fulfill({ json: [] }));
      await page.goto(`/tests/task-chat-perf.html?replyLayout=${layout}`);
      const scroller = page.getByTestId("task-chat-scroller");
      await expect(scroller.getByTestId("task-chat-current-activity-label")).toHaveText("Thinking");
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      const streaming = await measureReply(scroller);
      expect(streaming.scrollHeight).toBeGreaterThan(670);
      expect(streaming.lines.length).toBeGreaterThan(2);

      for (const phase of ["final", "completed", "saved"]) {
        await page.getByRole("button", { name: "Advance reply" }).click();
        await expect(page.locator("output")).toHaveText(phase);
        await expect(scroller.locator('[data-conversation-text="final"]')).toBeVisible();
        expect(await measureReply(scroller), phase).toEqual(streaming);
      }
    });
  }
}
