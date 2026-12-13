import { sql } from "drizzle-orm";
import { environmentLeases } from "@paperclipai/db";

/**
 * An SSH lease parked only to keep an abandoned epoch's files. Releasing an
 * SSH lease never deletes remote files (its provider lease id names the shared
 * remote workspace path, not a sandbox), so the park is a storage hold with no
 * cleanup left to wait for: the run is terminal and its task continues in a
 * new epoch. The key is ABANDONED_WORKSPACE_FILES_PARKED_KEY.
 */
export function sshLeaseParkedForAbandonedFilesSql() {
  return sql`(${environmentLeases.status} = 'retained'
    AND (${environmentLeases.provider} = 'ssh' OR ${environmentLeases.metadata}->>'driver' = 'ssh')
    AND COALESCE(${environmentLeases.metadata}, '{}'::jsonb) ? 'abandonedWorkspaceFilesParked')`;
}
