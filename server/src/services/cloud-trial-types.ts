import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
  FAST_RESPONSE_DEFAULT_MODEL,
  parseCloudTrialMigrationTargetsEnv,
  resolveCloudTrialModel,
  type CloudTrialHeldIssueSummary,
  type CloudTrialMigrationTargetOverrides,
} from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import type { CloudInstanceEnv } from "./cloud-instance.js";
import type { RemoteHttpEndpointLookup } from "./remote-http-endpoint-guard.js";

export function readJsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stripOpenRouterPrefix(model: string): string {
  const trimmed = model.trim();
  return trimmed.startsWith("openrouter/")
    ? trimmed.slice("openrouter/".length).trim()
    : trimmed;
}

export class CloudTrialExhaustedError extends HttpError {
  constructor(
    message = "You need to connect a model provider to continue.",
    details: Record<string, unknown> = {},
  ) {
    super(402, message, {
      code: CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
      gateReason: "exhausted",
      ...details,
    });
    this.name = "CloudTrialExhaustedError";
  }
}

export class CloudTrialWorkRequiresModelError extends HttpError {
  constructor(
    message = "Connect a model provider to run tasks and continue chatting.",
    details: Record<string, unknown> = {},
  ) {
    super(402, message, {
      code: CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
      gateReason: "work_requires_model",
      ...details,
    });
    this.name = "CloudTrialWorkRequiresModelError";
  }
}

export function isCloudTrialExhaustedError(error: unknown): error is CloudTrialExhaustedError {
  if (error instanceof CloudTrialExhaustedError) return true;
  if (error instanceof HttpError) {
    const details = error.details as { code?: unknown } | undefined;
    return details?.code === CLOUD_TRIAL_EXHAUSTED_ERROR_CODE;
  }
  return false;
}

export function isCloudTrialWorkRequiresModelError(
  error: unknown,
): error is CloudTrialWorkRequiresModelError {
  if (error instanceof CloudTrialWorkRequiresModelError) return true;
  if (error instanceof HttpError) {
    const details = error.details as { code?: unknown } | undefined;
    return details?.code === CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE;
  }
  return false;
}

export function isCloudTrialGateError(
  error: unknown,
): error is CloudTrialExhaustedError | CloudTrialWorkRequiresModelError {
  return isCloudTrialExhaustedError(error) || isCloudTrialWorkRequiresModelError(error);
}

export interface CloudTrialStateOptions {
  env?: CloudInstanceEnv;
  fetchImpl?: typeof fetch;
  lookup?: RemoteHttpEndpointLookup;
  allowLoopback?: boolean;
  now?: () => number;
}

/**
 * Pure in-process state for trial-inference work holds, exhaustion timestamps,
 * and local model/migration configuration.
 *
 * Performs zero outbound HTTP requests: all hosted trial status, credential
 * issuance, and exhaustion reporting are delegated exclusively to authorized
 * `ai.trial.provide` plugins.
 */
export function createCloudTrialState(opts: CloudTrialStateOptions = {}) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const customFetchImpl = opts.fetchImpl && opts.fetchImpl !== fetch ? opts.fetchImpl : undefined;
  const lookup = opts.lookup;
  const allowLoopback = opts.allowLoopback;
  const now = opts.now ?? Date.now;

  const heldIssuesByCompany = new Map<string, Map<string, CloudTrialHeldIssueSummary>>();
  const exhaustedAtMsByCompany = new Map<string, number>();

  function getHeldIssues(companyId: string): CloudTrialHeldIssueSummary[] {
    const map = heldIssuesByCompany.get(companyId);
    return map ? Array.from(map.values()) : [];
  }

  function holdIssue(
    companyId: string,
    issue: {
      id: string;
      identifier: string | null;
      title: string;
      assigneeAgentId: string | null;
    },
  ): { heldIssues: CloudTrialHeldIssueSummary[]; newlyHeld: boolean } {
    let map = heldIssuesByCompany.get(companyId);
    if (!map) {
      map = new Map();
      heldIssuesByCompany.set(companyId, map);
    }
    const newlyHeld = !map.has(issue.id);
    if (newlyHeld) {
      map.set(issue.id, {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        assigneeAgentId: issue.assigneeAgentId,
        heldAt: new Date(now()).toISOString(),
      });
    }
    return { heldIssues: Array.from(map.values()), newlyHeld };
  }

  function clearHeldIssues(companyId: string): CloudTrialHeldIssueSummary[] {
    const existing = getHeldIssues(companyId);
    heldIssuesByCompany.delete(companyId);
    return existing;
  }

  function removeHeldIssue(companyId: string, issueId: string): void {
    const map = heldIssuesByCompany.get(companyId);
    if (!map) return;
    map.delete(issueId);
    if (map.size === 0) {
      heldIssuesByCompany.delete(companyId);
    }
  }

  function configuredDefaultModel(): string | null {
    return resolveCloudTrialModel(env.PAPERCLIP_CLOUD_TRIAL_MODEL);
  }

  function configuredFastResponseModel(): string {
    const raw = env.PAPERCLIP_CLOUD_TRIAL_FAST_RESPONSE_MODEL?.trim();
    return raw ? stripOpenRouterPrefix(raw) : FAST_RESPONSE_DEFAULT_MODEL;
  }

  function configuredMigrationTargets(): CloudTrialMigrationTargetOverrides {
    return parseCloudTrialMigrationTargetsEnv(env.PAPERCLIP_CLOUD_TRIAL_MIGRATION_TARGETS);
  }

  return {
    env,
    fetchImpl,
    customFetchImpl,
    lookup,
    allowLoopback,
    now,
    configuredDefaultModel,
    configuredFastResponseModel,
    configuredMigrationTargets,
    getHeldIssues,
    holdIssue,
    clearHeldIssues,
    removeHeldIssue,
    recordExhaustedAt: (companyId: string) => {
      if (!exhaustedAtMsByCompany.has(companyId)) {
        exhaustedAtMsByCompany.set(companyId, now());
      }
    },
    clearExhaustedAt: (companyId: string) => {
      exhaustedAtMsByCompany.delete(companyId);
    },
    getExhaustedAtMs: (companyId: string): number | null =>
      exhaustedAtMsByCompany.get(companyId) ?? null,
    _resetForTests: () => {
      heldIssuesByCompany.clear();
      exhaustedAtMsByCompany.clear();
    },
  };
}

export type CloudTrialState = ReturnType<typeof createCloudTrialState>;
