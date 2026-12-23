import { companies, type Db } from "@paperclipai/db";
import { isCloudManagedInstance } from "./cloud-instance.js";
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
 * Only explicitly marked, empty, unclaimed Cloud instances may stand by.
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
  const existing = await db.select({ id: companies.id }).from(companies).limit(1);
  if (existing.length > 0) return () => false;

  let standby = true;
  return () => {
    if (standby && getCloudRuntimeIdentity()?.stackId === stackId) standby = false;
    return standby;
  };
}

/**
 * Starts loading what an empty instance's first company creation reads cold.
 * A warm standby's first company is created by the signed claim request,
 * which a waiting signup is timing; the bundled skill distribution it reads
 * is immutable for the process lifetime, so loading it now, while the instance
 * idles, keeps that file scanning and hashing out of the claim. Ordinary
 * instances are untouched. Never throws, and nothing waits on it.
 */
export function prewarmCloudClaimWork(
  isWarmStandby: CloudWarmStandby,
  onError: (error: unknown) => void,
  load: () => Promise<void> = async () => (await import("./company-skills.js")).prewarmBundledSkills(),
): Promise<void> | undefined {
  if (!isWarmStandby()) return undefined;
  return load().catch(onError);
}
