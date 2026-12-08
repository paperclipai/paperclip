import { test, expect } from "@playwright/test";

const COMPANY_NAME = `E2E-Early-Setup-${Date.now()}`;

test.describe("Onboarding wizard", () => {
  test("the naming step creates the setup draft and keeps the typed name", async ({ page, browser, baseURL }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/onboarding");
    const startBtn = page.getByRole("button", { name: /Start Onboarding|New Organization|Add Agent/ });
    if (await startBtn.count()) await startBtn.first().click();
    const createCard = page.getByRole("button", { name: /Build a new organization/ });
    if (await createCard.count()) await createCard.first().click();

    await expect(
      page.getByRole("heading", { name: "What is the name of your organization?" }),
    ).toBeVisible({ timeout: 15_000 });
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(COMPANY_NAME);
    const draftCreated = page.waitForResponse((response) =>
      response.request().method() === "POST"
      && /^\/api\/companies\/[^/]+\/agents$/.test(new URL(response.url()).pathname), { timeout: 30_000 });
    await page.getByRole("button", { name: /^Continue/ }).click();

    const nameField = page.locator("#onboarding-agent-name");
    await nameField.waitFor({ timeout: 30_000 });
    const draft = await (await draftCreated).json();
    await expect(nameField).toBeVisible();
    expect(draft).toMatchObject({ pauseReason: "setup", metadata: { setupAdapterPending: true } });
    const companyId: string = draft.companyId;
    const readDraft = async () =>
      (await (await page.request.get(`/api/agents/${draft.id}?companyId=${companyId}`)).json()) as { name: string };

    // The dashboard resumes the provisional record even if the browser closed
    // before its owner entered a name.
    const company = await (await page.request.get(`/api/companies/${companyId}`)).json();
    await page.goto(`/${company.issuePrefix}/dashboard`);
    await expect(nameField).toBeVisible();
    await nameField.fill("Ada");
    await expect.poll(async () => (await readDraft()).name, { timeout: 15_000 }).toBe("Ada");

    await page.reload();
    await nameField.waitFor({ timeout: 30_000 });
    await nameField.fill("Grace");
    await expect.poll(async () => (await readDraft()).name, { timeout: 15_000 }).toBe("Grace");
    await page.getByRole("button", { name: "Next" }).click();

    await expect(page.getByRole("radio").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("onboarding-wizard").getByText("Grace", { exact: true })).toBeVisible();
    await expect.poll(async () => (await readDraft()).name, { timeout: 15_000 }).toBe("Grace");

    const secondBrowser = await browser.newContext({ baseURL });
    try {
      const other = await secondBrowser.newPage();
      await other.goto(`/${company.issuePrefix}/chats`);
      const wizard = other.getByTestId("onboarding-wizard");
      await expect(wizard.getByText("Grace", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(wizard.getByRole("radio").first()).toBeVisible();
    } finally {
      await secondBrowser.close();
    }

    const agents = await (await page.request.get(`/api/companies/${companyId}/agents`)).json() as Array<{ id: string; status: string }>;
    expect(agents.filter((agent) => agent.status !== "terminated").map((agent) => agent.id)).toEqual([draft.id]);

    expect(pageErrors, pageErrors.join("\n")).toHaveLength(0);
  });
});
