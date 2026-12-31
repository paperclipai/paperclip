import type { Db } from "@paperclipai/db";
import { isCloudManagedInstance } from "./cloud-instance.js";
import {
  cloudStandbyCompanySeed,
  hasOnlyCloudStandbyCompany,
  noteCloudStandbyCompanyMayBeUnclaimed,
  seedCloudStandbyCompany,
} from "./cloud-standby-company.js";
import { getCloudRuntimeIdentity } from "./cloud-runtime-identity.js";

/** In-memory predicate. Calling it never opens a database connection. */
export type CloudWarmStandby = () => boolean;

const DEFAULT_BOOTSTRAP_BACKGROUND_HOLD_MAX_MS = 30_000;
let activeBootstrapBackgroundHolds = 0;

/**
 * Holds background workers while a signed Cloud claim bootstrap request is
 * still completing its auth and `/api/health` response. Without this hold,
 * committing the runtime identity flips `isWarmStandby()` to false mid-request
 * and releases dozens of background workers onto the shared database pool and
 * event loop before the claim response can finish.
 */
export function beginCloudBootstrapBackgroundHold(
  maxHoldMs: number = DEFAULT_BOOTSTRAP_BACKGROUND_HOLD_MAX_MS,
): () => void {
  activeBootstrapBackgroundHolds += 1;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const release = () => {
    if (released) return;
    released = true;
    activeBootstrapBackgroundHolds = Math.max(0, activeBootstrapBackgroundHolds - 1);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  if (Number.isFinite(maxHoldMs) && maxHoldMs > 0) {
    timer = setTimeout(release, maxHoldMs);
    timer.unref?.();
  }
  return release;
}

/** True while a signed Cloud claim bootstrap request is still completing. */
export function isCloudBootstrapBackgroundHeld(): boolean {
  return activeBootstrapBackgroundHolds > 0;
}

/**
 * Call after initializeCloudRuntimeIdentity and before starting any pollers.
 * Only explicitly marked, empty, unclaimed Cloud instances may stand by. The
 * standby's own untouched company (see cloud-standby-company.ts) still counts
 * as empty.
 * A signed claim is committed before the identity getter changes, and restores
 * on boot even if the provider still carries the old warm-pool environment.
 */
export async function createCloudWarmStandby(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CloudWarmStandby> {
  const stackId = env.PAPERCLIP_CLOUD_STACK_ID?.trim();
  if (
    env.PAPERCLIP_CLOUD_WARM_STANDBY !== "1"
    || !isCloudManagedInstance(env)
    || !stackId
    || !env.PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS?.trim()
    || getCloudRuntimeIdentity()
  ) return () => false;

  // Protect existing tenants if an operator accidentally sets the marker.
  // Fail startup on a read error; never infer emptiness from an unavailable DB.
  if (!await hasOnlyCloudStandbyCompany(db, stackId)) return () => false;
  noteCloudStandbyCompanyMayBeUnclaimed();

  let standby = true;
  return () => {
    if (standby && getCloudRuntimeIdentity()?.stackId === stackId) standby = false;
    return standby;
  };
}

/**
 * Creates a warm standby's tenant company with its skills before the claim.
 * The claim request, which a waiting signup times, then only names it.
 * Ordinary instances are untouched. Never throws; a failed seed leaves the
 * claim to create the company itself, as before.
 */
export function seedCloudStandbyCompanyInBackground(
  db: Db,
  isWarmStandby: CloudWarmStandby,
  onError: (error: unknown) => void,
  env: NodeJS.ProcessEnv = process.env,
  seed: (db: Db, stackId: string) => Promise<unknown> = seedCloudStandbyCompany,
): Promise<void> {
  const stackId = env.PAPERCLIP_CLOUD_STACK_ID?.trim();
  if (!stackId || !isWarmStandby()) return Promise.resolve();
  return seed(db, stackId).then(() => undefined, onError);
}

/**
 * True for this stack's own company while the instance still stands by.
 * Startup reconciliation skips it: an unclaimed standby must not reach
 * storage, and its standby seed already refreshes its bundled skills.
 */
export function isHeldCloudStandbyCompany(
  isWarmStandby: CloudWarmStandby,
  env: NodeJS.ProcessEnv = process.env,
): (companyId: string) => boolean {
  const stackId = env.PAPERCLIP_CLOUD_STACK_ID?.trim();
  const standbyCompanyId = stackId ? cloudStandbyCompanySeed(stackId).id : null;
  return (companyId) => standbyCompanyId !== null && companyId === standbyCompanyId && isWarmStandby();
}
