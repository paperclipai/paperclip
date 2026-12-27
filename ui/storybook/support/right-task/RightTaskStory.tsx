import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Decorator } from "@storybook/react-vite";
import { Route, Routes, useNavigate } from "@/lib/router";
import { Layout } from "@/components/Layout";
import { useCompany } from "@/context/CompanyContext";
import { usePanel } from "@/context/PanelContext";
import { IssueDetail } from "@/pages/IssueDetail";
import { InstanceExperimentalSettings } from "@/pages/InstanceExperimentalSettings";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { queryKeys } from "@/lib/queryKeys";
import {
  taskPanelPropertiesTab,
  taskPanelSubtasksTab,
  taskPanelTaskTab,
  writeTaskSidePanelState,
} from "@/lib/task-side-panel-state";
import {
  createRightTaskFixtureState,
  installRightTaskApi,
  rightTaskAgents,
  rightTaskCompanyId,
  rightTaskProjects,
  rightTaskUserId,
  type RightTaskScenario,
} from "../../fixtures/rightTask";
import { storybookCompanies } from "../../fixtures/paperclipData";

function RightTaskSandbox({
  options,
  children,
}: {
  options: RightTaskScenario;
  children: ReactNode;
}) {
  const [state] = useState(() => createRightTaskFixtureState(options));
  const [ready, setReady] = useState(false);
  const queryClient = useQueryClient();
  const { selectedCompanyId, setSelectedCompanyId } = useCompany();
  const { setPanelVisible } = usePanel();

  useLayoutEffect(() => {
    // Isolate each story run from drafts/outbox state left by sibling stories
    // such as SendMessageInRightPanel.
    try {
      for (const key of Object.keys(localStorage)) {
        if (
          key.includes("issue-301") ||
          key.includes("issue-302") ||
          key.includes("issue-303") ||
          key.includes("PAP-301") ||
          key.includes("PAP-302") ||
          key.includes("PAP-303") ||
          key.includes("comment-outbox") ||
          key.includes("comment-draft")
        ) {
          localStorage.removeItem(key);
        }
      }
    } catch {
      // ignore storage errors
    }
    const restore = installRightTaskApi(state);
    queryClient.setQueryData(queryKeys.companies.all, storybookCompanies);
    queryClient.setQueryData(queryKeys.companies.list(rightTaskUserId), {
      companies: storybookCompanies,
      unauthorized: false,
    });
    queryClient.setQueryData(queryKeys.auth.session, state.session);
    queryClient.setQueryData(queryKeys.access.currentBoardAccess, state.access);
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, state.experimental);
    queryClient.setQueryData(queryKeys.workspacePreferences.mine(rightTaskUserId), {
      userId: rightTaskUserId,
      coordinatorWorkspaceEnabled: false,
      timeZone: "America/Los_Angeles",
      updatedAt: new Date("2026-12-20T15:00:00Z"),
    });
    queryClient.setQueryData(queryKeys.agents.list(rightTaskCompanyId), rightTaskAgents);
    queryClient.setQueryData(queryKeys.projects.list(rightTaskCompanyId), rightTaskProjects);
    queryClient.setQueryData(queryKeys.issues.list(rightTaskCompanyId), state.tasks);
    queryClient.setQueryData(queryKeys.issues.detail("PAP-301"), state.tasks[0]);
    queryClient.setQueryData(queryKeys.issues.detail("issue-301"), state.tasks[0]);
    queryClient.setQueryData(queryKeys.issues.detail("PAP-302"), state.tasks[1]);
    queryClient.setQueryData(queryKeys.issues.detail("issue-302"), state.tasks[1]);
    queryClient.setQueryData(queryKeys.issues.detail("PAP-303"), state.tasks[2]);
    queryClient.setQueryData(queryKeys.issues.detail("issue-303"), state.tasks[2]);

    const openRef = options.initialOpenTaskRef === undefined ? "PAP-302" : options.initialOpenTaskRef;
    if (openRef) {
      const targetTask = state.tasks.find((t) => t.identifier === openRef || t.id === openRef);
      const taskTab = taskPanelTaskTab(openRef, targetTask?.title ?? "Fix Stripe webhook retry backoff");
      writeTaskSidePanelState(rightTaskUserId, rightTaskCompanyId, "issue-301", {
        state: {
          tabs: [taskPanelPropertiesTab(), taskPanelSubtasksTab(), taskTab],
          activeTabId: taskTab.id,
        },
        launcherOpen: false,
        userInteracted: true,
        autoPlanHandled: true,
        updatedAt: Date.now(),
      });
      setPanelVisible(true);
    }

    setSelectedCompanyId(rightTaskCompanyId);
    setReady(true);
    return () => {
      restore();
    };
  }, [state, options.initialOpenTaskRef, queryClient, setSelectedCompanyId, setPanelVisible]);

  return ready && selectedCompanyId === rightTaskCompanyId ? <>{children}</> : null;
}

export const rightTaskDecorator: Decorator = (Story, context) => (
  <RightTaskSandbox key={context.id} options={context.parameters.rightTask ?? {}}>
    <Story />
  </RightTaskSandbox>
);

export function RightTaskProductPage({
  route = "/PAP/issues/PAP-301",
}: {
  route?: string;
}) {
  const navigate = useNavigate();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    navigate(route, { replace: true });
    setReady(true);
  }, [navigate, route]);

  if (!ready) return null;

  return (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="issues/:issueId" element={<IssueDetail />} />
          <Route path="instance/settings/experimental" element={<InstanceExperimentalSettings />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  );
}
