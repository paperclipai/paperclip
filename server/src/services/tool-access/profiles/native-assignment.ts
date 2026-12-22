import { sql } from "drizzle-orm";
import { toolProfiles } from "@paperclipai/db";

/**
 * Paperclip Runner stores each agent's assigned tool set as an immutable
 * profile keyed by agent and assignment digest, with one entry per assigned
 * tool. Either marker identifies one, including legacy rows whose gateway
 * metadata was cleared. These snapshots are runtime state rather than
 * company-managed profiles, and they accumulate with every assignment change.
 * The predicate is never NULL, so it can also be negated safely.
 */
export const isNativeRuntimeAssignmentProfile = sql`(${toolProfiles.profileKey} like 'native:%'
  or coalesce(${toolProfiles.metadata}->>'source', '') = 'paperclip_runner')`;

export const isCompanyManagedProfile = sql`not ${isNativeRuntimeAssignmentProfile}`;
