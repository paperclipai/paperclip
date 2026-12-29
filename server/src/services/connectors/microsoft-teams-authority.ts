import { AsyncLocalStorage } from "node:async_hooks";
import {
  chatEndpoints,
  heartbeatRuns,
  runIdentityContexts,
  toolActionRequests,
  toolInvocations,
  type Db,
  type chatConversations,
} from "@paperclipai/db";
import {
  isChatProviderEnabled,
  type InstanceExperimentalSettings,
} from "@paperclipai/shared";
import { and, eq, inArray } from "drizzle-orm";
import { forbidden } from "../../errors.js";
import { chatRunSourceMessageId } from "../chat-channels/run-origin.js";
import { captureRunIdentity, runIdentityTaskFields } from "../run-identity.js";
import { boundRunIssueId } from "../run-task-binding.js";

export function isMicrosoftTeamsBotEnabled(experimental: unknown): boolean {
  const settings =
    experimental && typeof experimental === "object"
      ? (experimental as Partial<InstanceExperimentalSettings>)
      : null;
  return isChatProviderEnabled("microsoft-teams", settings);
}

export interface MicrosoftTeamsTaskBinding {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string;
  workMode?: string;
  /** Selects a server-verified Microsoft Teams connection assigned to this agent. */
  endpointId?: string;
  /** Controller-only operation snapshot; never part of a tool argument schema. */
  identityContextId?: string | null;
  approvedInvocationId?: string;
}

export interface MicrosoftTeamsTaskAuthority {
  endpoint: typeof chatEndpoints.$inferSelect;
  issueId: string;
  conversation: typeof chatConversations.$inferSelect | null;
  userId: string;
  /** Canonical lowercased Microsoft Entra object ID (`aadObjectId`) of the linked requester. */
  teamsUserId: string;
  /** Canonical lowercased Microsoft Entra tenant ID (`providerAccountId`). */
  tenantId: string;
  /** Canonical lowercased Microsoft Bot application ID (`botExternalId`). */
  botAppId: string;
  principalId: string;
  deliveryId: string | null;
  identityContextId: string | null;
  revision: string;
  workMode: string;
  clientId: string;
  clientSecret: string;
}

export type MicrosoftTeamsTaskAuthorization = Omit<
  MicrosoftTeamsTaskAuthority,
  "revision"
>;

// Only the live chat service can attest to admission. JSON snapshots, model
// arguments, and credential possession cannot install an authority callback.
const authorities = new WeakMap<
  Db,
  {
    resolve: (
      binding: MicrosoftTeamsTaskBinding,
    ) => Promise<MicrosoftTeamsTaskAuthority>;
    authorize?: (
      binding: MicrosoftTeamsTaskBinding,
    ) => Promise<MicrosoftTeamsTaskAuthorization>;
  }
>();

export function registerMicrosoftTeamsTaskAuthority(
  db: Db,
  resolve: (
    binding: MicrosoftTeamsTaskBinding,
  ) => Promise<MicrosoftTeamsTaskAuthority>,
  authorize?: (
    binding: MicrosoftTeamsTaskBinding,
  ) => Promise<MicrosoftTeamsTaskAuthorization>,
) {
  const registration = { resolve, authorize };
  authorities.set(db, registration);
  return () => {
    if (authorities.get(db) === registration) authorities.delete(db);
  };
}

type MicrosoftTeamsRunOriginResult = Awaited<
  ReturnType<typeof loadMicrosoftTeamsRunOrigin>
>;

type MicrosoftTeamsPreparationScope = {
  db: Db;
  companyId: string;
  agentId: string;
  runId: string;
  candidates: Map<string, Promise<Array<{ id: string; connectionId: string }>>>;
  authorities: Map<string, Promise<MicrosoftTeamsTaskAuthority>>;
  authorizations: Map<string, Promise<MicrosoftTeamsTaskAuthorization>>;
  runOrigins: Map<string, Promise<MicrosoftTeamsRunOriginResult>>;
  revisions: Map<string, Promise<string>>;
};

const preparationScopes =
  new AsyncLocalStorage<MicrosoftTeamsPreparationScope>();

/**
 * Deduplicates Microsoft Teams candidate and authority lookups within a single
 * heartbeat preparation call for one run. Never persists across runs or tool executions.
 */
export function withMicrosoftTeamsPreparationScope<T>(
  db: Db,
  scope: { companyId: string; agentId: string; runId: string },
  action: () => Promise<T>,
): Promise<T> {
  const active = preparationScopes.getStore();
  if (
    active &&
    active.db === db &&
    active.companyId === scope.companyId &&
    active.agentId === scope.agentId &&
    active.runId === scope.runId
  ) {
    return action();
  }
  return preparationScopes.run(
    {
      db,
      companyId: scope.companyId,
      agentId: scope.agentId,
      runId: scope.runId,
      candidates: new Map(),
      authorities: new Map(),
      authorizations: new Map(),
      runOrigins: new Map(),
      revisions: new Map(),
    },
    action,
  );
}

function matchingPreparationScope(
  db: Db,
  binding: { companyId: string; agentId: string; runId?: string },
): MicrosoftTeamsPreparationScope | null {
  const scope = preparationScopes.getStore();
  if (
    !scope ||
    scope.db !== db ||
    scope.companyId !== binding.companyId ||
    scope.agentId !== binding.agentId ||
    (binding.runId !== undefined && scope.runId !== binding.runId)
  ) {
    return null;
  }
  return scope;
}

function teamsBindingCacheKey(
  binding: MicrosoftTeamsTaskBinding,
  identityContextId: string | null | undefined,
): string {
  return JSON.stringify([
    binding.companyId,
    binding.agentId,
    binding.runId,
    binding.issueId,
    binding.endpointId ?? "",
    binding.workMode ?? "",
    binding.approvedInvocationId ?? "",
    identityContextId ?? "",
  ]);
}

function isForbiddenError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "status" in error && error.status === 403,
  );
}

export function invalidateMicrosoftTeamsPreparationAuthority(
  db: Db,
  binding: Pick<MicrosoftTeamsTaskBinding, "companyId" | "agentId" | "runId">,
): void {
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return;
  scope.authorities.clear();
  scope.authorizations.clear();
  scope.runOrigins.clear();
  scope.revisions.clear();
}

export function memoizeMicrosoftTeamsPreparationRevision(
  db: Db,
  binding: { companyId: string; agentId: string },
  key: string,
  compute: () => Promise<string>,
): Promise<string> {
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return compute();
  const existing = scope.revisions.get(key);
  if (existing) return existing;
  const pending = compute().catch((error) => {
    if (scope.revisions.get(key) === pending) scope.revisions.delete(key);
    throw error;
  });
  scope.revisions.set(key, pending);
  return pending;
}

export async function resolveMicrosoftTeamsTaskAuthority(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
): Promise<MicrosoftTeamsTaskAuthority> {
  const registration = authorities.get(db);
  if (!registration)
    throw forbidden("Microsoft Teams task authority is unavailable");
  const resolve = registration.resolve;
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return resolve(binding);
  const key = teamsBindingCacheKey(binding, binding.identityContextId);
  const existing = scope.authorities.get(key);
  if (existing) return existing;
  const pending = resolve(binding).catch((error) => {
    if (!isForbiddenError(error)) {
      if (scope.authorities.get(key) === pending) scope.authorities.delete(key);
      if (scope.authorizations.get(key) === pending)
        scope.authorizations.delete(key);
    }
    throw error;
  });
  scope.authorities.set(key, pending);
  scope.authorizations.set(key, pending);
  return pending;
}

export async function resolveMicrosoftTeamsTaskAuthorization(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
): Promise<MicrosoftTeamsTaskAuthorization> {
  const registration = authorities.get(db);
  if (!registration)
    throw forbidden("Microsoft Teams task authority is unavailable");
  const authorize = registration.authorize ?? registration.resolve;
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return authorize(binding);
  const exactKey = teamsBindingCacheKey(binding, binding.identityContextId);
  const existing = scope.authorizations.get(exactKey);
  if (existing) return existing;
  if (binding.identityContextId) {
    const unpinnedKey = teamsBindingCacheKey(binding, undefined);
    const unpinned = scope.authorizations.get(unpinnedKey);
    if (unpinned) {
      const resolved = await unpinned;
      if (resolved.identityContextId === binding.identityContextId) {
        scope.authorizations.set(exactKey, unpinned);
        return resolved;
      }
      return authorize(binding);
    }
  }
  const pending = authorize(binding).catch((error) => {
    if (
      !isForbiddenError(error) &&
      scope.authorizations.get(exactKey) === pending
    ) {
      scope.authorizations.delete(exactKey);
    }
    throw error;
  });
  scope.authorizations.set(exactKey, pending);
  return pending;
}

/**
 * Follow only immutable controller provenance, stopping at the latest human message.
 * A board-authored message must not inherit an earlier Teams user's credentials.
 */
async function loadMicrosoftTeamsRunOrigin(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
) {
  let captured;
  if (binding.approvedInvocationId) {
    const [approved] = await db
      .select({ invocation: toolInvocations })
      .from(toolInvocations)
      .innerJoin(
        toolActionRequests,
        and(
          eq(toolActionRequests.invocationId, toolInvocations.id),
          eq(toolActionRequests.companyId, binding.companyId),
        ),
      )
      .where(
        and(
          eq(toolInvocations.companyId, binding.companyId),
          eq(toolInvocations.id, binding.approvedInvocationId),
          eq(toolInvocations.runId, binding.runId),
          eq(toolInvocations.issueId, binding.issueId),
          eq(toolInvocations.agentId, binding.agentId),
          inArray(toolActionRequests.status, [
            "pending",
            "approved",
            "executing",
          ]),
        ),
      );
    if (!approved || !binding.identityContextId)
      throw forbidden(
        "Microsoft Teams approval is not executing for this task",
      );
    const [[run], [context]] = await Promise.all([
      db
        .select(runIdentityTaskFields)
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, binding.companyId),
            eq(heartbeatRuns.id, binding.runId),
            eq(heartbeatRuns.agentId, binding.agentId),
          ),
        ),
      db
        .select()
        .from(runIdentityContexts)
        .where(
          and(
            eq(runIdentityContexts.companyId, binding.companyId),
            eq(runIdentityContexts.id, binding.identityContextId),
            eq(runIdentityContexts.runId, binding.runId),
            eq(runIdentityContexts.status, "accepted"),
          ),
        ),
    ]);
    if (
      !run ||
      !context ||
      context.responsibleUserId !== run.responsibleUserId ||
      run.activeIdentityContextId !== context.id
    )
      throw forbidden(
        "The accepted requester changed after Microsoft Teams approval was requested",
      );
    captured = { run, context };
  } else {
    captured = await captureRunIdentity(db, binding, {
      readScope: "task_authorization",
    });
    if (
      binding.identityContextId &&
      binding.identityContextId !== captured.context?.id
    )
      throw forbidden(
        "The accepted requester changed before the Microsoft Teams operation executed",
      );
  }
  if (
    boundRunIssueId(captured.run) !== binding.issueId ||
    !captured.run.responsibleUserId
  )
    throw forbidden(
      "Microsoft Teams tools require the bound task and an accepted linked user",
    );
  return {
    ...captured,
    sourceMessageId: await chatRunSourceMessageId(db, captured.run, {
      context: captured.context,
    }),
  };
}

export async function microsoftTeamsRunOrigin(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
): Promise<MicrosoftTeamsRunOriginResult> {
  const scope = !binding.approvedInvocationId
    ? matchingPreparationScope(db, binding)
    : null;
  const originKey = scope
    ? JSON.stringify([
        binding.companyId,
        binding.agentId,
        binding.runId,
        binding.issueId,
        binding.identityContextId ?? "",
      ])
    : null;
  if (scope && originKey) {
    const cached = scope.runOrigins.get(originKey);
    if (cached) return cached;
  }
  if (scope && originKey) {
    const pending = loadMicrosoftTeamsRunOrigin(db, binding).catch((error) => {
      if (scope.runOrigins.get(originKey) === pending)
        scope.runOrigins.delete(originKey);
      throw error;
    });
    scope.runOrigins.set(originKey, pending);
    return pending;
  }
  return loadMicrosoftTeamsRunOrigin(db, binding);
}

/** Enumerate only this agent's connections; each still needs live run/user authority. */
export async function microsoftTeamsEndpointCandidates(
  db: Db,
  binding: Pick<
    MicrosoftTeamsTaskBinding,
    "companyId" | "agentId" | "endpointId"
  >,
) {
  if (typeof (db as { select?: unknown })?.select !== "function") return [];
  const scope = matchingPreparationScope(db, binding);
  const cacheKey = scope
    ? `${binding.companyId}:${binding.agentId}:${binding.endpointId ?? ""}`
    : null;
  if (scope && cacheKey) {
    const cached = scope.candidates.get(cacheKey);
    if (cached) return cached;
  }
  const pending = db
    .select({ id: chatEndpoints.id, connectionId: chatEndpoints.connectionId })
    .from(chatEndpoints)
    .where(
      and(
        eq(chatEndpoints.companyId, binding.companyId),
        eq(chatEndpoints.assignedAgentId, binding.agentId),
        eq(chatEndpoints.provider, "microsoft-teams"),
        inArray(chatEndpoints.status, ["active", "verifying"]),
        ...(binding.endpointId
          ? [eq(chatEndpoints.id, binding.endpointId)]
          : []),
      ),
    );
  if (scope && cacheKey) {
    const tracked = pending.catch((error) => {
      if (scope.candidates.get(cacheKey) === tracked)
        scope.candidates.delete(cacheKey);
      throw error;
    });
    scope.candidates.set(cacheKey, tracked);
    return tracked;
  }
  return pending;
}
