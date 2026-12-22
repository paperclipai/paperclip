import type { Db } from "@paperclipai/db";
import type { BoardBootstrap } from "@paperclipai/shared";
import { boardAuthService } from "./board-auth.js";
import { companyService } from "./companies.js";
import { workspacePreferenceService } from "./workspace-preferences.js";

/** The actor has already authenticated and resolved current company authority. */
export async function loadBoardBootstrap(db: Db, principal: {
  userId: string;
  companyIds: readonly string[];
  isInstanceAdmin?: boolean;
}): Promise<BoardBootstrap> {
  const accessibleIds = [...new Set(principal.companyIds)];
  const [companies, access, workspacePreference] = await Promise.all([
    accessibleIds.length > 0 ? companyService(db).listByIds(accessibleIds) : Promise.resolve([]),
    typeof principal.isInstanceAdmin === "boolean"
      ? Promise.resolve({
          isInstanceAdmin: principal.isInstanceAdmin,
          companyIds: accessibleIds,
        })
      : boardAuthService(db).resolveBoardAccess(principal.userId),
    workspacePreferenceService(db).get(principal.userId),
  ]);
  const accessible = new Set(accessibleIds);
  return {
    userId: principal.userId,
    // Match /companies?scope=accessible: directory visibility through instance
    // admin alone does not grant entry to a company's inbox or tasks.
    companies: companies.filter((company) => accessible.has(company.id)),
    boardAccess: {
      userId: principal.userId,
      isInstanceAdmin: access.isInstanceAdmin,
      companyIds: access.companyIds,
    },
    workspacePreference,
  };
}
