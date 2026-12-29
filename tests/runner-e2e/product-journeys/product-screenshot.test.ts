import { afterEach, describe, expect, it, vi } from "vitest";
import { errors, type Page } from "@playwright/test";
import { captureProductScreenshot } from "./product-screenshot.js";

const origin = "https://qa.example.test";
afterEach(() => vi.restoreAllMocks());
function fixture(options: { mounted?: boolean; redirect?: string; initialPath?: string; afterMount?(): void } = {}) {
  let mounted = false, url = `${origin}${options.initialPath ?? "/QA/issues/QA-1"}`;
  const screenshot = vi.fn(async (_input: { path: string; timeout: number }) => {});
  const waitFor = vi.fn(async (_input: { state: string; timeout: number }) => { mounted = options.mounted !== false; if (options.redirect) url = options.redirect; options.afterMount?.(); });
  const locator = vi.fn(() => ({ waitFor, isVisible: async () => mounted, screenshot }));
  const page = { url: () => url, locator } as unknown as Page;
  return { page, locator, waitFor, screenshot, navigate: (next: string) => { url = next; } };
}
describe("product screenshot boundary", () => {
  it.each(["/QA/inbox/unread", "/QA/routines", "/QA/chats/owned-agent"])("retains an authenticated journey failure on %s", async initialPath => {
    const f = fixture({ initialPath });
    await captureProductScreenshot(f.page, origin, "failed.png");
    expect(f.screenshot).toHaveBeenCalledTimes(1);
  });
  it.each(["/login", "/QA/settings/keys", "/QA/inboxing", "/QA/routines-export", "/QA/chats-export"])("excludes unrelated or authentication paths: %s", async initialPath => {
    const f = fixture({ initialPath });
    await expect(captureProductScreenshot(f.page, origin, "failed.png")).rejects.toThrow("product_screen_unavailable");
    expect(f.waitFor).not.toHaveBeenCalled();
    expect(f.screenshot).not.toHaveBeenCalled();
  });
  it("waits for Layout to mount after the document navigation completes", async () => {
    const f = fixture();
    await captureProductScreenshot(f.page, origin, "shot.png");
    expect(f.locator).toHaveBeenCalledWith("main#main-content");
    expect(f.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: expect.any(Number) });
    expect(f.screenshot).toHaveBeenCalledTimes(1);
    expect(f.waitFor.mock.invocationCallOrder[0]).toBeLessThan(f.screenshot.mock.invocationCallOrder[0]!);
  });
  it("excludes a sign-in screen rendered at an unchanged task URL", async () => {
    const f = fixture({ mounted: false });
    await expect(captureProductScreenshot(f.page, origin, "shot.png")).rejects.toThrow("product_screen_unavailable");
    expect(f.screenshot).not.toHaveBeenCalled();
  });
  it("rejects a product region that never mounts", async () => {
    const f = fixture(); f.waitFor.mockRejectedValueOnce(new Error("Timeout"));
    await expect(captureProductScreenshot(f.page, origin, "shot.png")).rejects.toThrow("product_screen_unavailable");
    expect(f.screenshot).not.toHaveBeenCalled();
  });
  it.each([`${origin}/login`, "https://other.example.test/QA/issues/QA-1"])("excludes a redirect during readiness to %s", async redirect => {
    const f = fixture({ redirect });
    await expect(captureProductScreenshot(f.page, origin, "shot.png")).rejects.toThrow("product_screen_unavailable");
    expect(f.screenshot).not.toHaveBeenCalled();
  });
  it("refuses another origin before waiting or taking a screenshot", async () => {
    const f = fixture();
    await expect(captureProductScreenshot(f.page, "https://other.example.test", "shot.png")).rejects.toThrow("product_screen_unavailable");
    expect(f.waitFor).not.toHaveBeenCalled(); expect(f.screenshot).not.toHaveBeenCalled();
  });
  it("bounds readiness and capture by the campaign deadline", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const f = fixture();
    await captureProductScreenshot(f.page, origin, "shot.png", 1050);
    for (const call of [f.waitFor.mock.calls[0], f.screenshot.mock.calls[0]]) {
      expect((call?.[0] as { timeout: number }).timeout).toBeGreaterThan(0);
      expect((call?.[0] as { timeout: number }).timeout).toBeLessThanOrEqual(50);
    }
  });
  it("retries a timed-out capture within the remaining deadline", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const f = fixture();
    f.screenshot.mockImplementationOnce(async () => {
      now.mockReturnValue(6000);
      throw new errors.TimeoutError("browser details");
    });
    await captureProductScreenshot(f.page, origin, "shot.png", 6500);
    expect(f.screenshot.mock.calls).toEqual([
      [{ path: "shot.png", timeout: 5000 }],
      [{ path: "shot.png", timeout: 500 }],
    ]);
  });
  it("reports two capture timeouts without exposing browser details", async () => {
    const f = fixture();
    f.screenshot.mockRejectedValue(new errors.TimeoutError("browser details"));
    await expect(captureProductScreenshot(f.page, origin, "shot.png"))
      .rejects.toMatchObject({ outcome: "failed", code: "product_screenshot_timeout", message: "product_screenshot_timeout" });
    expect(f.screenshot).toHaveBeenCalledTimes(2);
  });
  it("does not retry when the first capture uses the remaining deadline", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const f = fixture();
    f.screenshot.mockImplementationOnce(async () => {
      now.mockReturnValue(1050);
      throw new errors.TimeoutError("browser details");
    });
    await expect(captureProductScreenshot(f.page, origin, "shot.png", 1050)).rejects.toThrow("product_screenshot_timeout");
    expect(f.screenshot).toHaveBeenCalledTimes(1);
  });
  it("does not retry after the page leaves the product", async () => {
    const f = fixture();
    f.screenshot.mockImplementationOnce(async () => {
      f.navigate(`${origin}/login`);
      throw new errors.TimeoutError("browser details");
    });
    await expect(captureProductScreenshot(f.page, origin, "shot.png")).rejects.toThrow("product_screen_unavailable");
    expect(f.screenshot).toHaveBeenCalledTimes(1);
  });
  it("caps capture at five seconds when the campaign has more time", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const f = fixture();
    await captureProductScreenshot(f.page, origin, "shot.png", 11_000);
    expect(f.screenshot).toHaveBeenCalledWith({ path: "shot.png", timeout: 5000 });
  });
  it("does not capture after readiness consumes the remaining deadline", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000), f = fixture({ afterMount: () => { now.mockReturnValue(1050); } });
    await expect(captureProductScreenshot(f.page, origin, "shot.png", 1050)).rejects.toThrow("product_screen_unavailable");
    expect(f.screenshot).not.toHaveBeenCalled();
  });
  it("never disables a timeout when the campaign deadline has elapsed", async () => {
    const f = fixture();
    await expect(captureProductScreenshot(f.page, origin, "shot.png", Date.now())).rejects.toThrow("product_screen_unavailable");
    expect(f.waitFor).not.toHaveBeenCalled(); expect(f.screenshot).not.toHaveBeenCalled();
  });
});

it("avoids a second browser-wide font wait and restores Playwright settings on failure", async () => {
  const previous = process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY;
  const f = fixture();
  const waits: (string | undefined)[] = [];
  f.screenshot.mockImplementation(async () => {
    waits.push(process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY);
    throw new errors.TimeoutError("browser details");
  });
  await expect(captureProductScreenshot(f.page, origin, "shot.png")).rejects.toThrow("product_screenshot_timeout");
  expect(waits).toEqual([previous, "1"]);
  expect(process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY).toBe(previous);
});
