import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ trace: "retain-on-failure" });

// The tenant UI and task database are real. Cloud is an external dependency:
// simulate its entry endpoint and independent session states at the HTTP edge.
for (const cloudOrigin of ["https://cloud.example.test", "https://cloud-staging.example.test"]) {
  for (const entry of ["auth", "task"] as const) {
    test(`Cloud recovery preserves the task (${cloudOrigin}, ${entry})`, async ({ page, request, baseURL }, testInfo) => {
      const companyResponse = await request.post("/api/companies", { data: { name: `Cloud auth ${randomUUID()}` } });
      expect(companyResponse.ok()).toBe(true);
      const company = await companyResponse.json();
      const issueResponse = await request.post(`/api/companies/${company.id}/issues`, {
        data: { title: "Return here after Cloud sign-in", status: "backlog" },
      });
      expect(issueResponse.ok()).toBe(true);
      const issue = await issueResponse.json();
      const target = `/${company.issuePrefix}/issues/${issue.identifier}?view=activity#recovered`;
      let authenticated = false;
      let handoffs = 0;
      let formWasRendered = false;
      await page.exposeFunction("reportInstanceLoginForm", () => { formWasRendered = true; });
      await page.addInitScript(() => {
        new MutationObserver(() => {
          if (document.querySelector('input[autocomplete="current-password"]')) {
            void (window as unknown as { reportInstanceLoginForm: () => Promise<void> }).reportInstanceLoginForm();
          }
        }).observe(document, { childList: true, subtree: true });
      });
      const healthResponse = await request.get("/api/health");
      expect(healthResponse.ok()).toBe(true);
      const cloudHealth = {
        ...await healthResponse.json(), status: "ok", deploymentMode: "authenticated", bootstrapStatus: "ready",
        auth: {
          externalSignInUrl: `${cloudOrigin}/v1/stacks/test-workspace/entry-redirect`,
          externalSignOutUrl: "/cloud/logout",
          providerLabel: "Paperclip Cloud",
        },
        features: {
          companyCreation: { mode: "external", externalUrl: `${cloudOrigin}/stacks/new` },
          organizationPortfolioUrl: `${cloudOrigin}/orgs?manage=1`,
          companyRenameRenumbersPrefix: true,
          managedByLabel: "Paperclip Cloud",
          managedRuntime: true,
          managedOAuthBroker: true,
          trialInferenceAvailable: true,
        },
        cloud: { managed: true, managedBy: "paperclip-cloud", cloudBaseUrl: cloudOrigin, stackSlug: "test-workspace" },
      };
      await page.route("**/api/health", (route) => route.fulfill({ json: cloudHealth }));
      await page.route("**/api/auth/get-session", (route) => route.fulfill(authenticated ? {
        json: { session: { id: "test-session", userId: "local-board" }, user: { id: "local-board", email: "test@example.test", name: "Test user", image: null } },
      } : { status: 401, json: { error: "User authentication required" } }));
      await page.route(`${cloudOrigin}/v1/stacks/test-workspace/entry-redirect?**`, async (route) => {
        handoffs++;
        expect(new URL(route.request().url()).searchParams.get("returnTo")).toBe(target);
        authenticated = true;
        await route.fulfill({ status: 302, headers: { Location: `${baseURL}${target}` } });
      });
      const returnedFromCloud = page.waitForURL((url) => handoffs === 1 && url.href === `${baseURL}${target}`);
      await page.goto(entry === "auth" ? `/auth?next=${encodeURIComponent(target)}` : target);
      await returnedFromCloud;
      await expect(page.getByRole("heading", { name: issue.title, exact: true })).toBeVisible();
      expect(page.url()).toBe(`${baseURL}${target}`);
      expect(handoffs).toBe(1);
      expect(formWasRendered).toBe(false);
      await page.screenshot({ path: testInfo.outputPath("cloud-session-recovered.png") });
      await page.reload();
      await expect(page.getByRole("heading", { name: issue.title, exact: true })).toBeVisible();
      expect(handoffs).toBe(1);
      expect(formWasRendered).toBe(false);
    });
  }
}

test("self-hosted auth still shows the instance sign-in form", async ({ page }) => {
  await page.route("**/api/auth/get-session", (route) => route.fulfill({ status: 401, json: { error: "User authentication required" } }));
  await page.goto("/auth");
  await expect(page.getByRole("heading", { name: "Sign in to Paperclip", exact: true })).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
});
