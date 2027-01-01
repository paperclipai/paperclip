import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1492, height: 820 }, serviceWorkers: "block" });

const CROSS_ORIGIN_VIEWER_URL = "https://live.browser-use.com/view/session-1";

const FOCUS_STEALING_VIEWER_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body style="margin:0;padding:16px;font-family:sans-serif;">
    <input id="remote-input" aria-label="Remote browser input" />
    <div id="focus-state">idle</div>
    <script>
      const input = document.getElementById("remote-input");
      const state = document.getElementById("focus-state");
      const stealFocus = () => {
        try {
          window.focus();
          input.focus();
        } catch {}
      };
      input.addEventListener("focus", () => {
        state.textContent = "focused";
      });
      input.addEventListener("blur", () => {
        state.textContent = "blurred";
        stealFocus();
      });
      window.addEventListener("focus", () => {
        input.focus();
      });
      window.addEventListener("blur", () => {
        stealFocus();
      });
      window.addEventListener("load", () => {
        stealFocus();
      });
      setInterval(() => {
        if (document.activeElement !== input) {
          stealFocus();
        }
      }, 50);
    </script>
  </body>
</html>`;

test("task composer keeps focus while cross-origin embedded browser tries to steal focus, and viewport re-entry works by click and Tab", async ({
  page,
  request,
}) => {
  const company = await (
    await request.post("/api/companies", { data: { name: "Browser Focus Co" } })
  ).json();

  try {
    const issue = await (
      await request.post(`/api/companies/${company.id}/issues`, {
        data: {
          title: "Browser focus guard regression",
          status: "todo",
          description: "Verify composer focus when embedded browser is open.",
        },
      })
    ).json();

    const liveBrowser = {
      id: "browser-1",
      sessionId: "session-1",
      issueId: issue.id,
      status: "idle",
      runStatus: "completed",
      progress: null,
      costCents: 0,
      idleDeadline: null,
      expiresAt: null,
      error: null,
      createdAt: "2026-12-31T16:00:00Z",
    };

    await page.route(`**/api/issues/${issue.id}/browsers`, async (route) => {
      await route.fulfill({ json: [liveBrowser] });
    });
    await page.route(
      `**/api/issues/${issue.id}/browsers/browser-1/viewer*`,
      async (route) => {
        await route.fulfill({
          json: {
            url: CROSS_ORIGIN_VIEWER_URL,
            viewport: "fit",
            viewportState: { preset: "fit" },
          },
        });
      },
    );
    await page.route(
      `**/api/issues/${issue.id}/browsers/browser-1/presence`,
      async (route) => {
        await route.fulfill({ json: { accepted: true } });
      },
    );
    await page.route(
      `**/api/issues/${issue.id}/browsers/browser-1/viewport*`,
      async (route) => {
        await route.fulfill({ json: { preset: "fit", width: 640, height: 800 } });
      },
    );
    await page.route(CROSS_ORIGIN_VIEWER_URL, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: FOCUS_STEALING_VIEWER_HTML,
      });
    });

    await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`, {
      waitUntil: "domcontentloaded",
    });

    const composer = page
      .getByTestId("task-chat-composer-input")
      .locator('[contenteditable="true"]');
    const frame = page.locator('iframe[title="Live Browser Use browser"]');
    const frameLocator = page.frameLocator(
      'iframe[title="Live Browser Use browser"]',
    );
    const remoteInput = frameLocator.locator("#remote-input");

    await expect(composer).toBeVisible({ timeout: 30_000 });
    await expect(frame).toBeVisible({ timeout: 30_000 });
    await expect(remoteInput).toBeVisible({ timeout: 15_000 });
    await expect(frameLocator.locator("#focus-state")).toHaveText("focused");

    await composer.click();
    await page.waitForTimeout(250);
    await expect(composer).toBeFocused();
    await expect(frame).toHaveAttribute("inert", "");

    await page.keyboard.type("Typing works with browser open");
    await page.waitForTimeout(200);
    await expect(composer).toBeFocused();
    await expect(composer).toContainText("Typing works with browser open");
    await expect(remoteInput).toHaveValue("");

    const viewportBox = await frame.boundingBox();
    expect(viewportBox).not.toBeNull();
    await page.mouse.click(
      viewportBox!.x + viewportBox!.width / 2,
      viewportBox!.y + viewportBox!.height / 2,
    );

    await expect(frame).not.toHaveAttribute("inert", "");
    await expect(frame).toBeFocused();
    await expect(frameLocator.locator("#focus-state")).toHaveText("focused");

    await page.keyboard.type("remote keystrokes");
    await expect(remoteInput).toHaveValue("remote keystrokes");
    await expect(composer).not.toContainText("remote keystrokes");

    await composer.click();
    await page.waitForTimeout(200);
    await expect(composer).toBeFocused();
    await expect(frame).toHaveAttribute("inert", "");

    await page.keyboard.type(" and after returning");
    await expect(composer).toContainText(
      "Typing works with browser open and after returning",
    );

    const viewportContainer = frame.locator("..");
    await expect(viewportContainer).toHaveAttribute("tabindex", "0");

    const browserOptionsButton = page.getByRole("button", {
      name: "Browser options",
    });
    await browserOptionsButton.focus();
    await expect(browserOptionsButton).toBeFocused();
    await expect(frame).toHaveAttribute("inert", "");

    let reachedFrame = false;
    for (let step = 0; step < 10; step += 1) {
      await page.keyboard.press("Shift+Tab");
      const activeIsFrame = await frame.evaluate(
        (el) => document.activeElement === el,
      );
      if (activeIsFrame) {
        reachedFrame = true;
        break;
      }
    }
    expect(reachedFrame).toBe(true);
    await expect(frame).not.toHaveAttribute("inert", "");
    await expect(frame).toBeFocused();
  } finally {
    await request.patch(`/api/companies/${company.id}`, {
      data: { status: "archived" },
    });
  }
});
