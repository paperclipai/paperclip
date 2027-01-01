import { and, eq, sql } from "drizzle-orm";
import { environmentLeases, type Db } from "@paperclipai/db";
import { ENVIRONMENT_TASK_AUTH_FILE_PROVIDERS, z, type PluginEnvironmentTaskAuthFileProvider, type PluginEnvironmentTaskCredential } from "@paperclipai/plugin-sdk";
import { isDeepStrictEqual } from "node:util";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { HttpError } from "../errors.js";
import { managedAiCredentialWritebackBindingSchema, syncManagedAiCredentials, syncManagedAntigravityCredential, type ManagedAiCredentialWritebackBinding } from "./managed-ai-credential-writeback.js";

const handoffSchema = z.object({
  accountIdentity: z.string().min(1),
  provider: z.enum(ENVIRONMENT_TASK_AUTH_FILE_PROVIDERS).optional(),
  binding: managedAiCredentialWritebackBindingSchema,
  state: z.enum(["pending", "complete"]),
  outcome: z.enum(["rotated", "unchanged", "binding_changed", "not_dispatched", "no_credentials", "account_refused"]).optional(),
}).strict();
const key = "runnerTaskCredentialHandoff";
type Scope = { companyId: string; leaseId: string; expectedTaskId?: string };

export const PLUGIN_TASK_CREDENTIAL_HANDOFF_FAILURE_REASONS = [
  "credential_export_failed",
  "credential_provider_mismatch",
  "credential_snapshot_invalid",
  "credential_authority_unavailable",
  "credential_authority_changed",
  "credential_handoff_changed",
  "credential_termination_unconfirmed",
  "credential_writeback_failed",
] as const;

export type PluginTaskCredentialHandoffFailureReason =
  (typeof PLUGIN_TASK_CREDENTIAL_HANDOFF_FAILURE_REASONS)[number];

const PLUGIN_TASK_CREDENTIAL_HANDOFF_FAILURE_REASON_SET: ReadonlySet<string> = new Set(
  PLUGIN_TASK_CREDENTIAL_HANDOFF_FAILURE_REASONS,
);

export const PLUGIN_TASK_CREDENTIAL_WRITEBACK_STAGES = [
  "retained_cleanup",
  "mutation_lock",
  "account_read",
  "credential_export",
  "credential_rotate",
  "handoff_advance",
  "activity_log",
  "handoff_settle",
] as const;

export type PluginTaskCredentialWritebackStage =
  (typeof PLUGIN_TASK_CREDENTIAL_WRITEBACK_STAGES)[number];

const PLUGIN_TASK_CREDENTIAL_WRITEBACK_STAGE_SET: ReadonlySet<string> = new Set(
  PLUGIN_TASK_CREDENTIAL_WRITEBACK_STAGES,
);

export const PLUGIN_TASK_CREDENTIAL_WRITEBACK_ERROR_KINDS = [
  "retained_cleanup_pending",
  "lock_timeout",
  "pg_deadlock",
  "pg_lock_timeout",
  "pg_serialization_failure",
  "pg_query_canceled",
  "pg_connection_error",
  "pg_error",
  "http_error",
  "sqlite_error",
  "fs_error",
  "unknown",
] as const;

export type PluginTaskCredentialWritebackErrorKind =
  (typeof PLUGIN_TASK_CREDENTIAL_WRITEBACK_ERROR_KINDS)[number];

const PLUGIN_TASK_CREDENTIAL_WRITEBACK_ERROR_KIND_SET: ReadonlySet<string> = new Set(
  PLUGIN_TASK_CREDENTIAL_WRITEBACK_ERROR_KINDS,
);

const SAFE_HTTP_ERROR_CODES: ReadonlySet<string> = new Set([
  "ai_credential_cleanup_pending",
  "ai_connection_busy",
  "ai_connection_credential_missing",
  "incompatible_connection",
  "secret_inactive",
  "secret_deleted",
  "binding_missing",
  "binding_not_allowed",
  "version_missing",
  "version_inactive",
  "secret_system_only",
  "secret_scope_invalid",
  "secret_connection_oauth",
]);

const SAFE_FS_ERRNOS: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EEXIST",
  "ENOSPC",
  "EROFS",
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ENOTDIR",
  "EISDIR",
  "ELOOP",
]);

const PG_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

export interface PluginTaskCredentialWritebackDiagnostic {
  stage?: PluginTaskCredentialWritebackStage;
  errorKind: PluginTaskCredentialWritebackErrorKind;
  sqlState?: string;
  httpStatus?: number;
  httpErrorCode?: string;
  fsErrno?: string;
  sqliteErrcode?: number;
}

/** Classifies an arbitrary writeback error into closed-enum, secret-free metadata only. */
export function classifyPluginTaskCredentialWritebackError(
  error: unknown,
): PluginTaskCredentialWritebackDiagnostic {
  let stage: PluginTaskCredentialWritebackStage | undefined;
  let errorKind: PluginTaskCredentialWritebackErrorKind | undefined;
  let sqlState: string | undefined;
  let httpStatus: number | undefined;
  let httpErrorCode: string | undefined;
  let fsErrno: string | undefined;
  let sqliteErrcode: number | undefined;

  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current !== "object") break;
    const record = current as Record<string, unknown>;
    if (!stage && typeof record.credentialWritebackStage === "string" &&
        PLUGIN_TASK_CREDENTIAL_WRITEBACK_STAGE_SET.has(record.credentialWritebackStage)) {
      stage = record.credentialWritebackStage as PluginTaskCredentialWritebackStage;
    }
    if (!errorKind) {
      if (current instanceof HttpError) {
        if (Number.isInteger(current.status) && current.status >= 400 && current.status <= 599) {
          httpStatus = current.status;
        }
        const detailCode = typeof current.details === "object" && current.details !== null
          ? (current.details as { code?: unknown }).code
          : undefined;
        if (typeof detailCode === "string" && SAFE_HTTP_ERROR_CODES.has(detailCode)) {
          httpErrorCode = detailCode;
        }
        errorKind = httpErrorCode === "ai_credential_cleanup_pending"
          ? "retained_cleanup_pending"
          : "http_error";
      } else if (record.code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) {
        errorKind = "lock_timeout";
      } else if (typeof record.code === "string" && SAFE_FS_ERRNOS.has(record.code)) {
        fsErrno = record.code;
        errorKind = "fs_error";
      } else if (typeof record.code === "string" && PG_SQLSTATE_PATTERN.test(record.code)) {
        sqlState = record.code;
        errorKind = sqlState === "40P01"
          ? "pg_deadlock"
          : sqlState === "55P03"
            ? "pg_lock_timeout"
            : sqlState === "40001"
              ? "pg_serialization_failure"
              : sqlState === "57014"
                ? "pg_query_canceled"
                : sqlState.startsWith("08") || sqlState.startsWith("57P")
                  ? "pg_connection_error"
                  : "pg_error";
      } else if (typeof record.errcode === "number" && Number.isInteger(record.errcode) && record.errcode >= 0) {
        sqliteErrcode = record.errcode;
        errorKind = "sqlite_error";
      }
    }
    current = record.cause;
  }

  return {
    ...(stage ? { stage } : {}),
    errorKind: errorKind ?? "unknown",
    ...(sqlState ? { sqlState } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(httpErrorCode ? { httpErrorCode } : {}),
    ...(fsErrno ? { fsErrno } : {}),
    ...(sqliteErrcode !== undefined ? { sqliteErrcode } : {}),
  };
}

/** Reads only a validated, closed-enum writeback diagnostic; never forwards raw error text. */
export function readPluginTaskCredentialWritebackDiagnostic(
  error: unknown,
): PluginTaskCredentialWritebackDiagnostic | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const raw = typeof current === "object"
      ? (current as { credentialWritebackDiagnostic?: unknown }).credentialWritebackDiagnostic
      : undefined;
    if (raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      if (typeof record.errorKind === "string" && PLUGIN_TASK_CREDENTIAL_WRITEBACK_ERROR_KIND_SET.has(record.errorKind)) {
        const stage = typeof record.stage === "string" && PLUGIN_TASK_CREDENTIAL_WRITEBACK_STAGE_SET.has(record.stage)
          ? (record.stage as PluginTaskCredentialWritebackStage)
          : undefined;
        const sqlState = typeof record.sqlState === "string" && PG_SQLSTATE_PATTERN.test(record.sqlState)
          ? record.sqlState
          : undefined;
        const httpStatus = typeof record.httpStatus === "number" && Number.isInteger(record.httpStatus) &&
            record.httpStatus >= 400 && record.httpStatus <= 599
          ? record.httpStatus
          : undefined;
        const httpErrorCode = typeof record.httpErrorCode === "string" && SAFE_HTTP_ERROR_CODES.has(record.httpErrorCode)
          ? record.httpErrorCode
          : undefined;
        const fsErrno = typeof record.fsErrno === "string" && SAFE_FS_ERRNOS.has(record.fsErrno)
          ? record.fsErrno
          : undefined;
        const sqliteErrcode = typeof record.sqliteErrcode === "number" && Number.isInteger(record.sqliteErrcode) && record.sqliteErrcode >= 0
          ? record.sqliteErrcode
          : undefined;
        return {
          ...(stage ? { stage } : {}),
          errorKind: record.errorKind as PluginTaskCredentialWritebackErrorKind,
          ...(sqlState ? { sqlState } : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(httpErrorCode ? { httpErrorCode } : {}),
          ...(fsErrno ? { fsErrno } : {}),
          ...(sqliteErrcode !== undefined ? { sqliteErrcode } : {}),
        };
      }
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

function credentialHandoffError(
  message: string,
  reason: PluginTaskCredentialHandoffFailureReason,
  cause?: unknown,
  credentialWritebackDiagnostic?: PluginTaskCredentialWritebackDiagnostic,
): Error {
  return Object.assign(
    cause === undefined ? new Error(message) : new Error(message, { cause }),
    {
      credentialHandoffReason: reason,
      ...(credentialWritebackDiagnostic ? { credentialWritebackDiagnostic } : {}),
    },
  );
}

/** Reads only a closed-enum credential handoff failure reason; never forwards raw error text. */
export function readPluginTaskCredentialHandoffFailureReason(
  error: unknown,
): PluginTaskCredentialHandoffFailureReason | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const reason = typeof current === "object"
      ? (current as { credentialHandoffReason?: unknown }).credentialHandoffReason
      : undefined;
    if (typeof reason === "string" && PLUGIN_TASK_CREDENTIAL_HANDOFF_FAILURE_REASON_SET.has(reason)) {
      return reason as PluginTaskCredentialHandoffFailureReason;
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

export function canReadStoppedPluginTaskCredential(metadata: Record<string, unknown>, accountIdentity: string): boolean {
  const handoff = handoffSchema.safeParse(metadata[key]);
  return metadata.runnerTaskExecutionStopped === true && handoff.success &&
    handoff.data.state === "pending" && handoff.data.accountIdentity === accountIdentity;
}

export function hasMatchingPendingPluginTaskCredentialHandoff(
  metadata: Record<string, unknown> | null | undefined,
  accountIdentity: string,
  binding: ManagedAiCredentialWritebackBinding,
  provider: PluginEnvironmentTaskAuthFileProvider = "codex",
): boolean {
  if (!metadata) return false;
  const saved = handoffSchema.safeParse(metadata[key]);
  if (!saved.success || saved.data.state !== "pending") return false;
  const expected = handoffSchema.safeParse({
    accountIdentity,
    binding,
    state: "pending",
    ...(provider === "codex" ? {} : { provider }),
  });
  if (!expected.success) return false;
  return (
    saved.data.accountIdentity === accountIdentity &&
    (saved.data.provider ?? "codex") === provider &&
    isDeepStrictEqual(saved.data.binding, expected.data.binding)
  );
}

/** Save authority, never credential bytes or a controller-local temporary path. */
export async function registerPluginTaskCredentialHandoff(
  db: Db,
  scope: Scope,
  accountIdentity: string,
  binding: ManagedAiCredentialWritebackBinding,
  provider: PluginEnvironmentTaskAuthFileProvider = "codex",
) {
  const handoff = handoffSchema.parse({ accountIdentity, binding, state: "pending", ...(provider === "codex" ? {} : { provider }) });
  await db.transaction(async tx => {
    const [lease] = await tx.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, scope.companyId), eq(environmentLeases.id, scope.leaseId),
    )).for("update");
    if (!lease || lease.status !== "active" || lease.metadata?.runnerTaskLease !== true ||
        lease.metadata.runnerTaskRetiring === true) {
      throw new Error("Plugin task credential lease unavailable");
    }
    const saved = lease.metadata[key];
    if (saved) {
      const prior = handoffSchema.parse(saved);
      if (prior.accountIdentity !== accountIdentity || !isDeepStrictEqual(prior.binding, handoff.binding) ||
          (prior.provider ?? "codex") !== provider) {
        throw new Error("Plugin task credential authority changed");
      }
      return;
    }
    await tx.update(environmentLeases).set({ metadata: { ...lease.metadata, [key]: handoff } })
      .where(eq(environmentLeases.id, lease.id));
  });
}

/** Live PRP updates use durable authority, including while a warm task is idle. */
export async function syncPluginTaskCredentialHandoff(
  db: Db,
  scope: Scope,
  fetchCredential: (accountIdentity: string) => Promise<PluginEnvironmentTaskCredential | null>,
) {
  const [lease] = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, scope.companyId), eq(environmentLeases.id, scope.leaseId),
    scope.expectedTaskId === undefined ? undefined : eq(environmentLeases.providerLeaseId, scope.expectedTaskId),
  ));
  if (!lease) throw new Error("Plugin task credential lease unavailable");
  if (!lease.metadata?.[key]) return;
  const handoff = handoffSchema.parse(lease.metadata[key]);
  if (handoff.state === "complete") return;
  if (handoff.provider === "antigravity" && lease.metadata.runnerTaskExecutionStopped === true) return;
  const outcome = await writeBackCredentials(db, scope, lease.metadata, handoff, fetchCredential);
  if (outcome === "no_credentials") throw new Error("Plugin task credential snapshot unavailable");
  return outcome;
}

async function writeBackCredentials(
  db: Db,
  scope: Scope,
  metadata: Record<string, unknown>,
  handoff: z.infer<typeof handoffSchema>,
  fetchCredential: (accountIdentity: string) => Promise<PluginEnvironmentTaskCredential | null>,
) {
  const { companyId } = scope;
  const provider = handoff.provider ?? "codex";
  const exportCredential = async (accountIdentity: string) => {
    try {
      return await fetchCredential(accountIdentity);
    } catch (error) {
      if (readPluginTaskCredentialHandoffFailureReason(error)) throw error;
      if (error instanceof Error) {
        try {
          Object.assign(error, { credentialHandoffReason: "credential_export_failed" as const });
          throw error;
        } catch (assignError) {
          if (assignError === error) throw error;
          throw credentialHandoffError(error.message, "credential_export_failed", error);
        }
      }
      throw credentialHandoffError("Plugin task credential export failed", "credential_export_failed", error);
    }
  };
  if (provider === "antigravity") {
    const base = handoff.binding.google?.credentialSha256;
    if (!base) throw credentialHandoffError("Plugin task Google credential authority unavailable", "credential_authority_unavailable");
    const previous = metadata.runnerTaskGoogleCredentialHash;
    return syncManagedAntigravityCredential(db, companyId, handoff.binding, async () => {
      const credential = await exportCredential(handoff.accountIdentity);
      if (credential === null) return null;
      if (credential.type !== "auth-file" || credential.provider !== provider) {
        throw credentialHandoffError("Plugin task credential provider mismatch", "credential_provider_mismatch");
      }
      return credential.content;
    }, {
      expectedHash: typeof previous === "string" ? previous : base,
      advance: async (database, nextHash) => {
        const updated = await database.update(environmentLeases).set({
          metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ runnerTaskGoogleCredentialHash: nextHash })}::jsonb`,
        }).where(and(
          eq(environmentLeases.companyId, companyId), eq(environmentLeases.id, scope.leaseId),
          sql`${environmentLeases.metadata}->${key} = ${JSON.stringify(handoff)}::jsonb`,
          sql`coalesce(${environmentLeases.metadata}->>'runnerTaskExecutionStopped', 'false') = ${metadata.runnerTaskExecutionStopped === true ? "true" : "false"}`,
          sql`${environmentLeases.metadata}->>'runnerTaskGoogleCredentialHash' is not distinct from ${previous ?? null}`,
        )).returning({ id: environmentLeases.id });
        if (!updated.length) {
          throw credentialHandoffError("Plugin task Google credential authority changed", "credential_authority_changed");
        }
      },
    });
  }
  if (handoff.binding.google) return syncManagedAntigravityCredential(db, companyId, handoff.binding, async () => {
    const credential = await exportCredential(handoff.accountIdentity);
    if (credential === null) return null;
    const value = credential.type === "provider-env" && credential.provider === "antigravity"
      ? credential.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET : undefined;
    if (!value) throw credentialHandoffError("Plugin task credential provider mismatch", "credential_provider_mismatch");
    return value;
  });
  return syncManagedAiCredentials(db, companyId, handoff.binding, provider, async () => {
    const credential = await exportCredential(handoff.accountIdentity);
    if (credential === null) return null;
    if (credential.type !== "auth-file" || credential.provider !== provider) {
      throw credentialHandoffError("Plugin task credential provider mismatch", "credential_provider_mismatch");
    }
    return credential.content;
  });
}

/** Runs for live completion and the cleanup sweep, including after Core restarts. */
export async function settlePluginTaskCredentialHandoff(
  db: Db,
  scope: Scope,
  metadata: Record<string, unknown>,
  fetchCredential: (accountIdentity: string) => Promise<PluginEnvironmentTaskCredential | null>,
) {
  if (!metadata[key]) return;
  const handoff = handoffSchema.parse(metadata[key]);
  if (handoff.state === "complete") return;
  const dispatched = metadata.runnerTaskDispatched === true || !!metadata.runnerTaskIdentity;
  if (dispatched && metadata.runnerTaskExecutionStopped !== true) {
    throw credentialHandoffError("Plugin task credential process termination is unconfirmed", "credential_termination_unconfirmed");
  }
  let outcome: Awaited<ReturnType<typeof writeBackCredentials>> | "not_dispatched";
  try {
    outcome = dispatched
      ? await writeBackCredentials(db, scope, metadata, handoff, fetchCredential)
      : "not_dispatched";
  } catch (error) {
    if (readPluginTaskCredentialHandoffFailureReason(error)) throw error;
    throw credentialHandoffError(
      "Plugin task credential writeback failed",
      "credential_writeback_failed",
      error,
      classifyPluginTaskCredentialWritebackError(error),
    );
  }
  const settled = { ...handoff, state: "complete" as const, outcome };
  const completed = await db.update(environmentLeases).set({
    metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ [key]: settled })}::jsonb`,
  }).where(and(
    eq(environmentLeases.companyId, scope.companyId), eq(environmentLeases.id, scope.leaseId),
    scope.expectedTaskId === undefined ? undefined : eq(environmentLeases.providerLeaseId, scope.expectedTaskId),
    sql`${environmentLeases.metadata}->${key} = ${JSON.stringify(handoff)}::jsonb`,
  )).returning({ id: environmentLeases.id });
  if (completed.length !== 1) {
    const [current] = await db.select({ metadata: environmentLeases.metadata, taskId: environmentLeases.providerLeaseId }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, scope.companyId), eq(environmentLeases.id, scope.leaseId),
    ));
    const saved = handoffSchema.safeParse(current?.metadata?.[key]);
    if (scope.expectedTaskId !== undefined && current?.taskId !== scope.expectedTaskId ||
        !saved.success || !isDeepStrictEqual({ ...saved.data, outcome: settled.outcome }, settled)) {
      throw credentialHandoffError("Plugin task credential handoff changed", "credential_handoff_changed");
    }
  }
}
