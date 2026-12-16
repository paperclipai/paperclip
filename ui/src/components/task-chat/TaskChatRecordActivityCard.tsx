import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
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
  const { presentation } = item;

  const handleToggleRestore = async (recordId: string, restore: boolean) => {
    if (!companyId) return;
    setPendingIds((prev) => new Set(prev).add(recordId));
    try {
      await recordsApi.updateRecord(companyId, recordId, { archived: !restore });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.records.all(companyId),
      });
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(recordId);
        return next;
      });
    }
  };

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
          onToggleRestore={companyId ? handleToggleRestore : undefined}
          pendingIds={pendingIds}
        />
      );
    case "redacted":
      return <RecordEdgeNoticeCard notice={presentation.notice} />;
  }
}
