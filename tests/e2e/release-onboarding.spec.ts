import { test } from "@playwright/test";
import { completeOnboarding } from "../release-smoke/onboarding-scenario";

test("the release onboarding scenario passes against PR source", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/onboarding");
  await completeOnboarding(page, {
    companyName: `Source-Release-Smoke-${Date.now()}`,
    agentName: "Release Smoke Lead",
    anthropicApiKey: "paperclip-e2e-personal-claude-key",
  });
});
