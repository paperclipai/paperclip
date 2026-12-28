import { expect, test } from "@playwright/test";
import { openAgentSettingsInstructions } from "./product-journeys/agent-settings-flow.js";

test("reads the exact Markdown source through the editor when the preview renders formatting", async ({ page }) => {
  const url = "https://settings-navigation.test/QA/agents/disposable/instructions";
  const content = "# Saved instructions\n\n*Use the saved procedure.*  \n\n";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: `
    <div role="treeitem" data-file-tree-path="AGENTS.md">AGENTS.md</div>
    <button aria-label="Edit AGENTS.md">Edit</button>
    <button aria-label="Edit source for AGENTS.md" aria-pressed="false">Source</button>
    <div data-testid="instructions-markdown-preview"><h1>Saved instructions</h1><p><em>Use the saved procedure.</em></p></div>
    <textarea aria-label="Instruction file editor" hidden>${content}</textarea>
    <script>
      const source = document.querySelector('button[aria-pressed]');
      source.onclick = () => {
        const editor = document.querySelector('textarea');
        editor.hidden = !editor.hidden;
        source.setAttribute('aria-pressed', String(!editor.hidden));
      };
    </script>
  ` }));

  const opened = await openAgentSettingsInstructions(page, url, "AGENTS.md", content, true);
  expect(opened.renderedContent).toBe(content);
  await expect(page.getByRole("textbox", { name: "Instruction file editor" })).toBeHidden();
});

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

test("waits for the source control when an empty file is still loading", async ({ page }) => {
  const url = "https://settings-navigation.test/QA/agents/disposable/instructions";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: `
    <div role="treeitem" data-file-tree-path="AGENTS.md">AGENTS.md</div>
    <button aria-label="Edit AGENTS.md">Edit</button>
    <button aria-label="Edit source for AGENTS.md" hidden>Source</button>
    <textarea aria-label="Instruction file editor" hidden></textarea>
    <script>
      const edit = document.querySelector('button');
      const source = edit.nextElementSibling;
      const editor = document.querySelector('textarea');
      edit.onclick = () => { editor.value = 'Rich Markdown editor'; editor.hidden = false; };
      source.onclick = () => { editor.hidden = !editor.hidden; };
      document.querySelector('[role="treeitem"]').onclick = () => {
        setTimeout(() => { source.hidden = false; }, 500);
      };
    </script>
  ` }));

  const opened = await openAgentSettingsInstructions(page, url, "AGENTS.md", "");
  expect(opened.renderedContent).toBe("");
  await expect(page.getByRole("textbox", { name: "Instruction file editor" })).toBeHidden();
});

test("can restore after the edited source takes longer than the default assertion timeout to load", async ({ page }) => {
  const url = "https://settings-navigation.test/QA/agents/disposable/instructions";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: `
    <div role="treeitem" data-file-tree-path="AGENTS.md">AGENTS.md</div>
    <button aria-label="Edit source for AGENTS.md" hidden>Source</button>
    <textarea aria-label="Instruction file editor" hidden>Edited</textarea>
    <script>
      const source = document.querySelector('button');
      source.onclick = () => {
        const editor = document.querySelector('textarea');
        editor.hidden = !editor.hidden;
      };
      document.querySelector('[role="treeitem"]').onclick = () => {
        setTimeout(() => { source.hidden = false; }, 5200);
      };
    </script>
  ` }));

  const opened = await openAgentSettingsInstructions(page, url, "AGENTS.md", "Edited");
  await opened.edit.click();
  const editor = page.getByRole("textbox", { name: "Instruction file editor" });
  await editor.fill("Original");
  await expect(editor).toHaveValue("Original");
});
