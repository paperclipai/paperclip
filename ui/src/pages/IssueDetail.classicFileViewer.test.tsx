// @vitest-environment jsdom
import { setupMobileIssueDetailHarness } from "./IssueDetail.mobile.test-fixture";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { IssueDetail } from "./IssueDetail";

vi.mock("../components/FileViewerSheet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../components/FileViewerSheet")>()),
  FileViewerSheet: () => <div data-testid="file-viewer-sheet-sentinel" />,
}));

const fixture = setupMobileIssueDetailHarness();
const { Harness, flush, testState } = fixture;

const ISSUE_VIEW_SLOT = {
  type: "detailTab", id: "screen", displayName: "Issue view", exportName: "View",
  entityTypes: ["issue"], pluginId: "issue-view", pluginKey: "example.issue-view",
  pluginDisplayName: "Issue view", pluginVersion: "1.0.0",
  taskSidePanel: { availabilityPath: "/issues/:entityId/view" },
};

function enableFileViewer() {
  const inner = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(rawUrl, "http://localhost").pathname === "/api/instance/settings/experimental") {
      return new Response(JSON.stringify({ enableStreamlinedUi: true, enableExperimentalFileViewer: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return inner(input, init);
  }) as typeof fetch;
}

async function renderClassicBrowse({ mobile = false } = {}) {
  testState.classicTaskInterface = true;
  testState.isMobile = mobile;
  enableFileViewer();
  await act(async () => {
    fixture.root.render(
      <Harness initialEntry="/PAP/issues/PAP-6794?browse=1" renderDesktopPanel>
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Harness>,
    );
  });
  await flush();
}

it("lets the visible Classic side panel own a file link when an issue view opts into it", async () => {
  testState.pluginSlots = [ISSUE_VIEW_SLOT];
  await renderClassicBrowse();
  expect(document.querySelectorAll('[data-testid="task-side-panel-sentinel"]')).toHaveLength(1);
  expect(document.querySelector('[data-testid="file-viewer-sheet-sentinel"]')).toBeNull();
});

it("keeps the file sheet for Classic issues whose side panel is hidden", async () => {
  window.localStorage.setItem("paperclip:panel-visible", "false");
  testState.pluginSlots = [ISSUE_VIEW_SLOT];
  await renderClassicBrowse();
  expect(document.querySelectorAll('[data-testid="file-viewer-sheet-sentinel"]')).toHaveLength(1);
});

it("keeps the file sheet on Classic mobile while the side panel sheet is closed", async () => {
  testState.pluginSlots = [ISSUE_VIEW_SLOT];
  await renderClassicBrowse({ mobile: true });
  expect(document.querySelector('[data-testid="task-side-panel-sentinel"]')).toBeNull();
  expect(document.querySelectorAll('[data-testid="file-viewer-sheet-sentinel"]')).toHaveLength(1);
});

it("keeps the file sheet for Classic issues without a side-panel view", async () => {
  await renderClassicBrowse();
  expect(document.querySelector('[data-testid="task-side-panel-sentinel"]')).toBeNull();
  expect(document.querySelectorAll('[data-testid="file-viewer-sheet-sentinel"]')).toHaveLength(1);
});
