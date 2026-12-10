import { useQuery } from "@tanstack/react-query";
import type { AgentGroupConnection, ToolConnection } from "@paperclipai/shared";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import { queryKeys } from "@/lib/queryKeys";

type IdentitySource = Pick<ToolConnection, "credentialPolicy" | "config">;

function isGitHubConnection(connection: IdentitySource): boolean {
  return connection.config?.sourceTemplateKey === "github";
}

export function groupAssignmentOutcome(connection: IdentitySource): string {
  const isGitHub = isGitHubConnection(connection);
  if (connection.credentialPolicy === "per_agent") {
    return isGitHub
      ? "Agents in this group use the dedicated GitHub account for all their work, including routines. Pull requests open in that account's name."
      : "Agents in this group use this connection's dedicated account for all their work, including routines.";
  }
  if (connection.credentialPolicy === "shared") {
    return "Agents in this group use this connection's shared account.";
  }
  return isGitHub
    ? "Agents in this group use the GitHub account of the person who gives the instructions. Pull requests open in that person's name."
    : "Agents in this group use the account of the person who gives the instructions.";
}

export function assignedConnectionIdentity(connection: AgentGroupConnection): string {
  if (connection.identity === "dedicated") {
    return connection.accountLogin ? `Uses @${connection.accountLogin}` : "Uses the dedicated account";
  }
  if (connection.identity === "shared") return "Uses the shared account";
  return "Uses the account of the person who gives instructions";
}

export function canManageAgentGroups(companyId: string | null | undefined, boardAccess: CurrentBoardAccess | undefined): boolean {
  if (!boardAccess || !companyId) return false;
  if (boardAccess.source === "local_implicit" || boardAccess.isInstanceAdmin) return true;
  const membership = boardAccess.memberships?.find(
    (item) => item.companyId === companyId && item.status === "active",
  );
  return membership?.membershipRole === "owner" || membership?.membershipRole === "admin";
}

export function useCompanyAdminAccess(companyId: string | null | undefined): { isAdmin: boolean; loaded: boolean } {
  const boardAccess = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    staleTime: 30_000,
  });
  return { isAdmin: canManageAgentGroups(companyId, boardAccess.data), loaded: boardAccess.isSuccess };
}

export function useCanManageAgentGroups(companyId: string | null | undefined): boolean {
  return useCompanyAdminAccess(companyId).isAdmin;
}

export function agentCountLabel(count: number): string {
  return `${count} ${count === 1 ? "agent" : "agents"}`;
}
