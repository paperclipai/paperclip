import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1280, height: 760 }, colorScheme: "dark", serviceWorkers: "block" });

test("IssuesList view mode toggle renders one outer outline, straight sliding indicator, and respects reduced motion", async ({
  page,
  request,
}) => {
  const company = await (await request.post("/api/companies", { data: { name: "Toggle Style Check" } })).json();
  try {
    await request.post(`/api/companies/${company.id}/issues`, {
      data: { title: "Verify view toggle", status: "todo" },
    });

    await page.route("**/api/workspace-preferences/me", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...(await response.json()), coordinatorWorkspaceEnabled: false } });
    });

    await page.goto(`/${company.issuePrefix}/issues?view=all`);

    const toggle = page.locator('[role="group"][aria-label="View mode"]');
    await expect(toggle).toBeVisible();

    const indicator = toggle.locator(".issues-view-mode-toggle-indicator");
    const listButton = toggle.getByRole("button", { name: "List view", exact: true });
    const boardButton = toggle.getByRole("button", { name: "Board view", exact: true });

    await expect(toggle).toHaveAttribute("data-view-mode", "list");
    await expect(listButton).toHaveAttribute("aria-pressed", "true");
    await expect(boardButton).toHaveAttribute("aria-pressed", "false");

    const initialStyles = await toggle.evaluate((el) => {
      const readBox = (node: Element) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return {
          borderTopWidth: style.borderTopWidth,
          borderRightWidth: style.borderRightWidth,
          borderBottomWidth: style.borderBottomWidth,
          borderLeftWidth: style.borderLeftWidth,
          borderRadius: style.borderRadius,
          borderTopLeftRadius: parseFloat(style.borderTopLeftRadius),
          overflow: style.overflow,
          backgroundColor: style.backgroundColor,
          transitionProperty: style.transitionProperty,
          transitionDuration: style.transitionDuration,
          left: rect.left,
          width: rect.width,
        };
      };
      return {
        toggle: readBox(el),
        indicator: readBox(el.querySelector(".issues-view-mode-toggle-indicator")!),
        list: readBox(el.querySelector('button[aria-label="List view"]')!),
        board: readBox(el.querySelector('button[aria-label="Board view"]')!),
      };
    });

    // Single rounded outer outline on the toggle container, clipped cleanly.
    expect(initialStyles.toggle.borderTopWidth).toBe("1px");
    expect(initialStyles.toggle.borderRightWidth).toBe("1px");
    expect(initialStyles.toggle.borderBottomWidth).toBe("1px");
    expect(initialStyles.toggle.borderLeftWidth).toBe("1px");
    expect(initialStyles.toggle.borderTopLeftRadius).toBeGreaterThan(0);
    expect(initialStyles.toggle.overflow).toBe("hidden");

    // Buttons have no inner outlines, no inner rounding, and transparent background.
    for (const button of [initialStyles.list, initialStyles.board]) {
      expect(button.borderTopWidth).toBe("0px");
      expect(button.borderRightWidth).toBe("0px");
      expect(button.borderBottomWidth).toBe("0px");
      expect(button.borderLeftWidth).toBe("0px");
      expect(button.borderRadius).toBe("0px");
      expect(button.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    }

    // Indicator has straight edges (0px radius), visible fill, transform transition, and sits over List.
    expect(initialStyles.indicator.borderRadius).toBe("0px");
    expect(initialStyles.indicator.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(initialStyles.indicator.transitionProperty).toContain("transform");
    expect(parseFloat(initialStyles.indicator.transitionDuration)).toBeGreaterThan(0);
    expect(Math.abs(initialStyles.indicator.left - initialStyles.list.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(initialStyles.indicator.width - initialStyles.list.width)).toBeLessThanOrEqual(1);

    // Clicking Board slides the indicator over the Board button.
    await boardButton.click();
    await expect(toggle).toHaveAttribute("data-view-mode", "board");
    await expect(boardButton).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(async () => {
        const [indRect, boardRect] = await Promise.all([
          indicator.evaluate((el) => el.getBoundingClientRect().left),
          boardButton.evaluate((el) => el.getBoundingClientRect().left),
        ]);
        return Math.abs(indRect - boardRect);
      })
      .toBeLessThanOrEqual(1);

    // Reduced motion disables the transition while still moving the indicator immediately.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reducedMotionStyle = await indicator.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        transitionProperty: style.transitionProperty,
        transitionDuration: style.transitionDuration,
      };
    });
    expect(
      reducedMotionStyle.transitionDuration === "0s" || reducedMotionStyle.transitionProperty === "none",
    ).toBe(true);

    await listButton.click();
    await expect(toggle).toHaveAttribute("data-view-mode", "list");
    await expect
      .poll(async () => {
        const [indRect, listRect] = await Promise.all([
          indicator.evaluate((el) => el.getBoundingClientRect().left),
          listButton.evaluate((el) => el.getBoundingClientRect().left),
        ]);
        return Math.abs(indRect - listRect);
      })
      .toBeLessThanOrEqual(1);
  } finally {
    await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
  }
});
