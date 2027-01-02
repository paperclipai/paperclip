import type { NativeConnectorYieldOverride, ServerInfoSnapshot } from "@paperclipai/shared";
import { consumeEarlyHealthBootstrap } from "@/lib/early-shell-bootstrap";
import { tenantSessionRecovery } from "@/lib/tenant-session-recovery";
import { apiErrorFromResponse, apiFetch } from "./client";
import { ApiUnavailableError, readApiJson } from "./response";

export type DevServerHealthStatus = {
  enabled: true;
  restartRequired: boolean;
  reason: "backend_changes" | "pending_migrations" | "backend_changes_and_pending_migrations" | null;
  lastChangedAt: string | null;
  changedPathCount: number;
  changedPathsSample: string[];
  pendingMigrations: string[];
  autoRestartEnabled: boolean;
  activeRunCount: number;
  waitingForIdle: boolean;
  lastRestartAt: string | null;
};

export type HealthRuntimeIdentity = {
  canonicalOrigin: string;
  stackSlug: string;
};

export type HealthAuthStatus = {
  /**
   * External sign-in entry URL when an external host owns authentication.
   * `null` indicates external auth is required by the host, but its entry URL
   * is currently unavailable (fail closed — never fall back to local sign-in).
   */
  externalSignInUrl?: string | null;
  /** Top-level sign-out path or URL owned by the hosting deployment. */
  externalSignOutUrl?: string | null;
  /** Display label for the external auth host (e.g. "Paperclip Cloud"). */
  providerLabel?: string | null;
};

export type HealthCompanyCreationFeature = {
  mode: "local" | "external" | "unavailable";
  externalUrl?: string | null;
  unavailableMessage?: string | null;
};

export type HealthFeaturesStatus = {
  authDisableSignUp?: boolean;
  companyDeletionEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  /** Controls whether organizations are created locally or delegated to an external host. */
  companyCreation?: HealthCompanyCreationFeature;
  /** External organization portfolio management URL (e.g. after archiving the last organization). */
  organizationPortfolioUrl?: string | null;
  /** True when renaming an organization renumbers existing task ID prefixes on this host. */
  companyRenameRenumbersPrefix?: boolean;
  /** Operator display name for locked/managed settings badges (defaults to "deployment" when omitted). */
  managedByLabel?: string | null;
  /** True when agents run in a hosted/managed runtime rather than on the user's local machine. */
  managedRuntime?: boolean;
  /** True when a deployment-managed OAuth broker is expected for hosted connector flows. */
  managedOAuthBroker?: boolean;
  /** True when deployment-managed starter/trial inference status may be queried. */
  trialInferenceAvailable?: boolean;
};

export type HealthConnectorPolicy = {
  /** Whether customer-OAuth native connectors yield setup to MCP aggregators by default. */
  yieldCustomerOAuthToAggregators?: boolean;
  /** Operator-supplied per-connector overrides for aggregator yielding. */
  yieldOverrides?: Record<string, NativeConnectorYieldOverride>;
};

/**
 * @deprecated Read top-level host-neutral fields (`availableHarnesses`, `runtimeIdentity`,
 * `auth`, `features`, `connectorPolicy`) instead. Retained for control-plane bootstrap compatibility.
 */
export type CloudInstanceHealthStatus = {
  /** Operator-supplied harness IDs. Absent means unrestricted; [] allows none. */
  availableHarnesses?: string[];
  /** Operator-supplied per-connector overrides for Cloud aggregator yielding. */
  nativeConnectorYieldOverrides?: Record<string, NativeConnectorYieldOverride>;
  managed: true;
  managedBy: "paperclip-cloud";
  stackSlug: string | null;
  stackDisplayName?: string;
  cloudBaseUrl: string | null;
  runtimeIdentity?: HealthRuntimeIdentity;
};

export type HealthStatus = {
  status: "ok" | "starting";
  onboardingModels?: Record<string, string[]>;
  version?: string;
  /** Commit of the running server; null when build metadata is unavailable. */
  commit?: string | null;
  deploymentMode?: "local_trusted" | "authenticated";
  deploymentExposure?: "private" | "public";
  localAiLoginSupported?: boolean;
  /** This local board opens only through a sign-in link from `paperclipai open`. */
  localOperatorSignInRequired?: boolean;
  hostedGoogleAiLoginSupported?: boolean;
  authReady?: boolean;
  bootstrapStatus?: "ready" | "bootstrap_pending";
  bootstrapInviteActive?: boolean;
  /** The unclaimed Cloud app is ready; this response did not probe SQL. */
  warmStandby?: boolean;
  /** Operator-supplied harness IDs. Absent means unrestricted; [] allows none. */
  availableHarnesses?: string[];
  /** Verified runtime identity when bound by a hosting control plane. */
  runtimeIdentity?: HealthRuntimeIdentity;
  /** External auth contract when authentication is delegated to a hosting control plane. */
  auth?: HealthAuthStatus;
  features?: HealthFeaturesStatus;
  /** Connector discovery / aggregator yield policy supplied by the hosting deployment. */
  connectorPolicy?: HealthConnectorPolicy;
  serverInfo?: ServerInfoSnapshot;
  devServer?: DevServerHealthStatus;
  /**
   * @deprecated Read top-level host-neutral fields (`availableHarnesses`, `runtimeIdentity`,
   * `auth`, `features`, `connectorPolicy`) instead. Retained for control-plane bootstrap compatibility.
   */
  cloud?: CloudInstanceHealthStatus;
  /**
   * Settings surfaces hidden by the hosting operator (keys from the shared
   * settings-visibility registry). Absent when nothing is hidden.
   */
  hiddenSettings?: string[];
};

export const healthApi = {
  get: async (): Promise<HealthStatus> => {
    const earlyHealth = consumeEarlyHealthBootstrap();
    if (earlyHealth) {
      const earlyPayload = (await earlyHealth) as (HealthStatus & { error?: string }) | null;
      if (
        earlyPayload &&
        (earlyPayload.status === "ok" || earlyPayload.status === "starting") &&
        !earlyPayload.localOperatorSignInRequired
      ) {
        return earlyPayload;
      }
    }
    const res = await apiFetch("/api/health", {
      credentials: "include",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const payload = await readApiJson<HealthStatus & { error?: string } | null>(res);
    if (!res.ok) {
      const recovery = tenantSessionRecovery.recoverIfNeeded(res.status, payload);
      if (recovery) return recovery;
      throw apiErrorFromResponse(res, payload);
    }
    // Startup recovery can still serve sign-in and deployment metadata.
    if (payload?.status !== "ok" && payload?.status !== "starting") throw new ApiUnavailableError(res.status);
    return payload;
  },
  requestDevServerRestart: async (): Promise<void> => {
    const res = await fetch("/api/health/dev-server/restart", {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => null) as { error?: string } | null;
      const recovery = tenantSessionRecovery.recoverIfNeeded(res.status, payload);
      if (recovery) return recovery;
      throw new Error(payload?.error ?? `Failed to request restart (${res.status})`);
    }
  },
};
