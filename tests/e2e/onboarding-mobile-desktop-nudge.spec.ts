import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { BrowserContext, BrowserContextOptions } from "@playwright/test";

const controlPlane = "https://my.paperclip.app";
const canonicalTenant = "https://example-workspace.paperclip.app";
const stackSlug = "example-workspace";
const mobileOptions: BrowserContextOptions = {
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
};

test("a Cloud mobile visitor copies the canonical tenant, can sign in there on desktop, or can keep going", async ({ browser, request, baseURL }, testInfo) => {
  const companyResponse = await request.post("/api/companies", { data: { name: `Mobile handoff ${randomUUID()}` } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const healthResponse = await request.get("/api/health");
  expect(healthResponse.ok()).toBe(true);
  const cloudHealth = {
    ...await healthResponse.json(),
    cloud: {
      managed: true, managedBy: "paperclip-cloud", cloudBaseUrl: controlPlane, stackSlug,
      runtimeIdentity: { canonicalOrigin: canonicalTenant, stackSlug },
    },
  };
  const featureResponse = await request.get("/api/instance/settings/experimental");
  expect(featureResponse.ok()).toBe(true);
  const featureSettings = { ...await featureResponse.json(), enableConferenceRoomChat: true };
  const mobile = await browser.newContext({ ...mobileOptions, baseURL });
  const continuedMobile = await browser.newContext({ ...mobileOptions, baseURL });
  const desktop = await browser.newContext({ baseURL, viewport: { width: 1280, height: 1080 }, serviceWorkers: "block", reducedMotion: "reduce" });

  let desktopSignedIn = false;
  let cloudRedirects = 0;
  async function fixture(context: BrowserContext, workspace: { id: string }, needsDesktopSignIn = false) {
    await context.route("**/api/health", (route) => route.fulfill({
      json: { ...cloudHealth, ...(needsDesktopSignIn ? { deploymentMode: "authenticated", bootstrapStatus: "ready" } : {}) },
    }));
    await context.route("**/api/auth/get-session", async (route) => {
      if (needsDesktopSignIn && !desktopSignedIn) {
        return route.fulfill({ status: 401, json: { error: "Board authentication required" } });
      }
      const response = await route.fetch();
      const session = await response.json();
      delete session.boardBootstrap;
      return route.fulfill({ response, json: session });
    });
    if (needsDesktopSignIn) {
      await context.route((url) => url.pathname === "/api/cli-auth/me", (route) => route.fulfill({
        json: { userId: "local-board", isInstanceAdmin: false, companyIds: [workspace.id] },
      }));
      await context.route(`${controlPlane}/v1/stacks/${stackSlug}/entry-redirect?**`, (route) => {
        cloudRedirects++;
        expect(new URL(route.request().url()).searchParams.get("returnTo")).toBe("/onboarding");
        desktopSignedIn = true;
        return route.fulfill({ status: 302, headers: { Location: new URL("/onboarding", baseURL).href } });
      });
    }
    await context.route((url) => url.pathname === "/api/companies", (route) => route.request().method() === "GET"
      ? route.fulfill({ json: [workspace] }) : route.continue());
    await context.route("**/api/instance/settings/experimental", (route) => route.request().method() === "GET"
      ? route.fulfill({ json: featureSettings }) : route.continue());
  }

  try {
    await mobile.grantPermissions(["clipboard-read", "clipboard-write"]);
    await fixture(mobile, company);
    await fixture(desktop, company, true);
    const page = await mobile.newPage();
    const mobileHealth = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/health");
    await page.goto(`/${company.issuePrefix}/onboarding?invite=not-for-desktop#phone`);
    expect((await (await mobileHealth).json()).cloud).toEqual(cloudHealth.cloud);
    await page.locator("#onboarding-agent-name").fill("Scout");
    await expect.poll(() => page.evaluate(() => matchMedia("(width < 40rem)").matches)).toBe(true);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    const nudge = page.getByRole("region", { name: "Setup is easier on desktop" });
    await expect(nudge).toBeVisible();
    await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
    await expect(page.getByRole("radio").first()).toBeVisible();
    const progress = page.locator('button[aria-current="step"]').locator("..");
    const dots = progress.locator('button > span[aria-hidden="true"]');
    await expect(dots).toHaveCount(3);
    expect(await dots.evaluateAll((indicators) => indicators.every((indicator) => {
      const { width, height } = indicator.getBoundingClientRect();
      return width > 0 && width === height && parseFloat(getComputedStyle(indicator).borderTopLeftRadius) >= width / 2;
    }))).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("mobile-01-nudge.png"), animations: "disabled" });

    await nudge.getByRole("button", { name: "Continue on desktop" }).click();
    const handoff = nudge.getByRole("textbox", { name: "Desktop setup link" });
    const destination = new URL("/onboarding", canonicalTenant);
    await expect(handoff).toHaveValue(destination.href);
    await expect(nudge).toContainText("You may need to re-enter setup choices.");
    const copy = nudge.getByRole("button", { name: "Copy setup link" });
    await expect(copy).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("mobile-cloud-https-handoff.png"), animations: "disabled" });
    await copy.click();
    const copied = nudge.getByRole("button", { name: "Link copied" });
    await expect(copied).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(destination.href);
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: async () => {
          throw new DOMException("Clipboard access denied", "NotAllowedError");
        },
      });
      Object.defineProperty(document, "execCommand", { value: () => false });
    });
    await copied.click();
    await expect(nudge.getByText("Automatic copy is unavailable. Copy the selected link manually.")).toBeVisible();
    await expect(handoff).toBeFocused();
    expect(await handoff.evaluate((element: HTMLInputElement) =>
      element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0))).toBe(destination.href);
    expect(await (await request.get(`/api/companies/${company.id}/agents`)).json()).toEqual([]);

    const desktopPage = await desktop.newPage();
    await desktopPage.goto(destination.pathname);
    const desktopName = desktopPage.locator("#onboarding-agent-name");
    await expect(desktopName).toBeVisible({ timeout: 25_000 });
    await desktopName.scrollIntoViewIfNeeded();
    expect(cloudRedirects).toBe(1);
    expect(new URL(desktopPage.url()).pathname).toBe(destination.pathname);
    await expect(desktopName).not.toHaveValue("Scout");
    await expect(desktopPage.getByRole("region", { name: "Setup is easier on desktop" })).toHaveCount(0);
    await desktopPage.screenshot({ path: testInfo.outputPath("mobile-03-desktop-handoff.png"), animations: "disabled" });
    await expect.poll(async () => (await (await request.get(`/api/companies/${company.id}/agents`)).json()))
      .toEqual([expect.objectContaining({ pauseReason: "setup" })]);

    const continuedResponse = await request.post("/api/companies", { data: { name: `Continue mobile ${randomUUID()}` } });
    expect(continuedResponse.ok()).toBe(true);
    const continuedCompany = await continuedResponse.json();
    await fixture(continuedMobile, continuedCompany);
    const continuedPage = await continuedMobile.newPage();
    await continuedPage.goto(`/${continuedCompany.issuePrefix}/onboarding`);
    await continuedPage.locator("#onboarding-agent-name").fill("Scout");
    await continuedPage.getByRole("button", { name: "Next", exact: true }).click();
    const continuedNudge = continuedPage.getByRole("region", { name: "Setup is easier on desktop" });
    await continuedNudge.getByRole("button", { name: "Keep going here" }).click();
    await expect(continuedNudge).toHaveCount(0);
    await expect(continuedPage.getByRole("radio").first()).toBeFocused();
    await expect(continuedPage.getByRole("heading", { name: "Connect a model" })).toBeVisible();
    await expect.poll(async () => (await (await request.get(`/api/companies/${continuedCompany.id}/agents`)).json())
      .map((agent: { name: string }) => agent.name)).toEqual(["Scout"]);
    await continuedPage.screenshot({ path: testInfo.outputPath("mobile-04-kept-going.png"), animations: "disabled" });
  } finally {
    await mobile.close();
    await continuedMobile.close();
    await desktop.close();
  }
});

test("self-hosted mobile onboarding keeps its original model step and agent draft", async ({ browser, request, baseURL }) => {
  const response = await request.post("/api/companies", { data: { name: `Local mobile ${randomUUID()}` } });
  expect(response.ok()).toBe(true);
  const company = await response.json();
  const origin = await request.get("/api/health");
  expect(origin.ok()).toBe(true);
  expect((await origin.json()).cloud).toBeUndefined();

  const features = await request.get("/api/instance/settings/experimental");
  expect(features.ok()).toBe(true);
  const featureSettings = { ...await features.json(), enableConferenceRoomChat: true };
  const mobile = await browser.newContext({ ...mobileOptions, baseURL });
  try {
    await mobile.route("**/api/instance/settings/experimental", (route) => route.request().method() === "GET"
      ? route.fulfill({ json: featureSettings }) : route.continue());
    const page = await mobile.newPage();
    await page.goto(`/${company.issuePrefix}/onboarding`);
    await page.locator("#onboarding-agent-name").fill("Local Scout");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
    await expect(page.getByRole("radio").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue on desktop" })).toHaveCount(0);
    await expect.poll(async () => (await (await request.get(`/api/companies/${company.id}/agents`)).json())
      .map((agent: { name: string }) => agent.name)).toEqual(["Local Scout"]);
  } finally {
    await mobile.close();
  }
});
