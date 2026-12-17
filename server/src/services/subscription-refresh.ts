import { and, eq, lt, or, isNull } from "drizzle-orm";
import { aiSubscriptions, aiSubscriptionConnections, type Db } from "@paperclipai/db";
import { aiConnectionService } from "./ai-connections.js";
import { subscriptionService, subscriptionSession, type SubscriptionConnection } from "./subscriptions.js";
import { probeSubscriptionIdentity } from "./subscription-identity.js";
import { logger } from "../middleware/logger.js";
import { tooManyRequests } from "../errors.js";
import { trackIdleWork } from "./task-admission.js";

const jobs = new WeakMap<Db, Map<string, Promise<void>>>();
const failedJobs = new WeakSet<Promise<void>>();
const discovery = new WeakMap<Db, Map<string, Promise<void>>>();
const discoveryCooldown = new WeakMap<Db, Map<string, number>>();
const REFRESH_MS = 6 * 60 * 60 * 1000;
export const SUBSCRIPTION_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_ENTRIES = 1000;

function getCooldownMap(db: Db): Map<string, number> {
  let map = discoveryCooldown.get(db);
  if (!map) discoveryCooldown.set(db, map = new Map());
  return map;
}

function recordCooldown(db: Db, key: string, completedAt = Date.now()): void {
  const map = getCooldownMap(db);
  if (map.has(key)) map.delete(key);
  map.set(key, completedAt);
  while (map.size > MAX_COOLDOWN_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function isCompanySubscriptionRefreshCoolingDown(
  db: Db,
  companyId: string,
  userId: string,
  now = Date.now(),
): boolean {
  const map = discoveryCooldown.get(db);
  if (!map) return false;
  const key = `${companyId}:${userId}`;
  const completedAt = map.get(key);
  if (completedAt === undefined) return false;
  if (now - completedAt >= SUBSCRIPTION_REFRESH_COOLDOWN_MS) {
    map.delete(key);
    return false;
  }
  return true;
}

export function clearSubscriptionRefreshCooldown(db: Db, companyId?: string): void {
  const map = discoveryCooldown.get(db);
  if (!map) return;
  if (!companyId) {
    map.clear();
    return;
  }
  const prefix = `${companyId}:`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

export function resetSubscriptionRefreshCooldownForTests(db: Db): void {
  clearSubscriptionRefreshCooldown(db);
}

/** Cached metadata refresh only. Never exchanges tokens or blocks a run/page on a provider. */
export function refreshSubscriptionConnection(db: Db, input: SubscriptionConnection, id: string, request: typeof fetch = fetch): Promise<void> {
  let active = jobs.get(db);
  if (!active) jobs.set(db, active = new Map());
  const existing = active.get(id);
  if (existing) return existing;
  // Bound provider concurrency across all companies on this instance. Dashboard
  // discovery waits below; opportunistic run observations remain due when busy.
  if (active.size >= 4) return Promise.resolve();
  let failed = false;
  const task = trackIdleWork((async () => {
    const [claimed] = await db.update(aiSubscriptions).set({ lastCheckedAt: new Date() }).where(and(
      eq(aiSubscriptions.companyId, input.companyId), eq(aiSubscriptions.id, id),
      or(isNull(aiSubscriptions.lastCheckedAt), lt(aiSubscriptions.lastCheckedAt, new Date(Date.now() - REFRESH_MS))),
    )).returning({ id: aiSubscriptions.id });
    if (!claimed) return;
    try {
      const observation = await probeSubscriptionIdentity(input.companyId, input.provider, input.credential, request);
      // A later execution/reconnect may now use another account. Never replace
      // that binding with a slow response for the previous credential.
      const [binding] = await db.select().from(aiSubscriptionConnections).where(and(eq(aiSubscriptionConnections.companyId, input.companyId), eq(aiSubscriptionConnections.grantId, input.grantId)));
      if (binding?.credentialKey !== observation.credentialKey) return;
      await subscriptionService(db).register(input, observation);
    } catch {
      failed = true;
      await db.update(aiSubscriptions).set({ refreshStatus: "unavailable" }).where(and(eq(aiSubscriptions.companyId, input.companyId), eq(aiSubscriptions.id, id)));
    }
  })().catch(() => {
    failed = true;
    // No raw provider/credential errors are logged or returned to a user.
    logger.warn({ companyId: input.companyId, subscriptionId: id }, "Subscription observation could not be saved");
  }).finally(() => {
    if (failed) failedJobs.add(task);
    active!.delete(id);
  }));
  active.set(id, task);
  return task;
}

export interface RefreshCompanySubscriptionsOptions {
  force?: boolean;
  manual?: boolean;
}

export function refreshCompanySubscriptions(
  db: Db,
  companyId: string,
  userId: string,
  options?: RefreshCompanySubscriptionsOptions,
): Promise<void> {
  let active = discovery.get(db);
  if (!active) discovery.set(db, active = new Map());
  const key = `${companyId}:${userId}`;
  const existing = active.get(key);
  if (existing) return existing;
  const force = Boolean(options?.force || options?.manual);
  if (!force && isCompanySubscriptionRefreshCoolingDown(db, companyId, userId)) {
    return Promise.resolve();
  }
  if (active.size >= 20) throw tooManyRequests("Subscription account checks are busy. Try again shortly.");
  let succeeded = true;
  const task = trackIdleWork((async () => {
    const service = aiConnectionService(db);
    // Uses the existing credential audience. Being a company admin does not
    // authorize probing another member's personal credentials.
    for (const row of await service.subscriptionAccounts(companyId, userId)) {
      if (row.summary.status !== "connected") continue;
      try {
        const session = await subscriptionSession(db, companyId, row.grant.credentialSecretRefs);
        const credential = await service.credential(row);
        const input: SubscriptionConnection = { companyId, connectionId: row.connection.id, grantId: row.grant.id,
          provider: row.summary.provider, name: row.connection.name, ownerUserId: row.grant.subjectUserId, credential, session };
        const id = await subscriptionService(db).register(input);
        // Accepted discovery must not silently skip an account. At most twenty
        // discovery tasks can wait here; never create an unbounded provider queue.
        // Recheck after each completion because another discovery may take a slot.
        let providers = jobs.get(db);
        while (providers && providers.size >= 4 && !providers.has(id)) {
          await Promise.race(providers.values());
          providers = jobs.get(db);
        }
        const connectionTask = refreshSubscriptionConnection(db, input, id);
        await connectionTask;
        if (failedJobs.has(connectionTask)) {
          succeeded = false;
        }
      } catch {
        succeeded = false;
        logger.warn({ companyId, connectionId: row.connection.id }, "Subscription discovery unavailable for a connection");
      }
    }
  })().catch(() => {
    succeeded = false;
    logger.warn({ companyId }, "Subscription discovery unavailable");
  }).finally(() => {
    active!.delete(key);
    if (succeeded) {
      recordCooldown(db, key);
    }
  }));
  active.set(key, task);
  return task;
}
