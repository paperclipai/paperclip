import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { taskLifecycleLabelName } from "./task-lifecycle-evidence.ts";
import { applyLifecycleLabel } from "./task-lifecycle.ts";
import { visiblePropertyRow } from "./task-panel.ts";

// Use the shipped picker and API client. Only the server responses are fixtures.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const uiRoot = path.join(root, "ui");
const bundle = await build({
  absWorkingDir: root,
  stdin: { resolveDir: uiRoot, loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
    import { IssueUnifiedLabelsRow } from "./src/components/unified-labels/IssueUnifiedLabelsRow";
    import { queryKeys } from "./src/lib/queryKeys";
    function Labels() {
      const { data } = useQuery({
        queryKey: queryKeys.issues.labels("fixture-company"),
        queryFn: async () => [],
        initialData: [],
        staleTime: Infinity,
      });
      return <IssueUnifiedLabelsRow issue={{id: "fixture-task", kvLabels: {}}}
        companyId="fixture-company" catalog={data} />;
    }
    createRoot(document.getElementById("root")).render(
      <QueryClientProvider client={new QueryClient()}><Labels /></QueryClientProvider>
    );
  ` },
  tsconfig: path.join(uiRoot, "tsconfig.json"),
  define: { "import.meta.env": "{}" },
  bundle: true, write: false, format: "iife", jsx: "automatic",
});
const browser = await chromium.launch({
  ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const name = taskLifecycleLabelName("journey-1234567890000-a1b2c3d4");
  const key = "journey-qa-label-journey-1234567890000-a1b2c3d4";
  const labelsRoute = "/api/companies/fixture-company/labels";
  const writes = [];
  await page.route("https://task.fixture/", route => route.fulfill({
    contentType: "text/html", body: '<div id="root"></div>',
  }));
  await page.route("https://task.fixture/api/issues/fixture-task/kv-labels", async route => {
    writes.push({ method: route.request().method(), body: route.request().postDataJSON() });
    await route.fulfill({ json: { id: "fixture-task", kvLabels: { [key]: "" } } });
  });
  await page.route(`https://task.fixture${labelsRoute}`, async route => {
    const body = route.request().postDataJSON();
    writes.push({ method: route.request().method(), body });
    await route.fulfill({ status: 201, json: { ...body, id: "fixture-label", companyId: "fixture-company" } });
  });
  await page.goto("https://task.fixture/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const row = visiblePropertyRow(page, "Labels");
  const receipt = await applyLifecycleLabel(page, row, name, labelsRoute);
  assert.equal(receipt.status(), 201);
  const label = await receipt.json();
  assert.equal(label.name, name);
  assert.match(label.color, /^#[a-f0-9]{6}$/i);
  assert.deepEqual(writes, [
    { method: "PATCH", body: { set: { [key]: "" }, if: { [key]: null } } },
    { method: "POST", body: { labelKey: key, labelValue: null, name, color: label.color } },
  ]);
  await expect(row.getByText(name, { exact: true })).toBeVisible();
} finally {
  await browser.close();
}
