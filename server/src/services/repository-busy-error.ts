import { REPOSITORY_BUSY_CODE, REPOSITORY_NOT_WRITABLE_CODE, RepositoryBusyError, RepositoryNotWritableError } from "@paperclipai/adapter-utils/repository-lock";

const MAX_CAUSES = 8;

export function findTemporaryRepositoryError(error: unknown): RepositoryBusyError | RepositoryNotWritableError | null {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSES && current instanceof Error; depth += 1) {
    if (current instanceof RepositoryBusyError || current instanceof RepositoryNotWritableError) return current;
    current = current.cause;
  }
  return null;
}

export { REPOSITORY_BUSY_CODE, REPOSITORY_NOT_WRITABLE_CODE };
