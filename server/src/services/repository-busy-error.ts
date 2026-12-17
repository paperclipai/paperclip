import { REPOSITORY_BUSY_CODE, RepositoryBusyError } from "@paperclipai/adapter-utils/repository-lock";

const MAX_CAUSES = 8;

export function findRepositoryBusyError(error: unknown): RepositoryBusyError | null {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSES && current instanceof Error; depth += 1) {
    if (current instanceof RepositoryBusyError) return current;
    current = current.cause;
  }
  return null;
}

export { REPOSITORY_BUSY_CODE };
