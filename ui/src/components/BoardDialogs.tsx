import { lazy, useContext, useEffect } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useDialogActions, useDialogState } from "../context/DialogContext";
import { whenPageSettles } from "../lib/when-page-settles";
import { DeferredOverlay } from "./DeferredOverlay";
import { GitHubStarPrompt } from "./GitHubStarPrompt";

let newIssueDialogImport: Promise<{ default: typeof import("./NewIssueDialog").NewIssueDialog }> | null = null;

export function preloadNewIssueDialog() {
  if (!newIssueDialogImport) {
    newIssueDialogImport = import("./NewIssueDialog")
      .then((module) => ({ default: module.NewIssueDialog }))
      .catch((error) => {
        newIssueDialogImport = null;
        throw error;
      });
  }
  return newIssueDialogImport;
}

const NewIssueDialog = lazy(preloadNewIssueDialog);
const NewProjectDialog = lazy(() => import("./NewProjectDialog").then((module) => ({ default: module.NewProjectDialog })));
const NewGoalDialog = lazy(() => import("./NewGoalDialog").then((module) => ({ default: module.NewGoalDialog })));
const NewAgentDialog = lazy(() => import("./NewAgentDialog").then((module) => ({ default: module.NewAgentDialog })));

export function BoardDialogs() {
  const queryClient = useContext(QueryClientContext);
  const { newIssueOpen, newProjectOpen, newGoalOpen, newAgentOpen } = useDialogState();
  const { closeNewIssue, closeNewProject, closeNewGoal, closeNewAgent } = useDialogActions();

  useEffect(() => {
    if (!queryClient) return;
    return whenPageSettles(queryClient, () => {
      // A background warmup has no user waiting on it. If the chunk is missing,
      // chunk-load recovery has already seen the error, and opening the dialog
      // retries the import, so a failure there reaches the error boundary.
      void preloadNewIssueDialog().catch(() => undefined);
    });
  }, [queryClient]);

  return <>
    <DeferredOverlay requested={newIssueOpen} title="New task" onClose={closeNewIssue}><NewIssueDialog /></DeferredOverlay>
    <DeferredOverlay requested={newProjectOpen} title="New project" onClose={closeNewProject}><NewProjectDialog /></DeferredOverlay>
    <DeferredOverlay requested={newGoalOpen} title="New goal" onClose={closeNewGoal}><NewGoalDialog /></DeferredOverlay>
    <DeferredOverlay requested={newAgentOpen} title="New agent" onClose={closeNewAgent}><NewAgentDialog /></DeferredOverlay>
    <GitHubStarPrompt />
  </>;
}
