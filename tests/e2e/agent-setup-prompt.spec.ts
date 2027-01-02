import { expect, test } from "@playwright/test";

test.use({
  viewport: { width: 390, height: 744 },
  isMobile: true,
  hasTouch: true,
  serviceWorkers: "block",
});

test("a setup prompt keeps manual copy and retry reachable on a phone", async ({ page, request, browserName }) => {
  test.skip(browserName !== "chromium", "Uses Chromium touch input");
  const response = await request.post("/api/companies", { data: { name: `Setup prompt ${Date.now()}` } });
  expect(response.ok()).toBe(true);
  const company = await response.json();

  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      let denied = true;
      Object.defineProperty(navigator, "clipboard", {
        value: {
          async writeText() {
            if (!denied) return;
            denied = false;
            throw new DOMException("Denied", "NotAllowedError");
          },
        },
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
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollHeight > panel.clientHeight)).toBe(true);
    const { x, y } = await dialog.evaluate((panel) => {
      const bounds = panel.getBoundingClientRect();
      return { x: bounds.left + 8, y: bounds.bottom - 20 };
    });
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let step = 1; step <= 8; step++) {
        await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - step * 16 }] });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } finally {
      await session.detach();
    }
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollTop)).toBeGreaterThan(0);
    await expect(retry).toBeInViewport({ ratio: 1 });

    const text = await prompt.inputValue();
    await retry.tap();
    const preview = dialog.locator("pre");
    await expect(preview).toHaveText(text);
    await page.setViewportSize({ width: 320, height: 400 });
    await trigger.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await expect.poll(() => dialog.evaluate((panel) => panel.scrollHeight > panel.clientHeight)).toBe(true);
    await expect.poll(() => preview.evaluate((element) => element.clientHeight)).toBeGreaterThanOrEqual(48);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  } finally {
    await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
  }
});
