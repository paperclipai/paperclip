// @vitest-environment jsdom
import { setupMobileIssueDetailHarness } from "./IssueDetail.mobile.test-fixture";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { expect, it } from "vitest";
import { IssueDetail } from "./IssueDetail";

const fixture = setupMobileIssueDetailHarness();
const { Harness, flush, testState } = fixture;

it("mounts the task side panel once on Classic mobile when an issue view opts into it", async () => {
  testState.classicTaskInterface = true;
  testState.pluginSlots = [{
    type: "detailTab", id: "screen", displayName: "Issue view", exportName: "View",
    entityTypes: ["issue"], pluginId: "issue-view", pluginKey: "example.issue-view",
    pluginDisplayName: "Issue view", pluginVersion: "1.0.0",
    taskSidePanel: { availabilityPath: "/issues/:entityId/view" },
  }];
  await act(async () => {
    fixture.root.render(
      <Harness initialEntry="/PAP/issues/PAP-6794" renderDesktopPanel>
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Harness>,
    );
  });
  await flush();
  expect(document.querySelectorAll('[data-testid="task-side-panel-sentinel"]')).toHaveLength(0);

  const mobilePropsBtn = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Properties"], button[title="Properties"]');
  expect(mobilePropsBtn).not.toBeNull();
  await act(async () => {
    mobilePropsBtn!.click();
  });
  await flush();
  const panels = document.querySelectorAll('[data-testid="task-side-panel-sentinel"]');
  expect(panels).toHaveLength(1);
  expect(panels[0]!.closest('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
});
