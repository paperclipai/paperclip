import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocumentRevision, Issue, IssueThreadInteraction } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import {
  DocumentHistoricalPreviewBanner,
  DocumentRevisionPicker,
  type DocumentRevisionActorMaps,
} from "@/components/DocumentRevisionControls";
import { queryKeys } from "@/lib/queryKeys";
import { deriveDocumentRevisionState } from "@/lib/document-revisions";
import { IssuePlanDecompositionsSection } from "@/components/IssuePlanDecompositionsSection";
import { MarkdownBody } from "@/components/MarkdownBody";
import { DocumentAnnotationsCountChip, IssueDocumentAnnotations } from "@/components/IssueDocumentAnnotations";
import { useIssuePlanDocument } from "@/hooks/useIssuePlanDocument";
import { useLocation } from "@/lib/router";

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
}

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
  locationHash: locationHashOverride,
  annotationLinkPathname,
}: IssuePropertiesPlansTabProps) {
  const queryClient = useQueryClient();
  const { data: planDocument, isLoading: planDocumentLoading } = useIssuePlanDocument(issue.id);
  const location = useLocation();
  const [annotationPanelOpen, setAnnotationPanelOpen] = useState(false);
  const [revisionMenuOpen, setRevisionMenuOpen] = useState(false);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(null);
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedRevisionId(null);
    setRestoreError(null);
  }, [issue.id]);

  const { data } = useQuery({
    queryKey: queryKeys.issues.acceptedPlanDecompositions(issue.id),
    queryFn: () => issuesApi.listAcceptedPlanDecompositions(issue.id),
  });
  const { data: interactions } = useQuery({
    queryKey: queryKeys.issues.interactions(issue.id),
    queryFn: () => issuesApi.listInteractions(issue.id),
  });
  const revisionsQuery = useQuery<DocumentRevision[]>({
    queryKey: queryKeys.issues.documentRevisions(issue.id, "plan"),
    queryFn: () => issuesApi.listDocumentRevisions(issue.id, "plan"),
    enabled: Boolean(planDocument) && (revisionMenuOpen || Boolean(selectedRevisionId)),
  });

  const restoreMutation = useMutation({
    mutationFn: (targetRevisionId: string) =>
      issuesApi.restoreDocumentRevision(issue.id, "plan", targetRevisionId),
    onSuccess: () => {
      setRestoreError(null);
      setSelectedRevisionId(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issue.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documentRevisions(issue.id, "plan") });
    },
    onError: (error) => {
      setRestoreError(describeError(error, { action: "restore the plan revision" }).body);
    },
  });

  const revisionState = useMemo(
    () => (planDocument ? deriveDocumentRevisionState(planDocument, revisionsQuery.data ?? []) : null),
    [planDocument, revisionsQuery.data],
  );

  const selectedHistoricalRevision = useMemo(() => {
    if (!selectedRevisionId || !revisionState) return null;
    const match = revisionState.revisions.find((r) => r.id === selectedRevisionId) ?? null;
    if (!match || match.id === revisionState.currentRevision.id) return null;
    return match;
  }, [revisionState, selectedRevisionId]);

  const isHistoricalPreview = Boolean(selectedHistoricalRevision);
  const displayedBody = selectedHistoricalRevision?.body ?? planDocument?.body ?? "";
  const displayedRevisionNumber = selectedHistoricalRevision?.revisionNumber ?? planDocument?.latestRevisionNumber ?? 1;
  const displayedUpdatedAt = selectedHistoricalRevision?.createdAt ?? planDocument?.updatedAt ?? null;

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
          <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            <DocumentRevisionPicker
              currentDocument={planDocument}
              revisions={revisionsQuery.data ?? []}
              loading={revisionsQuery.isFetching}
              error={revisionsQuery.error}
              onRetry={() => void revisionsQuery.refetch()}
              open={revisionMenuOpen}
              onOpenChange={setRevisionMenuOpen}
              displayedRevisionNumber={displayedRevisionNumber}
              selectedRevisionId={selectedHistoricalRevision?.id ?? null}
              historicalPreview={isHistoricalPreview}
              onSelectRevision={(revision, isCurrentRevision) => {
                setRestoreError(null);
                setSelectedRevisionId(isCurrentRevision ? null : revision.id);
              }}
              onOpenDiff={() => setDiffModalOpen(true)}
              agentMap={agentMap}
              userProfileMap={userProfileMap}
            />
            {displayedUpdatedAt ? (
              <>
                <span aria-hidden>·</span>
                <span>
                  {`updated ${new Date(displayedUpdatedAt).toLocaleString([], {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}`}
                </span>
              </>
            ) : null}
            {!isHistoricalPreview ? (
              <DocumentAnnotationsCountChip
                issueId={issue.id}
                docKey="plan"
                panelOpen={annotationPanelOpen}
                onToggle={() => setAnnotationPanelOpen((open) => !open)}
              />
            ) : null}
          </div>
          {isHistoricalPreview && selectedHistoricalRevision ? (
            <DocumentHistoricalPreviewBanner
              revisionNumber={selectedHistoricalRevision.revisionNumber}
              onReturnToLatest={() => {
                setRestoreError(null);
                setSelectedRevisionId(null);
              }}
              canRestore={!planDocument.lockedAt}
              onRestore={() => restoreMutation.mutate(selectedHistoricalRevision.id)}
              restoring={restoreMutation.isPending}
              restoreError={restoreError}
            />
          ) : null}
          <IssueDocumentAnnotations
            issueId={issue.id}
            doc={{
              key: "plan",
              latestRevisionId: selectedHistoricalRevision?.id ?? planDocument.latestRevisionId,
              latestRevisionNumber: displayedRevisionNumber,
            }}
            bodyMarkdown={displayedBody}
            draftDirty={false}
            draftConflicted={false}
            historicalPreview={isHistoricalPreview}
            locationHash={locationHashOverride ?? (isolateUrl ? "" : location.hash)}
            annotationLinkPathname={annotationLinkPathname}
            panelOpen={annotationPanelOpen}
            onPanelOpenChange={setAnnotationPanelOpen}
            panelPlacement="popover"
          >
            <MarkdownBody>{displayedBody}</MarkdownBody>
          </IssueDocumentAnnotations>
          <DocumentDiffModal
            issueId={issue.id}
            documentKey="plan"
            latestRevisionNumber={planDocument.latestRevisionNumber}
            open={diffModalOpen}
            onOpenChange={setDiffModalOpen}
            initialLeftRevisionNumber={isHistoricalPreview ? displayedRevisionNumber : undefined}
            initialRightRevisionNumber={isHistoricalPreview ? planDocument.latestRevisionNumber : undefined}
          />
        </section>
      ) : null}
      {hasPlans ? (
        <IssuePlanDecompositionsSection issueId={issue.id} issueIdentifier={issue.identifier} />
      ) : null}
    </div>
  );
}
