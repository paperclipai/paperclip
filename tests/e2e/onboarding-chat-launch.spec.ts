import { test, expect } from "@playwright/test";
import {
  expectLandsOnChatWithoutDashboardBounce,
  instrumentNavLog,
} from "./helpers/onboarding-landing";
import {
  assertOnlyChatExists,
  choiceReplies,
  expectWelcomeCardAboveComposer,
  fixtureAgentName,
  installAgentFixture,
  installLaunchIntercepts,
  runOnboardingWizard,
  welcomeFixtureText,
} from "./onboarding-chat.shared";

test.describe("Chat launch after onboarding wizard", () => {
  test("a Cloud-provisioned company opens its first chat through the starter model", async ({ page, baseURL }) => {
    const name = `Cloud welcome ${Date.now()}`;
    const created = await page.request.post("/api/companies", { data: { name } });
    expect(created.ok()).toBe(true);
    const company = await created.json();
    await installAgentFixture(page, baseURL, true);
    await page.route("**/api/health", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), deploymentMode: "authenticated",
        auth: {
          externalSignInUrl: "https://cloud.example.test/v1/stacks/welcome/entry-redirect",
          externalSignOutUrl: "/cloud/logout",
          providerLabel: "Paperclip Cloud",
        },
        features: {
          companyCreation: { mode: "external", externalUrl: "https://cloud.example.test/stacks/new" },
          organizationPortfolioUrl: "https://cloud.example.test/orgs?manage=1",
          companyRenameRenumbersPrefix: true,
          managedByLabel: "Paperclip Cloud",
          managedRuntime: true,
          managedOAuthBroker: true,
          trialInferenceAvailable: true,
        },
        cloud: { managed: true, managedBy: "paperclip-cloud", cloudBaseUrl: "https://cloud.example.test", stackSlug: "welcome" } } });
    });
    await page.route("**/api/instance/settings/experimental", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), enableManagedSandboxOnly: true, enableCloudTrialInference: true } });
    });
    await page.route("**/cloud-inference/status", route => route.fulfill({
      json: { status: "not_issued", defaultModel: "openrouter/test-starter-model" },
    }));
    await page.goto(`/${company.issuePrefix}/onboarding`);
    await page.locator("#onboarding-agent-name").fill(fixtureAgentName);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    const hire = page.waitForRequest(req => req.url().endsWith("/agent-hires") && req.method() === "POST");
    await page.getByRole("button", { name: "Start free" }).click();
    expect((await hire).postDataJSON()).toMatchObject({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "opencode", model: "openrouter/test-starter-model" },
      runtimeConfig: { cloudTrialInference: true },
    });
    await page.getByRole("button", { name: "Get started" }).click();
    await expect(page.getByText(welcomeFixtureText, { exact: true })).toBeVisible();
    await expectWelcomeCardAboveComposer(page);
    const card = page.getByTestId("task-chat-composer-takeover");
    const capabilities = card.getByRole("radio", { name: "Tell me what Paperclip can do" });
    await card.getByRole("radio", { name: "Interview me about my goals" }).focus();
    await page.keyboard.press("Tab");
    await expect(capabilities).toBeFocused();
    await expect(capabilities).toHaveCSS("outline-style", "solid");
    await expect(capabilities).toHaveCSS("outline-width", "2px");
    await expect(capabilities).toHaveCSS("outline-offset", "-2px");
    await expect(capabilities).not.toBeChecked();
    await page.keyboard.press("Space");
    await expect(capabilities).toBeChecked();
    const runs = () => page.request.get(`/api/companies/${company.id}/heartbeat-runs`).then(r => r.json());
    expect(await runs()).toHaveLength(0);
    await card.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText(choiceReplies.show_capabilities, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await runs()).toHaveLength(1);
    await assertOnlyChatExists(page, name);
  });

  test("pasting a Claude code connects automatically and continues onboarding", async ({ page, baseURL }) => {
    await installLaunchIntercepts(page, baseURL);
    let verified = false;
    let submissions = 0;
    let attempts = 0;
    const sessionId = "00000000-0000-4000-8000-000000000001";
    await page.route("**/ai-connections/local/attempts", route => {
      attempts++;
      return route.fulfill({ status: 201, json: { sessionId, expiresAt: "2099-01-01T00:00:00Z" } });
    });
    await page.context().route("https://claude.ai/oauth/authorize?fixture=auto-paste", route =>
      route.fulfill({ contentType: "text/html", body: "<title>Test provider</title>" }));
    await page.route("**/ai-connections/local/check", route => route.fulfill({ json: verified
      ? { status: "ready" }
      : { status: "sign_in_required", authorizationUrl: "https://claude.ai/oauth/authorize?fixture=auto-paste" },
    }));
    await page.route("**/ai-connections/local/attempts/*/code", async route => {
      expect(route.request().postDataJSON()).toEqual({ browserCode: "fixture-authorization-code" });
      submissions++;
      await route.fulfill({ json: { ok: true } });
    });
    const companyName = `E2E-ClaudePaste-${Date.now()}`;
    await runOnboardingWizard(page, companyName, { source: /Claude/, complete: async () => {
      const code = page.getByRole("textbox", { name: "Authorization code", exact: true });
      await expect(code).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
      const newTab = page.context().waitForEvent("page");
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
      const provider = await newTab;
      await provider.bringToFront();
      await page.bringToFront();
      await expect(code).toBeEditable();
      await page.reload();
      await expect(code).toBeVisible({ timeout: 10_000 });
      await expect(code).toBeEditable();
      await expect(page.getByRole("button", { name: "Waiting for code…" })).toBeDisabled();
      expect(attempts).toBe(1);
      await provider.close();
      await code.evaluate(input => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "fixture-authorization-code");
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      });
      const finishing = page.getByRole("status").filter({ hasText: "Finishing sign-in" });
      await expect(finishing.locator("svg.animate-spin")).toBeVisible();
      await expect(page.getByRole("button", { name: "Connecting…", exact: true })).toBeDisabled();
      verified = true;
    } });
    expect(submissions).toBe(1);
    await assertOnlyChatExists(page, companyName);
  });

  test("opens chat without creating a task or project", async ({ page, baseURL }) => {
    await instrumentNavLog(page);
    await installLaunchIntercepts(page, baseURL);

    const companyName = `E2E-TypingIntro-${Date.now()}`;
    await runOnboardingWizard(page, companyName);

    await expectLandsOnChatWithoutDashboardBounce(page);
    await assertOnlyChatExists(page, companyName);
    await page.screenshot({ path: test.info().outputPath("onboarding-chat.png"), fullPage: true });
  });

  // PAP-404 regression: the dashboard bounce only fires when the instance
  // already has a company for the route-sync effect to reset selection to.
  // Seed one first, then onboard a brand-new company and assert we still land
  // in chat without a dashboard bounce.
  test("lands on chat even when a company already exists", async ({
    page,
    baseURL,
  }) => {
    await instrumentNavLog(page);
    await installLaunchIntercepts(page, baseURL);

    // Seed a pre-existing company so the companies list is non-empty when the
    // wizard launches — the exact condition that reproduced the bounce.
    const seedRes = await page.request.post("/api/companies", {
      data: { name: `E2E-Seed-${Date.now()}` },
    });
    expect(seedRes.ok()).toBe(true);

    const companyName = `E2E-TypingIntro-Existing-${Date.now()}`;
    await runOnboardingWizard(page, companyName);

    await expectLandsOnChatWithoutDashboardBounce(page);
    await assertOnlyChatExists(page, companyName);
  });
});
