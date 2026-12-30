import { expect, test } from "@playwright/test";

test("pin a project from the Projects list and navigate directly to its page from the sidebar", async ({ page, request }) => {
  const createdCompany = await request.post("/api/companies", { data: { name: "Project pinning" } });
  expect(createdCompany.ok()).toBe(true);
  const company = await createdCompany.json();
  const projectName = "Customer onboarding";
  const taskTitle = "Review the welcome email";
  const createdProject = await request.post(`/api/companies/${company.id}/projects`, {
    data: { name: projectName, icon: "rocket", color: "#2563eb" },
  });
  expect(createdProject.ok()).toBe(true);
  const project = await createdProject.json();
  const createdTask = await request.post(`/api/companies/${company.id}/issues`, {
    data: { title: taskTitle, projectId: project.id, status: "todo" },
  });
  expect(createdTask.ok()).toBe(true);

  const projectsPath = `/${company.issuePrefix}/projects`;
  await page.goto(projectsPath);
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Workspace navigation" });
  const projectLink = nav.getByRole("link", { name: projectName, exact: true });
  await main.getByRole("button", { name: `Pin ${projectName}`, exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === projectsPath);
  await expect(projectLink).toBeVisible();
  await expect(nav.getByRole("button", { name: projectName, exact: true })).toHaveCount(0);

  await page.reload();
  await expect(projectLink).toBeVisible();
  const icon = projectLink.locator('[data-slot="sidebar-nav-icon"] > svg.lucide-rocket');
  await expect(icon).toBeVisible();
  const iconStyles = await icon.evaluate((element) => {
    const svgStyle = getComputedStyle(element);
    const slotStyle = getComputedStyle(element.parentElement!);
    return {
      color: svgStyle.color,
      svgBackground: svgStyle.backgroundColor,
      slotBackground: slotStyle.backgroundColor,
    };
  });
  expect(iconStyles).toEqual({
    color: "rgb(37, 99, 235)",
    svgBackground: "rgba(0, 0, 0, 0)",
    slotBackground: "rgba(0, 0, 0, 0)",
  });

  const label = projectLink.locator("[data-cell-marquee]");
  const idleWidth = await label.evaluate((element) => element.getBoundingClientRect().width);
  await projectLink.hover();
  await expect.poll(() => label.evaluate((element) => element.getBoundingClientRect().width)).toBeLessThan(idleWidth);

  await projectLink.click();
  await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${project.urlKey ?? project.id}/issues`);
  await expect(nav.getByRole("link", { name: taskTitle })).toHaveCount(0);
  await expect(page.getByRole("main")).toContainText(projectName);

  await page.getByTestId("project-chat-actions-menu").click();
  await page.getByTestId("project-tasks-link").click();
  await expect(page.getByRole("main")).toContainText(taskTitle);

  await page.goto(projectsPath);
  await main.getByRole("button", { name: `Unpin ${projectName}`, exact: true }).click();
  await expect(nav.getByRole("button", { name: `Unpin ${projectName}`, exact: true })).toHaveCount(0);
});
