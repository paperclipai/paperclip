import type { ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Issue, IssueThreadInteraction } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import type { DocumentRevisionActorMaps } from "@/components/DocumentRevisionControls";
import { IssuePlanDecompositionsSection } from "@/components/IssuePlanDecompositionsSection";
import { TaskDocumentPanel } from "@/components/task-side-panel/TaskDocumentPanel";
import { useIssuePlanDocument } from "@/hooks/useIssuePlanDocument";
import { queryKeys } from "@/lib/queryKeys";

interface IssuePropertiesPlansTabProps {
  issue: Issue;
  /** Retained for host parity with the other tabs; the Plans tab no longer
   * renders its own approval control (PAP-418). */
  inline?: boolean;
  agentMap?: DocumentRevisionActorMaps["agentMap"];
  userProfileMap?: DocumentRevisionActorMaps["userProfileMap"];
  /** Ignore the center page URL hash when rendered inside an embedded right-panel task view. */
  isolateUrl?: boolean;
  /** Local annotation hash to focus a thread/comment without reading or mutating the center URL. */
  locationHash?: string;
  /** Owning task route pathname for copying annotation links when embedded in a right panel. */
  annotationLinkPathname?: string;
  mentions?: TaskDocumentPanelProps["mentions"];
  documents?: TaskDocumentPanelProps["documents"];
  onOpenDocument?: TaskDocumentPanelProps["onOpenDocument"];
}

type TaskDocumentPanelProps = ComponentProps<typeof TaskDocumentPanel>;

function hasPendingPlanConfirmation(interactions: IssueThreadInteraction[] | undefined): boolean {
  return (interactions ?? []).some(
    (interaction) =>
      interaction.kind === "request_confirmation"
      && interaction.status === "pending"
      && interaction.payload.target?.type === "issue_document"
      && interaction.payload.target.key === "plan",
  );
}

/**
 * Plans tab of the properties pane.
 *
 * Owns the plan surface: the `plan` document itself (formerly pinned above
 * the tabs via IssueDocumentsSection, which the chat shell gates off)
 * rendered above the accepted-plan decomposition history. Structured live
 * PlanEntry/todo streaming is a flagged protocol dependency (demonstrated in
 * the /dev/task-chat-lab harness).
 */
export function IssuePropertiesPlansTab({
  issue,
  agentMap,
  userProfileMap,
  isolateUrl = false,
  locationHash,
  annotationLinkPathname,
  mentions,
  documents,
  onOpenDocument,
}: IssuePropertiesPlansTabProps) {
  const { data: planDocument, isLoading: planDocumentLoading } = useIssuePlanDocument(issue.id);

  const { data } = useQuery({
    queryKey: queryKeys.issues.acceptedPlanDecompositions(issue.id),
    queryFn: () => issuesApi.listAcceptedPlanDecompositions(issue.id),
  });
  const { data: interactions } = useQuery({
    queryKey: queryKeys.issues.interactions(issue.id),
    queryFn: () => issuesApi.listInteractions(issue.id),
  });
  const hasPlans = (data?.length ?? 0) > 0;
  const pendingPlanConfirmation = hasPendingPlanConfirmation(interactions);

  if (!planDocument && !hasPlans) {
    return (
      <div className="px-1 py-6 text-sm text-muted-foreground">
        {planDocumentLoading ? (
          "Loading plan…"
        ) : issue.workMode === "planning" ? (
          <div className="space-y-2">
            <p>This task is in plan mode but no plan document has been written yet.</p>
            {pendingPlanConfirmation ? (
              <p className="text-amber-foreground">
                A plan confirmation is pending, but the plan document it should confirm is missing.
              </p>
            ) : null}
          </div>
        ) : (
          "No plan yet. The plan document, accepted plans, and their revisions will appear here."
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4 py-2">
      {/* Plan approval lives in ONE place — the plan confirmation card in the
          conversation thread (PAP-418). This tab now only shows the plan itself
          and its accepted-revision history, so there is no second surface to
          approve from. */}
      {planDocument ? (
        <section data-testid="issue-plan-document" className="space-y-3">
          <TaskDocumentPanel
            companyId={issue.companyId}
            issueId={issue.id}
            documentKey="plan"
            initialDocument={planDocument}
            agentMap={agentMap}
            userProfileMap={userProfileMap}
            isolateUrl={isolateUrl}
            locationHash={locationHash}
            annotationLinkPathname={annotationLinkPathname}
            mentions={mentions}
            documents={documents}
            onOpenDocument={onOpenDocument}
            defaultMode={pendingPlanConfirmation ? "suggesting" : "editing"}
          />
        </section>
      ) : null}
      {hasPlans ? (
        <IssuePlanDecompositionsSection issueId={issue.id} issueIdentifier={issue.identifier} />
      ) : null}
    </div>
  );
}
