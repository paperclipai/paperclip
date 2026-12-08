import { and, inArray, isNull } from "drizzle-orm";
import { executionWorkspaces } from "@2kfi/db";

export function taskWorkspaceSelectableCondition() {
  return and(
    inArray(executionWorkspaces.status, ["active", "idle"]),
    isNull(executionWorkspaces.closedAt),
  )!;
}
