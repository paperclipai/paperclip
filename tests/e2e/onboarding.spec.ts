import { test, expect } from "@playwright/test";

/**
 * E2E: Onboarding wizard flow (NUX Phase 2 expanded wizard).
 *
 * The wizard now opens on a front door (path picker) and the "Create a new
 * company" path runs:
 *   Step 0  — Front door (Create a new company / Level up existing)
 *   Step 1a — Name your organization (creates the company)
 *   Step 2  — Hire your team lead (adapter picker)
 *   Step 3+ — Launch celebration → CEO chat → hiring plan → orientation
 *
 * This test covers the deterministic, LLM-free core: it drives the front door
 * through company naming (which creates the company) and verifies the wizard
 * advances to the team-lead step without asking for a mission.
 *
 * The tail (CEO chat at step 4, hiring-plan generation at step 5, final
 * landing) depends on a live LLM and is verified separately during manual /
 * LLM-backed QA — see PAP-50.
 */

const COMPANY_NAME = `E2E-Test-${Date.now()}`;

test.describe("Onboarding wizard", () => {
  test("create-company path: naming creates the company, and no goal is invented", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // `--data-dir` starts a new server, not a new browser profile. Keep a
    // resumable draft here so this ordinary browser condition is covered when
    // the company-list invalidation runs after the create request.
    await page.addInitScript(() => {
      localStorage.setItem("paperclip-onboarding-state", JSON.stringify({
        step: 1,
        companyName: "",
        createdCompanyId: null,
      }));
    });
    let delayCompanyListRefetch = false;
    await page.route("**/api/companies", async (route) => {
      if (delayCompanyListRefetch && route.request().method() === "GET") {
        // Keep the invalidation observable: a background fetch must not reset
        // the in-progress wizard.
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await route.continue();
    });

    // New-NUX surfaces are flag-gated default-OFF (PAP-136/137/138): turn the
    // experimental flag on for this throwaway instance before driving them.
    const flagRes = await page.request.patch("/api/instance/settings/experimental", {
      data: { enableConferenceRoomChat: true },
    });
    expect(flagRes.ok()).toBe(true);

    await page.goto("/onboarding");

    // The wizard may open on a launcher card or directly on the capsule
    // wizard; the front door (step 0) requires a click into the create path.
    const startBtn = page.getByRole("button", {
      name: /Start Onboarding|New Organization|Add Agent/,
    });
    if (await startBtn.count()) {
      await startBtn.first().click();
    }
    const createCard = page.getByRole("button", { name: /Build a new organization/ });
    if (await createCard.count()) {
      await createCard.first().click();
    }

    // Step 1 — Name your organization.
    await expect(
      page.getByRole("heading", { name: "What is the name of your organization?" }),
    ).toBeVisible({ timeout: 15_000 });
    const organizationName = page.getByRole("textbox", { name: "Name", exact: true });
    await organizationName.fill(COMPANY_NAME);
    delayCompanyListRefetch = true;
    const firstSetupResponse = page.waitForResponse(response =>
      response.request().method() === "POST" && /^\/api\/companies\/[^/]+\/agents$/.test(new URL(response.url()).pathname),
      { timeout: 30_000 });
    await page.getByRole("button", { name: /^Continue/ }).click();

    // Step 1's "Next" now creates the company and goes straight to the agent.
    // The mission step used to sit between them and do the creating; onboarding
    // no longer asks for the mission, which is collected later in the app.
    await page.waitForSelector("#onboarding-agent-name", {
      timeout: 30_000,
    });

    // Verify the company + company-level goal were persisted.
    const baseUrl = page.url().split("/").slice(0, 3).join("/");
    const companiesRes = await page.request.get(`${baseUrl}/api/companies`);
    expect(companiesRes.ok()).toBe(true);
    const companies = await companiesRes.json();
    const company = companies.find(
      (c: { name: string }) => c.name === COMPANY_NAME,
    );
    expect(company, `company ${COMPANY_NAME} should exist`).toBeTruthy();

    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(organizationName).toHaveValue(COMPANY_NAME);
    await organizationName.fill("");
    await expect(organizationName).toHaveValue("");
    await expect(page.getByPlaceholder("e.g. Acme Co., Marketing department, Bob's team")
      .and(page.locator(":placeholder-shown"))).toBeVisible();
    const continueButton = page.getByRole("button", { name: "Continue", exact: true });
    await expect(continueButton).toBeDisabled();
    await organizationName.fill(COMPANY_NAME);
    await continueButton.click();

    // And no company-level goal, which is the point rather than an omission.
    // Onboarding no longer asks for a mission, so writing one here would mean
    // inventing a goal the customer never chose. The mission is collected later
    // in the app, and the absence is what leaves room for it.
    const goalsRes = await page.request.get(
      `${baseUrl}/api/companies/${company.id}/goals`,
    );
    expect(goalsRes.ok()).toBe(true);
    const goals = await goalsRes.json();
    const companyGoal = (Array.isArray(goals) ? goals : []).find(
      (g: { level?: string }) => g.level === "company",
    );
    expect(
      companyGoal,
      "onboarding must not invent a mission the customer never gave",
    ).toBeFalsy();

    const firstSetup = await (await firstSetupResponse).json();
    expect(firstSetup).toMatchObject({ companyId: company.id, pauseReason: "setup", metadata: { setupAdapterPending: true } });
    await page.locator("#onboarding-agent-name").fill("Ada");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect.poll(async () => (await (await page.request.get(`/api/agents/${firstSetup.id}?companyId=${company.id}`)).json()).name)
      .toBe("Ada");
    await expect(page.getByRole("radio").first()).toBeVisible();
    await expect(page.locator('[role="radio"][aria-checked="true"]')).toHaveCount(0);

    // The roster path saves on Choose adapter, then configures that same row.
    await page.goto(`/${company.issuePrefix}/agents/all`);
    await page.getByRole("toolbar", { name: "Agents controls" }).getByRole("button", { name: "New Agent", exact: true }).click();
    await page.getByLabel("Agent name", { exact: true }).fill("Atlas");
    const nextSetupResponse = page.waitForResponse(response =>
      response.request().method() === "POST" && response.url().endsWith(`/api/companies/${company.id}/agents`));
    await page.getByRole("button", { name: "Choose adapter", exact: true }).click();
    const nextSetup = await (await nextSetupResponse).json();
    expect(nextSetup).toMatchObject({ name: "Atlas", pauseReason: "setup", metadata: { setupAdapterPending: true } });
    await expect(page.getByRole("heading", { name: "Choose an adapter", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("main").getByRole("link", { name: /^Atlas / }).click();
    await expect(page.getByRole("button", { name: "Run now", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Finish setup", exact: true })).toHaveCount(1);
    await page.reload();
    await expect(page.getByRole("button", { name: "Finish setup", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Run now", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Finish setup", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Choose an adapter", exact: true })).toBeVisible();
    await page.locator("label").filter({ has: page.locator('input[name="new-agent-adapter"][value="codex_local"]') }).click();
    await page.getByRole("button", { name: "Configure agent", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connect a model", exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("setupAgentId")).toBe(nextSetup.id);
    const saved = await (await page.request.get(`/api/agents/${nextSetup.id}?companyId=${company.id}`)).json();
    expect(saved).toMatchObject({ id: nextSetup.id, name: "Atlas", pauseReason: "setup", metadata: { setupAdapterPending: false } });
    const records = await (await page.request.get(`/api/companies/${company.id}/agents`)).json();
    expect(records.map((agent: { id: string }) => agent.id).sort()).toEqual([firstSetup.id, nextSetup.id].sort());

    // The expanded wizard must not crash the app (Rules-of-Hooks regression).
    expect(pageErrors, pageErrors.join("\n")).toHaveLength(0);
  });

  test("the mark and labels keep their size as a single model source collapses", async ({ page }) => {
    await page.route("**/api/adapters", async (route) => {
      const response = await route.fetch();
      const adapters = await response.json();
      await route.fulfill({ response, json: adapters.map((adapter: { type: string }) =>
        adapter.type === "codex_local" ? { ...adapter, disabled: true } : adapter,
      ) });
    });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.clock.install();
    await page.goto("/onboarding");
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(`E2E-Picker-${Date.now()}`);
    await page.getByRole("button", { name: /^Continue/ }).click();
    await page.locator("#onboarding-agent-name").fill("Ada");
    await page.locator("#onboarding-agent-name").press("Enter");
    await page.getByRole("button", { name: "Use API key instead" }).click();
    const group = page.getByRole("radiogroup", { name: "Model source" });
    await expect(group.getByRole("radio")).toHaveCount(1);
    const source = group.getByRole("radio", { name: /Claude/ });
    await source.focus();
    await page.evaluate(() => document.fonts.ready);
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));

    const content = [source.locator("img"), source.getByText("Claude", { exact: true }), source.getByText("API key", { exact: true })];
    const measureContent = () => Promise.all(content.map((locator) => locator.evaluate((element) => {
      const range = document.createRange();
      if (element instanceof HTMLImageElement) range.selectNode(element);
      else range.selectNodeContents(element);
      const { width, height } = range.getBoundingClientRect();
      return { width, height };
    })));
    const tileWidth = () => source.evaluate((element) => element.getBoundingClientRect().width);
    const resting = await measureContent();
    const fullWidth = await tileWidth();

    await source.press("Enter");
    await page.clock.runFor(80);
    const movingWidth = await tileWidth();
    const moving = await measureContent();
    await page.clock.runFor(512);
    expect(movingWidth).toBeLessThan(fullWidth);
    expect(movingWidth).toBeGreaterThan(await tileWidth());
    for (const [index, bounds] of moving.entries()) {
      expect(bounds.width).toBeCloseTo(resting[index]!.width, 1);
      expect(bounds.height).toBeCloseTo(resting[index]!.height, 1);
    }
  });

  test("the Advanced tab carries the chosen harness and its provider through to the hire", async ({ page }) => {
    // Stubbed on purpose: this proves the tab hands Gemini and its Google key to
    // the probe and the hire. That the key itself works is Google's answer, not
    // this test's.
    await page.route("**/test-environment", route => route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        adapterType: "gemini_local",
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    }));
    await page.route("**/ai-connections**", route => {
      const url = route.request().url();
      if (url.endsWith("/ai-connections/default")) return route.fulfill({ status: 204 });
      if (route.request().method() === "POST") return route.fulfill({
        status: 201,
        json: { connectionId: "7f2b1e4a-1f5c-4a3e-9a55-0f1d2c3b4a5e", grantId: "5d4c3b2a-1f0e-4d3c-8b7a-6f5e4d3c2b1a" },
      });
      return route.fulfill({ json: { currentUserId: "local-board", connections: [] } });
    });
    await page.route("**/agent-hires", route => route.fulfill({
      status: 201,
      json: { agent: { id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" } },
    }));

    await page.goto("/onboarding");
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(`E2E-Advanced-${Date.now()}`);
    await page.getByRole("button", { name: /^Continue/ }).click();
    await page.locator("#onboarding-agent-name").fill("Ada");
    await page.locator("#onboarding-agent-name").press("Enter");

    const tabs = page.getByRole("tablist", { name: "Model source category" });
    await expect(tabs.getByRole("tab", { name: "Recommended" })).toHaveAttribute("aria-selected", "true");
    await tabs.getByRole("tab", { name: "Advanced" }).click();
    await expect(tabs.getByRole("tab", { name: "Advanced" })).toHaveAttribute("aria-selected", "true");

    const row = page.getByRole("radiogroup", { name: "Model source" });
    await expect(row.getByRole("radio")).toHaveCount(4);
    await row.getByRole("radio", { name: /Gemini/ }).click();

    const key = page.getByPlaceholder("Enter API key here");
    await expect(key).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
    await key.fill("e2e-gemini-api-key");
    await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();

    const probe = page.waitForRequest(request =>
      request.method() === "POST" && request.url().endsWith("/adapters/gemini_local/test-environment"));
    const hireRequest = page.waitForRequest(request =>
      request.method() === "POST" && request.url().endsWith("/agent-hires"));
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await probe;

    const hire = (await hireRequest).postDataJSON();
    expect(hire).toMatchObject({
      name: "Ada",
      adapterType: "gemini_local",
      onboardingFirstAgent: true,
      runtimeConfig: { aiConnection: { provider: "google", method: "api_key" } },
    });
  });

  test("connect step starts the sign-in when the source is chosen, rather than hiring, when the signal reports no credential", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const flagRes = await page.request.patch("/api/instance/settings/experimental", {
      data: { enableConferenceRoomChat: true },
    });
    expect(flagRes.ok()).toBe(true);

    // The login panel's capability gate requires a sandbox environment with a
    // login-capable provider, and this throwaway instance has neither: it
    // only auto-creates the local environment. Add one fake sandbox
    // environment to the real list, make it the instance default, and declare
    // its provider's login pseudo-terminal capability — this reproduces the
    // gate a real sandbox-backed instance would already pass, without
    // changing any other field the rest of the page depends on.
    const FAKE_SANDBOX_ENVIRONMENT_ID = "c0e01740-05eb-41ea-bdbe-6358b712e26f";
    const FAKE_SANDBOX_PROVIDER = "e2e-fake-provider";

    await page.route("**/environments", async (route) => {
      const response = await route.fetch();
      const environments = await response.json();
      environments.push({
        id: FAKE_SANDBOX_ENVIRONMENT_ID,
        name: "E2E fake sandbox",
        description: null,
        driver: "sandbox",
        status: "active",
        config: { provider: FAKE_SANDBOX_PROVIDER },
        envVars: {},
        metadata: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await route.fulfill({ response, json: environments });
    });

    await page.route("**/environments/capabilities", async (route) => {
      const response = await route.fetch();
      const capabilities = await response.json();
      capabilities.sandboxProviders[FAKE_SANDBOX_PROVIDER] = {
        status: "supported",
        supportsSavedProbe: true,
        supportsUnsavedProbe: true,
        supportsRunExecution: true,
        supportsReusableLeases: false,
        supportsInteractiveSetup: false,
        interactiveSetupConnectionTypes: [],
        supportsTemplateCapture: false,
        supportsTemplateDelete: false,
        supportsLoginPty: true,
        source: "plugin",
      };
      await route.fulfill({ response, json: capabilities });
    });

    await page.route("**/instance/settings", async (route) => {
      const response = await route.fetch();
      const settings = await response.json();
      settings.defaultEnvironmentId = FAKE_SANDBOX_ENVIRONMENT_ID;
      await route.fulfill({ response, json: settings });
    });

    // Report no ready credential, so the wizard shows the login panel right
    // after the adapter is picked, before it ever runs an adapter test.
    await page.route("**/adapters/*/auth-signal*", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ status: "absent" }),
      }),
    );

    await page.route("**/api/adapters?**", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("environmentId") !== FAKE_SANDBOX_ENVIRONMENT_ID) return route.continue();
      url.searchParams.delete("environmentId");
      const response = await route.fetch({ url: url.toString() });
      expect(response.ok()).toBe(true);
      await route.fulfill({ response });
    });

    let persistedAgentId = "";
    let persistedAgentStatus = 0;
    await page.route("**/api/agents/*", async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      const body = route.request().postDataJSON();
      if (body.defaultEnvironmentId !== FAKE_SANDBOX_ENVIRONMENT_ID) return route.continue();
      const response = await route.fetch({ postData: JSON.stringify({ ...body, defaultEnvironmentId: null }) });
      persistedAgentId = new URL(route.request().url()).pathname.split("/").at(-1)!;
      persistedAgentStatus = response.status();
      await route.fulfill({ response });
    });

    // The sign-in Connect now starts. Stubbed so the card is deterministic:
    // the session start answers, and the guarded prompt read hands back an
    // authorization URL for the card's link row.
    let loginStarts = 0;
    await page.route("**/setup-token-login-sessions", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          sessionId: `e2e-setup-token-session-${++loginStarts}`,
          status: "pending",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      }),
    );
    await page.route("**/setup-token-login-sessions/*/prompt", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          authorizationUrl: "https://claude.ai/oauth/authorize?code=true&client=e2e",
          transportAdvisory: null,
        }),
      }),
    );
    await page.route(/\/setup-token-login-sessions\/e2e-setup-token-session-\d+$/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          sessionId: route.request().url().split("/").at(-1),
          status: "pending",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      }),
    );

    // Fail the adapter test the "Connect" button runs, so the hire gate
    // blocks the create and this test can prove no agent is hired.
    await page.route("**/test-environment", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          adapterType: "claude_local",
          status: "fail",
          checks: [
            {
              code: "claude_cli_not_found",
              level: "fail",
              message: "The claude CLI was not found on this host.",
            },
          ],
          testedAt: new Date().toISOString(),
        }),
      }),
    );

    let hireCalled = false;
    await page.route("**/agent-hires", (route) => {
      hireCalled = true;
      return route.continue();
    });

    await page.goto("/onboarding");

    const startBtn = page.getByRole("button", {
      name: /Start Onboarding|New Organization|Add Agent/,
    });
    if (await startBtn.count()) {
      await startBtn.first().click();
    }
    const createCard = page.getByRole("button", { name: /Build a new organization/ });
    if (await createCard.count()) {
      await createCard.first().click();
    }

    await expect(
      page.getByRole("heading", { name: "What is the name of your organization?" }),
    ).toBeVisible({ timeout: 15_000 });
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(`${COMPANY_NAME}-auth-signal`);
    await page.getByRole("button", { name: /^Continue/ }).click();

    await page.waitForSelector("#onboarding-agent-name", { timeout: 30_000 });
    await page.locator("#onboarding-agent-name").fill("Ada");
    await page.getByRole("button", { name: "Next" }).click();

    // Step 4 (Connect a model). By role rather than by label, because which
    // adapters the row offers depends on the registry this environment reports.
    const source = page.getByRole("radio").first();
    await source.waitFor({ timeout: 30_000 });

    // Nothing before the row is answered: the card is the answer to the tile,
    // and the button has nothing to do until there is a source to do it with.
    const cardInstruction = page.getByText("Return to this window and enter the authorization code.");
    await expect(cardInstruction).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();

    // Answering the row is what starts the sign-in — this is the ordering the
    // step exists to enforce, since a hire here would file an agent with no
    // credential to run on. It is also the whole of the interaction: there is
    // no second press between choosing a source and being signed in.
    await source.click();

    await expect(cardInstruction).toBeVisible({ timeout: 30_000 });
    const signInButton = page.getByRole("button", { name: "Sign in", exact: true });
    await expect(signInButton).toBeVisible({ timeout: 15_000 });
    await expect(signInButton).toBeEnabled();
    await expect.poll(() => persistedAgentStatus).toBe(200);
    const persisted = await page.request.get(`/api/agents/${persistedAgentId}`);
    expect(persisted.ok()).toBe(true);
    expect(await persisted.json()).toMatchObject({ id: persistedAgentId, name: "Ada", defaultEnvironmentId: null });
    await expect(
      page.getByRole("button", { name: "Next", exact: true }),
    ).toBeDisabled({ timeout: 15_000 });
    // No "Use saved login" here: the hire step applies a stored login itself.
    await expect(page.getByRole("button", { name: "Use saved login" })).toHaveCount(0);
    expect(hireCalled).toBe(false);

    let cancellations = 0;
    await page.route("**/setup-token-login-sessions/*/cancel", async route => {
      cancellations++;
      await route.fulfill({ status: 204 });
    });
    const back = page.getByRole("button", { name: "Back", exact: true });
    await back.click();
    await expect(source).toHaveAttribute("aria-checked", "false");
    await expect.poll(() => cancellations).toBe(1);
    await page.evaluate(() => {
      const state = window as typeof window & { cancelledLoginPrompts: number };
      state.cancelledLoginPrompts = 0;
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/prompt")) init?.signal?.addEventListener("abort", () => { state.cancelledLoginPrompts++; }, { once: true });
        return fetch(input, init);
      };
    });
    let finishPrompt!: () => void;
    let promptStarted!: () => void;
    const pendingPrompt = new Promise<void>(resolve => { finishPrompt = resolve; });
    const promptRequest = new Promise<void>(resolve => { promptStarted = resolve; });
    await page.route("**/setup-token-login-sessions/*/prompt", async route => {
      promptStarted();
      await pendingPrompt;
      await route.fulfill({ json: { authorizationUrl: "https://claude.ai/oauth/authorize?late=true", transportAdvisory: null } }).catch(() => {});
    });
    await source.click();
    await promptRequest;
    await back.click();
    await expect.poll(() => page.evaluate(() => (window as typeof window & { cancelledLoginPrompts: number }).cancelledLoginPrompts)).toBe(1);
    finishPrompt();
    await expect(source).toHaveAttribute("aria-checked", "false");
    await expect.poll(() => cancellations).toBe(2);
    await expect(cardInstruction).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    expect(hireCalled).toBe(false);

    expect(pageErrors, pageErrors.join("\n")).toHaveLength(0);
  });

  test("name-only setup saves the Grok Build adapter on the same record without an advanced picker", async ({ page }) => {
    const previous = await (await page.request.get("/api/instance/settings/experimental")).json();
    await page.request.patch("/api/instance/settings/experimental", { data: { enableNativeRunner: true } });
    try {
      const response = await page.request.post("/api/companies", { data: { name: `${COMPANY_NAME}-grok-setup` } });
      expect(response.ok()).toBe(true);
      const company = await response.json();
      const adaptersResponse = await page.request.get(`/api/adapters?companyId=${company.id}`);
      expect(adaptersResponse.ok()).toBe(true);
      const adapters = await adaptersResponse.json() as Array<{ type: string; defaultRunner?: string }>;
      const grokAdapter = adapters.find(adapter => adapter.type === "grok_local");
      expect(grokAdapter).toBeDefined();
      const expectsPaperclipRunner = grokAdapter?.defaultRunner === "paperclip";
      await page.goto(`/${company.issuePrefix}/agents/all`);
      await page.getByRole("toolbar", { name: "Agents controls" }).getByRole("button", { name: "New Agent", exact: true }).click();
      await page.getByLabel("Agent name", { exact: true }).fill("Galen");
      const setupResponse = page.waitForResponse(result => result.request().method() === "POST"
        && result.url().endsWith(`/api/companies/${company.id}/agents`));
      await page.getByRole("button", { name: "Choose adapter", exact: true }).click();
      const setup = await (await setupResponse).json();
      await expect(page.getByRole("heading", { name: "Choose an adapter", exact: true })).toBeVisible();
      await expect(page.getByRole("dialog").locator("summary").filter({ hasText: "Advanced" })).toHaveCount(0);
      await page.locator("label").filter({ has: page.locator('input[name="new-agent-adapter"][value="grok_local"]') }).click();
      await page.getByRole("button", { name: "Configure agent", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Connect a model", exact: true })).toBeVisible();
      expect(new URL(page.url()).searchParams.get("setupAgentId")).toBe(setup.id);
      const saved = await (await page.request.get(`/api/agents/${setup.id}?companyId=${company.id}`)).json();
      expect(saved).toMatchObject(expectsPaperclipRunner
        ? { id: setup.id, adapterType: "paperclip_runner", pauseReason: "setup",
            adapterConfig: { provider: "acpx", acpxAgent: "grok", model: "grok-4.7" }, metadata: { setupAdapterPending: false } }
        : { id: setup.id, adapterType: "grok_local", pauseReason: "setup",
            metadata: { setupAdapterPending: false } });
    } finally {
      await page.request.patch("/api/instance/settings/experimental", { data: { enableNativeRunner: previous.enableNativeRunner === true } });
    }
  });
});
