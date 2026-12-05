import { expect, test } from "@playwright/test";
import { json, setup } from "./agent-chat.shared";

test("resizes the docked task panel with the keyboard and retains its width", async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const fixture = await setup(request, { agentCount: 1 });
  try {
    const task = await json(await request.post(`/api/companies/${fixture.company.id}/issues`, {
      data: { title: "Document panel", status: "backlog" },
    }));
    await page.goto(`/${fixture.company.issuePrefix}/issues/${task.identifier}`);
    await expect(page.getByRole("heading", { name: "Document panel", exact: true })).toBeVisible();
    const grip = page.getByRole("separator", { name: "Resize panel" });
    const openPanel = async () => {
      if (!(await grip.isVisible())) {
        await page.getByRole("button", { name: "Show properties", exact: true }).click();
      }
      await expect(grip).toBeVisible();
    };
    await openPanel();

    await grip.focus();
    await expect(grip).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(grip).not.toBeFocused();
    await page.keyboard.press("Tab");
    await expect(grip).toBeFocused();

    const maximumWidth = async () => Number(await grip.getAttribute("aria-valuemax"));
    const initialWidth = Number(await grip.getAttribute("aria-valuenow"));
    const narrowMax = await maximumWidth();
    expect(narrowMax).toBeLessThanOrEqual(944);
    await page.keyboard.press("ArrowLeft");
    await expect(grip).toHaveAttribute("aria-valuenow", String(initialWidth + 16));
    await page.keyboard.press("Home");
    await expect(grip).toHaveAttribute("aria-valuenow", "260");
    await page.keyboard.press("ArrowRight");
    await expect(grip).toHaveAttribute("aria-valuenow", "260");
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(maximumWidth).toBeGreaterThan(narrowMax);
    const wideMax = await maximumWidth();
    expect(wideMax).toBeLessThanOrEqual(1264);
    await page.keyboard.press("End");
    await expect(grip).toHaveAttribute("aria-valuenow", String(wideMax));

    await page.reload();
    await expect(page.getByRole("heading", { name: "Document panel", exact: true })).toBeVisible();
    await openPanel();
    await expect(grip).toHaveAttribute("aria-valuenow", String(wideMax));
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect(grip).toHaveAttribute("aria-valuemax", String(narrowMax));
    await expect(grip).toHaveAttribute("aria-valuenow", String(narrowMax));
  } finally {
    await fixture.restore();
  }
});
