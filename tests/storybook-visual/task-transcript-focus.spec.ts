import { expect, test } from "@playwright/test";

test("the task transcript scrolls from keyboard focus or a plain message click", async ({ page }) => {
  await page.goto("/iframe.html?id=task-transcript-focus--keyboard-focus&viewMode=story");
  const region = page.getByRole("region", { name: "Task conversation messages" });
  const position = () => region.evaluate(node => node.scrollTop);
  const maximum = () => region.evaluate(node => node.scrollHeight - node.clientHeight);
  await expect(region).toBeVisible();
  await expect.poll(maximum).toBeGreaterThan(0);
  await expect.poll(position).toBe(await maximum());

  await page.getByRole("button", { name: "Mark reviewed" }).focus();
  await page.keyboard.press("Tab");
  await expect(region).toBeFocused();
  await expect(region).toHaveCSS("outline-style", "solid");
  await expect(region).toHaveCSS("outline-offset", "-2px");

  for (const key of ["ArrowUp", "PageUp"]) {
    const before = await position();
    await page.keyboard.press(key);
    await expect.poll(position).toBeLessThan(before);
  }
  await page.keyboard.press("Home");
  await expect.poll(position).toBe(0);
  for (const key of ["ArrowDown", "PageDown"]) {
    const before = await position();
    await page.keyboard.press(key);
    await expect.poll(position).toBeGreaterThan(before);
  }
  await page.keyboard.press("End");
  await expect.poll(position).toBe(await maximum());

  const message = region.getByText(/The final review is ready/);
  const composer = page.getByRole("textbox", { name: "editable markdown" });
  await composer.click();
  await page.keyboard.type("Keep this draft");
  await expect(composer).toBeFocused();
  const before = await position();
  await message.click();
  await expect(region).toBeFocused();
  await expect.poll(position).toBe(before);
  await page.keyboard.press("PageUp");
  await expect.poll(position).toBeLessThan(before);
  await page.keyboard.press("End");
  await expect.poll(position).toBe(await maximum());

  await message.dblclick();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().trim().length ?? 0)).toBeGreaterThan(0);
  const button = region.getByRole("button", { name: "Toggle review" });
  await button.click();
  await expect(button).toBeFocused();
  await expect(page.getByRole("button", { name: "Reviewed", exact: true })).toBeVisible();
  const link = region.getByRole("link", { name: "Read the report" });
  await link.click();
  await expect(page).toHaveURL(/#report$/);
  await expect(link).toBeFocused();
  await composer.click();
  await page.keyboard.press("Home");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText("Keep this draft");
});
