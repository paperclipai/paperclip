/**
 * Generic managed starter-trial inference RPC contracts for operator-trusted
 * plugins declaring the `"ai.trial.provide"` capability.
 *
 * Security & redaction:
 * - Selection is strictly restricted by the host to operator-managed
 *   auto-installed plugins (`PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`)
 *   whose per-company setting `pluginCompanySettings.enabled !== false`.
 * - Responses from `resolveTrialInferenceCredentials` carry a live `apiKey`
 *   that MUST NEVER be logged, persisted, or exposed to sandboxes.
 * - Core validates `baseUrl` is HTTPS (or loopback HTTP in tests/local dev)
 *   before forwarding requests through Core's ephemeral per-run bearer proxy.
 */

import type { TrialMigrationModelOption } from "@paperclipai/shared";

export type { TrialMigrationModelOption };

/**
 * Input for the `getTrialInferenceStatus` host→worker RPC method.
 */
export interface TrialInferenceGetStatusParams {
  companyId: string;
  refreshUsage?: boolean;
}

/**
 * Result returned by the `getTrialInferenceStatus` host→worker RPC method.
 */
export interface TrialInferenceStatusResult {
  enabled: boolean;
  exhausted: boolean;
  exhaustReason?: string | null;
  model?: string | null;
  /** Optional plugin-owned default starter-trial model (overrides `model` when supplied). */
  defaultModel?: string | null;
  fastResponseModel?: string | null;
  /** Optional plugin-owned upstream proxy base URL (strictly validated HTTPS origin/path). */
  upstreamBaseUrl?: string | null;
  /** Optional plugin-owned migration target model options per AI provider. */
  migrationTargetModels?: readonly TrialMigrationModelOption[] | null;
  remainingBudgetUsd?: number | null;
  limitUsd?: number | null;
  usageUsd?: number | null;
  resetAt?: string | null;
  requiresModelForWork?: boolean;
  providerLabel?: string | null;
}

/**
 * Input for the `resolveTrialInferenceCredentials` host→worker RPC method.
 */
export interface TrialInferenceResolveCredentialsParams {
  companyId: string;
  agentId?: string | null;
  runId?: string | null;
  purpose: "runtime" | "fast_response";
}

/**
 * Result returned by the `resolveTrialInferenceCredentials` host→worker RPC
 * method. Security: `apiKey` must never be logged or persisted.
 */
export interface TrialInferenceCredentialsResult {
  /** Legacy/default upstream base URL; optional when `upstreamBaseUrl` is supplied. */
  baseUrl?: string;
  /** Optional plugin-owned upstream proxy base URL (takes precedence over `baseUrl` when supplied). */
  upstreamBaseUrl?: string | null;
  apiKey: string;
  model: string;
  /** Optional plugin-owned default starter-trial model. */
  defaultModel?: string | null;
  expiresAt?: string | null;
  headers?: Record<string, string>;
}

/**
 * Input for the `markTrialInferenceExhausted` host→worker RPC method.
 */
export interface TrialInferenceMarkExhaustedParams {
  companyId: string;
  reason: string;
  statusCode?: number;
}

/**
 * Input for the `notifyTrialAgentsMigrated` host→worker RPC method.
 */
export interface TrialInferenceOnAgentsMigratedParams {
  companyId: string;
  agentIds: string[];
}

/**
 * Acknowledgement returned by `markTrialInferenceExhausted` and
 * `notifyTrialAgentsMigrated`.
 */
export interface TrialInferenceAckResult {
  acknowledged: boolean;
}
