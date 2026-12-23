import type { BoardBootstrap } from "@paperclipai/shared";
import { accessApi, type CurrentBoardAccess } from "./access";
import { ApiError, detachInflightGet } from "./client";
import { queryKeys } from "../lib/queryKeys";

export type BoardAccessCacheValue = BoardBootstrap["boardAccess"] &
  Partial<Pick<CurrentBoardAccess, "source" | "memberships">>;

export function hasBoardAccessPermissions(
  value: BoardAccessCacheValue | undefined,
): boolean {
  return Boolean(
    value &&
      (value.isInstanceAdmin ||
        value.source === "local_implicit" ||
        Array.isArray(value.memberships)),
  );
}

export function currentBoardAccessQueryOptions() {
  return {
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    staleTime: 30_000,
  };
}

export function boardAccessQueryOptions(
  userId: string | null,
  bootstrap: BoardBootstrap | undefined,
  updatedAt: number,
  onAccountChanged: () => void,
) {
  const initialData: BoardAccessCacheValue | undefined =
    userId && bootstrap?.userId === userId && bootstrap.boardAccess.userId === userId
      ? bootstrap.boardAccess
      : undefined;
  return {
    queryKey: [...queryKeys.access.currentBoardAccess, userId] as const,
    initialData,
    initialDataUpdatedAt: initialData ? updatedAt : undefined,
    queryFn: async (): Promise<BoardAccessCacheValue> => {
      // Path-only request coalescing must not join reads from two accounts.
      detachInflightGet("/cli-auth/me");
      const access = await accessApi.getCurrentBoardAccess();
      if (access.userId !== userId) {
        onAccountChanged();
        throw new ApiError("The signed-in account changed. Checking your session again.", 401, { code: "session_changed" });
      }
      return {
        userId: access.userId,
        isInstanceAdmin: access.isInstanceAdmin,
        companyIds: access.companyIds,
        ...(typeof access.source === "string" ? { source: access.source } : {}),
        ...(access.memberships !== undefined ? { memberships: access.memberships } : {}),
      };
    },
  };
}
