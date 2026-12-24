import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import { queryKeys } from "@/lib/queryKeys";
import {
  BulkMutationSummaryCard,
  CleanupArchiveCard,
  CreatedRecordsTableCard,
  RecordEdgeNoticeCard,
  SingleRecordCard,
  UpdatedRecordDiffCard,
} from "./ChatRecordCards";
import type { TaskChatRecordActivityItem } from "./record-activity-items";

export function TaskChatRecordActivityCard({
  item,
  companyId,
}: {
  item: TaskChatRecordActivityItem;
  companyId?: string | null;
}) {
  const queryClient = useQueryClient();
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});
  const [retryingLoad, setRetryingLoad] = useState(false);
  const { presentation } = item;

  const handleRetryLoad = async (recordIds: readonly string[]) => {
    if (!companyId || recordIds.length === 0 || retryingLoad) return;
    setRetryingLoad(true);
    try {
      if (item.onRetry) {
        await item.onRetry();
      } else {
        await Promise.all(
          recordIds.map((recordId) =>
            queryClient.refetchQueries({
              queryKey: queryKeys.records.detail(companyId, recordId),
            }),
          ),
        );
      }
    } finally {
      setRetryingLoad(false);
    }
  };

  const handleToggleRestore = async (recordId: string, restore: boolean) => {
    if (!companyId) return;
    setPendingIds((prev) => new Set(prev).add(recordId));
    setErrorsById((prev) => {
      if (!(recordId in prev)) return prev;
      const next = { ...prev };
      delete next[recordId];
      return next;
    });
    try {
      await recordsApi.updateRecord(companyId, recordId, { archived: !restore });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.records.all(companyId),
      });
    } catch (err) {
      setErrorsById((prev) => ({
        ...prev,
        [recordId]: describeError(err, {
          action: restore ? "restore record" : "re-archive record",
        }).body,
      }));
      throw err;
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(recordId);
        return next;
      });
    }
  };

  const primaryCard = (() => {
    switch (presentation.variant) {
      case "single":
        return <SingleRecordCard record={presentation.record} />;
      case "updated":
        return (
          <UpdatedRecordDiffCard
            record={presentation.record}
            diffs={presentation.diffs}
            notesSummary={presentation.notesSummary}
          />
        );
      case "table":
        return (
          <CreatedRecordsTableCard
            database={presentation.database}
            tableHref={presentation.tableHref}
            columns={presentation.columns}
            rows={presentation.rows}
            totalCreated={presentation.totalCount}
            headline={presentation.headline}
            chipLabel={presentation.chipLabel}
            chipCssVar={presentation.chipCssVar}
            showMutationBadge={presentation.showMutationBadge}
          />
        );
      case "bulk":
        return (
          <BulkMutationSummaryCard
            headline={presentation.headline}
            groups={presentation.groups}
          />
        );
      case "cleanup":
        return (
          <CleanupArchiveCard
            items={presentation.items}
            totalCount={presentation.totalCount}
            onToggleRestore={companyId ? handleToggleRestore : undefined}
            pendingIds={pendingIds}
            errorsById={errorsById}
          />
        );
      case "redacted":
        return <RecordEdgeNoticeCard notice={presentation.notice} />;
      case "error":
        return (
          <RecordEdgeNoticeCard
            notice={presentation.notice}
            retrying={retryingLoad}
            onRetry={companyId ? () => void handleRetryLoad(presentation.recordIds) : undefined}
          />
        );
    }
  })();

  const supplementaryNotices = item.supplementaryNotices ?? [];
  const hasSupplementaryNotices = supplementaryNotices.length > 0;

  return (
    <div
      className={hasSupplementaryNotices ? "space-y-2" : undefined}
      data-testid={hasSupplementaryNotices ? "chat-record-activity-group" : undefined}
    >
      {primaryCard}
      {supplementaryNotices.map((supp, idx) =>
        supp.variant === "redacted" ? (
          <RecordEdgeNoticeCard key={`redacted-${idx}`} notice={supp.notice} />
        ) : (
          <RecordEdgeNoticeCard
            key={`error-${idx}`}
            notice={supp.notice}
            retrying={retryingLoad}
            onRetry={companyId ? () => void handleRetryLoad(supp.recordIds) : undefined}
          />
        ),
      )}
    </div>
  );
}
