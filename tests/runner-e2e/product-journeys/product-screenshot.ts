import { errors, type Page } from "@playwright/test";
import { JourneyError } from "./types.js";

export function isProductScreenshotUrl(value: string, origin: string): boolean {
  const url = new URL(value);
  return url.origin === origin && /^\/[^/]+\/(issues|search|inbox|routines|chats)(\/|$)/.test(url.pathname);
}

export async function captureProductScreenshot(page: Page, origin: string, file: string, deadlineAt = Date.now() + 10_000) {
  const permitted = () => isProductScreenshotUrl(page.url(), origin);
  const timeout = (maximum: number) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new JourneyError("failed", "product_screen_unavailable");
    return Math.min(maximum, remaining);
  };
  if (!permitted() || deadlineAt <= Date.now()) throw new JourneyError("failed", "product_screen_unavailable");
  // CloudAccessGate replaces Layout on expiry without necessarily changing the
  // URL. Capture Layout's main element, so auth screens can never be included.
  const product = page.locator("main#main-content");
  try { await product.waitFor({ state: "visible", timeout: timeout(10_000) }); }
  catch { throw new JourneyError("failed", "product_screen_unavailable"); }
  for (const lastAttempt of [false, true]) {
    if (!permitted() || !await product.isVisible() || !permitted()) {
      throw new JourneyError("failed", "product_screen_unavailable");
    }
    const captureTimeout = timeout(lastAttempt ? 15_000 : 5_000);
    // Journey captures run serially. Playwright waits for document.fonts.ready
    // even for a single locator. Let the retry capture the rendered fallback.
    const skipFontWait = lastAttempt && !process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY;
    const previous = process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY;
    try {
      if (skipFontWait) process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = "1";
      await product.screenshot({ path: file, timeout: captureTimeout });
      return;
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error;
      if (lastAttempt || deadlineAt <= Date.now()) throw new JourneyError("failed", "product_screenshot_timeout");
    } finally {
      if (skipFontWait) {
        if (previous === undefined) delete process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY;
        else process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = previous;
      }
    }
  }
}
