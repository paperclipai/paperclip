import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { approvals, toolActionRequests, type Db } from "@paperclipai/db";
import type {
  ApprovalStatus,
  IssueThreadInteraction,
  RequestConfirmationInteraction,
} from "@paperclipai/shared";

export async function projectToolActionFormalApprovals(
  db: Pick<Db, "select">,
  interactions: IssueThreadInteraction[],
): Promise<IssueThreadInteraction[]> {
  const candidates = interactions.filter(
    (interaction): interaction is RequestConfirmationInteraction =>
      interaction.kind === "request_confirmation"
      && interaction.status === "pending"
      && Boolean(interaction.payload.toolAction?.actionRequestId),
  );
  if (candidates.length === 0) return interactions;

  const rows = await db
    .select({
      companyId: toolActionRequests.companyId,
      actionRequestId: toolActionRequests.id,
      approvalId: toolActionRequests.approvalId,
      approvalStatus: approvals.status,
    })
    .from(toolActionRequests)
    .leftJoin(
      approvals,
      and(
        eq(approvals.id, toolActionRequests.approvalId),
        eq(approvals.companyId, toolActionRequests.companyId),
      ),
    )
    .where(
      and(
        inArray(toolActionRequests.id, [...new Set(candidates.map((item) => item.payload.toolAction!.actionRequestId))]),
        inArray(toolActionRequests.companyId, [...new Set(candidates.map((item) => item.companyId))]),
        isNotNull(toolActionRequests.approvalId),
      ),
    );
  const byCompanyAndAction = new Map(
    rows.map((row) => [`${row.companyId}:${row.actionRequestId}`, row]),
  );

  return interactions.map((interaction) => {
    if (
      interaction.kind !== "request_confirmation"
      || interaction.status !== "pending"
      || !interaction.payload.toolAction
    ) {
      return interaction;
    }
    const row = byCompanyAndAction.get(
      `${interaction.companyId}:${interaction.payload.toolAction.actionRequestId}`,
    );
    if (!row?.approvalId) return interaction;
    return {
      ...interaction,
      payload: {
        ...interaction.payload,
        toolAction: {
          ...interaction.payload.toolAction,
          approvalId: row.approvalId,
          formalApprovalStatus: (row.approvalStatus as ApprovalStatus | null) ?? null,
        },
      },
    };
  });
}
