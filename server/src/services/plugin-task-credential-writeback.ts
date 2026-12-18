import { and, eq, sql } from "drizzle-orm";
import { environmentLeases, type Db } from "@paperclipai/db";
import { ENVIRONMENT_TASK_AUTH_FILE_PROVIDERS, z, type PluginEnvironmentTaskAuthFileProvider, type PluginEnvironmentTaskCredential } from "@paperclipai/plugin-sdk";
import { isDeepStrictEqual } from "node:util";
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

function credentialHandoffError(
  message: string,
  reason: PluginTaskCredentialHandoffFailureReason,
  cause?: unknown,
): Error {
  return Object.assign(
    cause === undefined ? new Error(message) : new Error(message, { cause }),
    { credentialHandoffReason: reason },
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
    throw credentialHandoffError("Plugin task credential writeback failed", "credential_writeback_failed", error);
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
