import { expect, test, type APIResponse } from "@playwright/test";

async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(true);
  return response.json();
}

test("short desktop sidebar scrolls shortcuts and recents under fixed primary navigation in both themes", async ({ page, request }) => {
  await page.setViewportSize({ width: 1100, height: 640 });
  const company = await json(await request.post("/api/companies", { data: { name: "Sidebar scroll review" } }));
  const preferences = await json(await request.get("/api/workspace-preferences/me"));
  await page.route("**/api/workspace-preferences/me", route => route.fulfill({ json: { ...preferences, coordinatorWorkspaceEnabled: true } }));
  await page.addInitScript(() => {
    localStorage.setItem("paperclip:browser-data-owner", "local-board");
    localStorage.removeItem("paperclip.theme");
    localStorage.setItem("paperclip.coordinator.pinned-nav.v1:local-board", JSON.stringify(["/apps", "/projects", "/routines"]));
  });
  for (let i = 1; i <= 20; i++) {
    const task = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: `Sidebar review task ${i}`, status: "todo" } }));
    await json(await request.post(`/api/companies/${company.id}/recent-tasks/me`, { data: { issueId: task.id, touch: true } }));
  }
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(`/${company.issuePrefix}/decisions`);
    const nav = page.getByRole("navigation", { name: "Workspace navigation" });
    const scroll = nav.getByRole("region", { name: "Sidebar shortcuts and recents" });
    const frame = scroll.locator("..");
    const inbox = nav.getByRole("link", { name: /^Inbox/ });
    const chat = nav.getByRole("link", { name: /^Chat/ });
    const tasks = nav.getByRole("link", { name: /^Tasks/ });
    const more = nav.getByRole("button", { name: "More workspace pages" });
    const pinned = nav.getByRole("link", { name: "Plugins", exact: true });
    const footer = page.locator("[data-sidebar-account]");
    await expect(scroll.getByText("Sidebar review task 20", { exact: true })).toBeVisible();
    await expect(pinned).toBeVisible();
    await expect(frame).toHaveAttribute("data-overflow-top", "false");
    await expect.poll(() => page.locator("html").evaluate(e => e.classList.contains("dark"))).toBe(theme === "dark");
    const readIndicator = () => frame.evaluate(element => {
      const before = getComputedStyle(element, "::before");
      const probe = document.createElement("div");
      probe.style.borderColor = "var(--border)";
      element.append(probe);
      const token = getComputedStyle(probe).borderTopColor;
      probe.remove();
      const frameRect = element.getBoundingClientRect();
      const navRect = element.closest("nav")!.getBoundingClientRect();
      return {
        content: before.content,
        borderColor: before.borderTopColor,
        token,
        backgroundImage: before.backgroundImage,
        height: parseFloat(before.height),
        zIndex: Number(before.zIndex),
        gapLeft: frameRect.left - navRect.left,
        gapRight: navRect.right - frameRect.right,
        pointerEvents: before.pointerEvents,
      };
    });
    expect((await readIndicator()).content).toBe("none");
    const before = await Promise.all([chat.boundingBox(), tasks.boundingBox(), inbox.boundingBox(), footer.boundingBox(), pinned.boundingBox(), scroll.boundingBox()]);
    expect(before.every(Boolean)).toBe(true);
    expect(before[5]!.y - (before[2]!.y + before[2]!.height)).toBeGreaterThanOrEqual(5);
    await more.hover();
    await page.mouse.wheel(0, 450);
    await expect(frame).toHaveAttribute("data-overflow-top", "true");
    await expect.poll(async () => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(200);
    const after = await Promise.all([chat.boundingBox(), tasks.boundingBox(), inbox.boundingBox(), footer.boundingBox(), pinned.boundingBox()]);
    for (const index of [0, 1, 2, 3]) expect(after[index]!.y).toBeCloseTo(before[index]!.y, 0);
    expect(after[4]!.y).toBeLessThan(before[4]!.y - 100);
    const indicator = await readIndicator();
    expect(indicator.content).not.toBe("none");
    expect(indicator.borderColor).toBe(indicator.token);
    expect(indicator.backgroundImage).toContain("linear-gradient");
    expect(indicator.gapLeft).toBeCloseTo(0, 0);
    expect(indicator.gapRight).toBeCloseTo(0, 0);
    expect(indicator.height).toBeGreaterThanOrEqual(24);
    expect(indicator.zIndex).toBeGreaterThan(10);
    expect(indicator.pointerEvents).toBe("none");
    for (const offset of [12, 35, 80, 120]) {
      await scroll.evaluate((element, value) => { element.scrollTop = value; }, offset);
      await expect(frame).toHaveAttribute("data-overflow-top", "true");
      const current = await readIndicator();
      expect(current.zIndex).toBe(indicator.zIndex);
      expect(current.borderColor).toBe(indicator.token);
      expect(current.backgroundImage).toBe(indicator.backgroundImage);
    }
    await scroll.focus();
    await page.keyboard.press("Home");
    await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(0);
    await expect(frame).toHaveAttribute("data-overflow-top", "false");
    expect((await readIndicator()).content).toBe("none");
  }
});

test("mobile sidebar drawer removes the top-half separator and scrolls primary links, shortcuts, and recents together", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const company = await json(await request.post("/api/companies", { data: { name: "Mobile sidebar scroll review" } }));
  const preferences = await json(await request.get("/api/workspace-preferences/me"));
  await page.route("**/api/workspace-preferences/me", route => route.fulfill({ json: { ...preferences, coordinatorWorkspaceEnabled: true } }));
  await page.addInitScript(() => {
    localStorage.setItem("paperclip:browser-data-owner", "local-board");
    localStorage.removeItem("paperclip.theme");
    localStorage.setItem("paperclip.coordinator.pinned-nav.v1:local-board", JSON.stringify(["/apps", "/projects", "/routines"]));
  });
  for (let i = 1; i <= 20; i++) {
    const task = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: `Mobile sidebar review task ${i}`, status: "todo" } }));
    await json(await request.post(`/api/companies/${company.id}/recent-tasks/me`, { data: { issueId: task.id, touch: true } }));
  }
  await page.goto(`/${company.issuePrefix}/decisions`);
  await page.getByRole("button", { name: "Open sidebar" }).click();

  const drawer = page.locator('[data-mobile-drawer="true"]');
  const nav = drawer.getByRole("navigation", { name: "Workspace navigation" });
  const scroll = nav.getByRole("region", { name: "Sidebar navigation" });
  const frame = scroll.locator("..");
  const chat = scroll.getByRole("link", { name: /^Chat/ });
  const tasks = scroll.getByRole("link", { name: /^Tasks/ });
  const inbox = scroll.getByRole("link", { name: /^Inbox/ });
  const projects = scroll.getByRole("link", { name: "Projects", exact: true });

  await expect(drawer.locator(".design-sidebar-fixed-primary")).toHaveCount(0);
  await expect(frame).toHaveAttribute("data-unified", "true");
  await expect(frame).toHaveAttribute("data-overflow-top", "false");
  await expect(inbox).toBeVisible();
  await expect(projects).toBeVisible();
  await expect(scroll.getByText("Mobile sidebar review task 20", { exact: true })).toBeVisible();

  const readTopCue = () => frame.evaluate(element => getComputedStyle(element, "::before").content);
  expect(await readTopCue()).toBe("none");

  const before = await Promise.all([chat.boundingBox(), tasks.boundingBox(), inbox.boundingBox(), projects.boundingBox()]);
  expect(before.every(Boolean)).toBe(true);

  await scroll.evaluate(element => { element.scrollTop = 260; });
  await expect.poll(async () => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(200);
  await expect(frame).toHaveAttribute("data-overflow-top", "false");
  expect(await readTopCue()).toBe("none");

  const after = await Promise.all([chat.boundingBox(), tasks.boundingBox(), inbox.boundingBox(), projects.boundingBox()]);
  expect(after.every(Boolean)).toBe(true);
  for (const index of [0, 1, 2, 3]) {
    expect(after[index]!.y).toBeLessThan(before[index]!.y - 150);
  }
});
