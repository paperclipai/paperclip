import { expect, test } from "@playwright/test";

test.use({
  viewport: { width: 390, height: 744 },
  isMobile: true,
  hasTouch: true,
  reducedMotion: "reduce",
  serviceWorkers: "block",
});

test("a setup prompt keeps manual copy and retry in view on a phone", async ({ page, request }) => {
  const response = await request.post("/api/companies", { data: { name: `Setup prompt ${Date.now()}` } });
  expect(response.ok()).toBe(true);
  const company = await response.json();

  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); } },
      });
      document.execCommand = () => false;
    });
    await page.goto(`/${company.issuePrefix}/design-guide`);
    const trigger = page.getByRole("button", { name: "Copy setup prompt", exact: true });
    await trigger.evaluate(async (button) => {
      await document.fonts.ready;
      button.scrollIntoView({ block: "center" });
    });
    await trigger.tap();

    const dialog = page.getByRole("dialog", { name: "Connect your Dot" });
    await expect(dialog.getByRole("alert")).toBeVisible();
    const retry = dialog.getByRole("button", { name: "Try copying again" });
    await expect(retry).toBeFocused();
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollHeight - panel.clientHeight)).toBeLessThanOrEqual(1);
    await expect(retry).toBeInViewport({ ratio: 1 });

    const prompt = dialog.getByRole("textbox", { name: "Setup prompt" });
    await expect(prompt).toBeInViewport({ ratio: 1 });
    await prompt.tap();
    expect(await prompt.evaluate((field: HTMLTextAreaElement) =>
      field.value.length > 0 && field.selectionStart === 0 && field.selectionEnd === field.value.length,
    )).toBe(true);

    await page.setViewportSize({ width: 320, height: 568 });
    await trigger.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await expect(dialog).toHaveCSS("overflow-y", /^(auto|scroll)$/);
    await expect.poll(() => dialog.evaluate((panel) => {
      panel.scrollTop = panel.scrollHeight;
      return panel.scrollTop;
    })).toBeGreaterThan(0);
    await expect(retry).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  } finally {
    await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
  }
});
