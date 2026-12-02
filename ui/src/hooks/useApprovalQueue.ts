import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { approvalsApi } from "../api/approvals";
import { attentionApi } from "../api/attention";
import { toolsApi } from "../api/tools";
import { useAccountIdentity } from "../api/companies-query";
import { buildApprovalQueue } from "../lib/approval-queue";
import { queryKeys } from "../lib/queryKeys";

export function useApprovalQueue(companyId: string | null | undefined) {
  const account = useAccountIdentity();
  const scope = companyId ?? "__none__";
  const enabled = !!companyId && account.current;
  const attention = useQuery({
    queryKey: [...queryKeys.attention(scope), account.userId, "approvals"],
    queryFn: () => attentionApi.list(scope, { all: true, includeDismissed: true }),
    enabled,
  });
  const board = useQuery({
    queryKey: queryKeys.approvals.list(scope),
    queryFn: () => approvalsApi.list(scope),
    enabled,
  });
  const tools = useQuery({
    queryKey: queryKeys.tools.actionRequests(scope, "pending"),
    queryFn: () => toolsApi.listActionRequests(scope, "pending"),
    enabled,
  });
  const entries = useMemo(
    () => enabled ? buildApprovalQueue(attention.data?.items ?? [], board.data ?? [], tools.data?.actionRequests ?? []) : [],
    [enabled, attention.data, board.data, tools.data],
  );

  return { entries, attention, board, tools, userId: account.userId, accountReady: account.current };
}
