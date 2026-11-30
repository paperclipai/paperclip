import { test, expect } from "@playwright/test";

/**
 * E2E: the naming step creates the first agent's setup draft, so an
 * environment that prepares a computer per agent can start on it while the
 * agent is named. The draft carries the typed name, and a reload in the
 * naming step keeps the name typed after it.
 */

const COMPANY_NAME = `E2E-Early-Setup-${Date.now()}`;

test.describe("Onboarding wizard", () => {
  test("the naming step creates the setup draft and keeps the typed name", async ({ page }) => {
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
    await page.getByPlaceholder("e.g. Northwind Labs").fill(COMPANY_NAME);
    const draftCreated = page.waitForResponse((response) =>
      response.request().method() === "POST"
      && /^\/api\/companies\/[^/]+\/agents$/.test(new URL(response.url()).pathname), { timeout: 30_000 });
    await page.getByRole("button", { name: /^Continue/ }).click();

    // The draft exists while the naming step is still on screen.
    const nameField = page.locator("#onboarding-agent-name");
    await nameField.waitFor({ timeout: 30_000 });
    const draft = await (await draftCreated).json();
    await expect(nameField).toBeVisible();
    expect(draft).toMatchObject({ pauseReason: "setup", metadata: { setupAdapterPending: true } });
    const companyId: string = draft.companyId;
    const readDraft = async () =>
      (await (await page.request.get(`/api/agents/${draft.id}?companyId=${companyId}`)).json()) as { name: string };

    await nameField.fill("Ada");
    await expect.poll(async () => (await readDraft()).name, { timeout: 15_000 }).toBe("Ada");

    // A name typed after a reload in the naming step wins over the draft's.
    await page.reload();
    await nameField.waitFor({ timeout: 30_000 });
    await nameField.fill("Grace");
    await page.getByRole("button", { name: "Next" }).click();

    await expect(page.getByRole("radio").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("onboarding-wizard").getByText("Grace", { exact: true })).toBeVisible();
    await expect.poll(async () => (await readDraft()).name, { timeout: 15_000 }).toBe("Grace");

    // The connect step adopted the same record rather than creating another.
    const agents = await (await page.request.get(`/api/companies/${companyId}/agents`)).json() as Array<{ id: string; status: string }>;
    expect(agents.filter((agent) => agent.status !== "terminated").map((agent) => agent.id)).toEqual([draft.id]);

    expect(pageErrors, pageErrors.join("\n")).toHaveLength(0);
  });
});
