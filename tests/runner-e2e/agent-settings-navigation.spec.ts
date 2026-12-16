import { expect, test } from "@playwright/test";
import { openAgentSettingsInstructions } from "./product-journeys/agent-settings-flow.js";

test("reopens the saved instruction file while an unrelated asset is still loading", async ({ page }) => {
  const url = "https://settings-navigation.test/QA/agents/disposable/instructions";
  const content = "# Saved instructions\n\nUse the saved procedure.\n";
  let documentLoads = 0;
  let assetRequested = false;
  let finishAsset!: () => void;
  const holdAsset = new Promise<void>(resolve => { finishAsset = resolve; });
  await page.route("**/unrelated.png", async route => {
    assetRequested = true;
    await holdAsset;
    await route.abort();
  });
  await page.route(url, route => {
    documentLoads++;
    return route.fulfill({ contentType: "text/html", body: `
      <div role="treeitem" data-file-tree-path="AGENTS.md">AGENTS.md</div>
      <button aria-label="Edit AGENTS.md">Edit</button>
      <pre data-testid="instructions-raw-source">${documentLoads === 1 ? "Old document" : content}</pre>
      ${documentLoads === 2 ? '<img src="/unrelated.png" alt="">' : ""}
    ` });
  });
  page.setDefaultNavigationTimeout(1_000);
  try {
    const opened = await openAgentSettingsInstructions(page, url, "AGENTS.md", content, true);
    await expect.poll(() => assetRequested).toBe(true);
    expect(documentLoads).toBe(2);
    expect(opened.renderedContent).toBe(content);
  } finally {
    finishAsset();
  }
});
