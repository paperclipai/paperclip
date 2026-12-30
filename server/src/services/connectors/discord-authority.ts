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

export function isDiscordBotEnabled(experimental: unknown): boolean {
  const settings =
    experimental && typeof experimental === "object"
      ? (experimental as Partial<InstanceExperimentalSettings>)
      : null;
  return isChatProviderEnabled("discord", settings);
}

export interface DiscordTaskBinding {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string;
  workMode?: string;
  /** Selects a server-verified Discord connection assigned to this agent. */
  endpointId?: string;
  /** Controller-only operation snapshot; never part of a tool argument schema. */
  identityContextId?: string | null;
  approvedInvocationId?: string;
}

export interface DiscordTaskAuthority {
  endpoint: typeof chatEndpoints.$inferSelect;
  issueId: string;
  conversation: typeof chatConversations.$inferSelect | null;
  userId: string;
  /** Discord snowflake ID of the linked requester (`chat_external_principals.external_id`). */
  discordUserId: string;
  /** Discord guild snowflake ID (`chat_endpoints.provider_account_id`). */
  guildId: string;
  /** Discord bot user / application snowflake ID (`chat_endpoints.bot_external_id`). */
  botUserId: string;
  principalId: string;
  deliveryId: string | null;
  identityContextId: string | null;
  revision: string;
  workMode: string;
  botToken: string;
}

export type DiscordTaskAuthorization = Omit<DiscordTaskAuthority, "revision">;

// Only the live chat service can attest to admission. JSON snapshots, model
// arguments, and credential possession cannot install an authority callback.
const authorities = new WeakMap<
  Db,
  {
    resolve: (binding: DiscordTaskBinding) => Promise<DiscordTaskAuthority>;
    authorize?: (
      binding: DiscordTaskBinding,
    ) => Promise<DiscordTaskAuthorization>;
  }
>();

export function registerDiscordTaskAuthority(
  db: Db,
  resolve: (binding: DiscordTaskBinding) => Promise<DiscordTaskAuthority>,
  authorize?: (
    binding: DiscordTaskBinding,
  ) => Promise<DiscordTaskAuthorization>,
) {
  const registration = { resolve, authorize };
  authorities.set(db, registration);
  return () => {
    if (authorities.get(db) === registration) authorities.delete(db);
  };
}

type DiscordRunOriginResult = Awaited<ReturnType<typeof loadDiscordRunOrigin>>;

type DiscordPreparationScope = {
  db: Db;
  companyId: string;
  agentId: string;
  runId: string;
  candidates: Map<string, Promise<Array<{ id: string; connectionId: string }>>>;
  authorities: Map<string, Promise<DiscordTaskAuthority>>;
  authorizations: Map<string, Promise<DiscordTaskAuthorization>>;
  runOrigins: Map<string, Promise<DiscordRunOriginResult>>;
  revisions: Map<string, Promise<string>>;
};

const preparationScopes = new AsyncLocalStorage<DiscordPreparationScope>();

/**
 * Deduplicates Discord candidate and authority lookups within a single
 * heartbeat preparation call for one run. Never persists across runs or tool executions.
 */
export function withDiscordPreparationScope<T>(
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
): DiscordPreparationScope | null {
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

function discordBindingCacheKey(
  binding: DiscordTaskBinding,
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

export function invalidateDiscordPreparationAuthority(
  db: Db,
  binding: Pick<DiscordTaskBinding, "companyId" | "agentId" | "runId">,
): void {
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return;
  scope.authorities.clear();
  scope.authorizations.clear();
  scope.runOrigins.clear();
  scope.revisions.clear();
}

export function memoizeDiscordPreparationRevision(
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

export async function resolveDiscordTaskAuthority(
  db: Db,
  binding: DiscordTaskBinding,
): Promise<DiscordTaskAuthority> {
  const registration = authorities.get(db);
  if (!registration) throw forbidden("Discord task authority is unavailable");
  const resolve = registration.resolve;
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return resolve(binding);
  const key = discordBindingCacheKey(binding, binding.identityContextId);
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

export async function resolveDiscordTaskAuthorization(
  db: Db,
  binding: DiscordTaskBinding,
): Promise<DiscordTaskAuthorization> {
  const registration = authorities.get(db);
  if (!registration) throw forbidden("Discord task authority is unavailable");
  const authorize = registration.authorize ?? registration.resolve;
  const scope = matchingPreparationScope(db, binding);
  if (!scope) return authorize(binding);
  const exactKey = discordBindingCacheKey(binding, binding.identityContextId);
  const existing = scope.authorizations.get(exactKey);
  if (existing) return existing;
  if (binding.identityContextId) {
    const unpinnedKey = discordBindingCacheKey(binding, undefined);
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
 * A board-authored message must not inherit an earlier Discord user's credentials.
 */
async function loadDiscordRunOrigin(db: Db, binding: DiscordTaskBinding) {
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
    if (!approved || !binding.identityContextId) {
      throw forbidden("Discord approval is not executing for this task");
    }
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
    ) {
      throw forbidden(
        "The accepted requester changed after Discord approval was requested",
      );
    }
    captured = { run, context };
  } else {
    captured = await captureRunIdentity(db, binding, {
      readScope: "task_authorization",
    });
    if (
      binding.identityContextId &&
      binding.identityContextId !== captured.context?.id
    ) {
      throw forbidden(
        "The accepted requester changed before the Discord operation executed",
      );
    }
  }
  if (
    boundRunIssueId(captured.run) !== binding.issueId ||
    !captured.run.responsibleUserId
  ) {
    throw forbidden(
      "Discord tools require the bound task and an accepted linked user",
    );
  }
  return {
    ...captured,
    sourceMessageId: await chatRunSourceMessageId(db, captured.run, {
      context: captured.context,
    }),
  };
}

export async function discordRunOrigin(
  db: Db,
  binding: DiscordTaskBinding,
): Promise<DiscordRunOriginResult> {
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
    const pending = loadDiscordRunOrigin(db, binding).catch((error) => {
      if (scope.runOrigins.get(originKey) === pending)
        scope.runOrigins.delete(originKey);
      throw error;
    });
    scope.runOrigins.set(originKey, pending);
    return pending;
  }
  return loadDiscordRunOrigin(db, binding);
}

/** Enumerate only this agent's Discord connections; each still needs live run/user authority. */
export async function discordEndpointCandidates(
  db: Db,
  binding: Pick<DiscordTaskBinding, "companyId" | "agentId" | "endpointId">,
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
        eq(chatEndpoints.provider, "discord"),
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
