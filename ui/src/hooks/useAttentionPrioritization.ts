import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AttentionPersonalView, AttentionPrioritizationMeta } from "@paperclipai/shared";
import { attentionApi } from "../api/attention";
import {
  loadStoredAttentionSortOrder,
  saveAttentionSortOrder,
  type AttentionSortOrder,
} from "../lib/attention";
import { queryKeys } from "../lib/queryKeys";

export function useAttentionPrioritization(options: {
  companyId: string | null | undefined;
  view: AttentionPersonalView;
  meta: AttentionPrioritizationMeta | undefined;
}) {
  const queryClient = useQueryClient();
  const [storedSortOrder, setStoredSortOrder] = useState<AttentionSortOrder | null>(() =>
    loadStoredAttentionSortOrder(),
  );

  const prioritizationActive = Boolean(options.view === "mine" && options.meta?.active);
  const sortOrder: AttentionSortOrder = storedSortOrder
    ? (!prioritizationActive && storedSortOrder === "priority" ? "newest" : storedSortOrder)
    : (prioritizationActive ? "priority" : "newest");

  const updateSortOrder = (next: AttentionSortOrder) => {
    setStoredSortOrder(next);
    saveAttentionSortOrder(next);
  };

  const resetMutation = useMutation({
    mutationFn: () => attentionApi.resetPrioritization(options.companyId!),
    onSuccess: () => {
      if (options.companyId) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.attention(options.companyId) });
      }
    },
  });

  return {
    prioritizationActive,
    sortOrder,
    updateSortOrder,
    resetPrioritization: () => resetMutation.mutate(),
    resettingPrioritization: resetMutation.isPending,
  };
}
