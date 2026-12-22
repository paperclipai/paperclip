import type { LogActivityInput } from "./activity-log.js";
import { resolveResponsibleUserIdForActivity } from "./activity-log.js";
import type { seedToolAccessDecisionCache } from "./tool-access-policy.js";

/** How long one gateway operation may reuse what its authentication read. */
export const GATEWAY_SESSION_ATTRIBUTION_TTL_MS = 10_000;

export type VerifiedGatewaySessionRows = Parameters<typeof seedToolAccessDecisionCache>[1];

type ActivityAttribution = Omit<LogActivityInput, "details">;

/**
 * Owns what one authenticated gateway session already read and verified: the
 * context rows its listing may seed into a decision cache, and the
 * responsible person its activity rows are attributed to. Every
 * authentication creates a new session object; entries also expire after
 * {@link GATEWAY_SESSION_ATTRIBUTION_TTL_MS} for a caller that keeps one
 * session object across operations.
 */
export function createGatewaySessionAttribution<Session extends object>(
  db: Parameters<typeof resolveResponsibleUserIdForActivity>[0],
  now: () => number = Date.now,
) {
  const authenticated = new WeakMap<Session, {
    readAt: number;
    rows: VerifiedGatewaySessionRows;
    run?: { id: string; responsibleUserId: string };
  }>();
  const responsibleUsers = new WeakMap<Session, Map<string, { at: number; value: Promise<string | null> }>>();
  const fresh = (at: number) => now() - at < GATEWAY_SESSION_ATTRIBUTION_TTL_MS;

  return {
    /** Records rows the session's authentication verified for one run. */
    recordAuthentication(session: Session, rows: VerifiedGatewaySessionRows, runResponsibleUserId: string | null) {
      const responsibleUserId = runResponsibleUserId?.trim();
      authenticated.set(session, {
        readAt: now(),
        rows,
        ...(rows.run && responsibleUserId ? { run: { id: rows.run.id, responsibleUserId } } : {}),
      });
    },

    verifiedRows(session: Session): VerifiedGatewaySessionRows | undefined {
      const entry = authenticated.get(session);
      return entry && fresh(entry.readAt) ? entry.rows : undefined;
    },

    /**
     * The responsible person for one activity row, resolved once per session
     * and activity attribution. The run row authentication read answers the
     * resolver's first lookup while it is fresh.
     */
    responsibleUserId(session: Session, activity: ActivityAttribution): Promise<string | null> {
      // Every attribution field the resolver may read is part of the key;
      // only the action name, which it never reads, is left out.
      const { action: _action, ...attribution } = activity;
      const key = JSON.stringify(Object.entries(attribution).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      let resolved = responsibleUsers.get(session);
      if (!resolved) {
        resolved = new Map();
        responsibleUsers.set(session, resolved);
      }
      const cached = resolved.get(key);
      if (cached && fresh(cached.at)) return cached.value;
      const auth = authenticated.get(session);
      const verifiedRun = auth?.run && fresh(auth.readAt) ? auth.run : undefined;
      const entry = {
        at: now(),
        value: activity.actorType !== "user" && activity.responsibleUserIdOverride === undefined
          && verifiedRun && activity.runId === verifiedRun.id
          ? Promise.resolve(verifiedRun.responsibleUserId)
          : resolveResponsibleUserIdForActivity(db, activity),
      };
      const entries = resolved;
      entries.set(key, entry);
      entry.value.catch(() => { if (entries.get(key) === entry) entries.delete(key); });
      return entry.value;
    },
  };
}
