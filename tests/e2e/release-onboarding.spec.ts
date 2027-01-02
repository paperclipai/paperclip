import { expect, test } from "@playwright/test";
import { completeOnboarding, openOnboarding } from "../release-smoke/onboarding-scenario";

test("the release onboarding scenario passes against PR source", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/onboarding");
  await completeOnboarding(page, {
    companyName: `Source-Release-Smoke-${Date.now()}`,
    agentName: "Release Smoke Lead",
    anthropicApiKey: "paperclip-e2e-personal-claude-key",
  });
});

test("a fresh release scenario resets drafts before startup without erasing later progress", async ({ page }) => {
  await page.route("**/onboarding", route => route.fulfill({
    contentType: "text/html",
    body: `<body><script>
      const draft = JSON.parse(localStorage.getItem("paperclip-onboarding-state") ?? "null");
      document.body.innerHTML = draft?.step === 3
        ? '<label for="onboarding-agent-name">Agent name</label><input id="onboarding-agent-name"><button>Next</button>'
        : '<label for="onboarding-company-name">Name</label><input id="onboarding-company-name"><button>Continue</button>';
    </script></body>`,
  }));
  await page.goto("/onboarding");
  await page.evaluate(() => {
    const draft = JSON.stringify({ step: 3, companyName: "Previous scenario" });
    localStorage.setItem("paperclip-onboarding-state", draft);
    window.addEventListener("pagehide", () => localStorage.setItem("paperclip-onboarding-state", draft));
  });
  await openOnboarding(page);
  await expect(page.locator("#onboarding-company-name")).toBeVisible();
  await expect(page.locator("#onboarding-agent-name")).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem("paperclip-onboarding-state", JSON.stringify({ step: 3 })));
  await page.reload();
  await expect(page.locator("#onboarding-agent-name")).toBeVisible();
  await openOnboarding(page);
  await expect(page.locator("#onboarding-company-name")).toBeVisible();
});
