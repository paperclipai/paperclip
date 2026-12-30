import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  chatConversations,
  chatEndpoints,
  heartbeatRuns,
  runIdentityContexts,
  toolActionRequests,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { forbidden } from "../../errors.js";
import { chatRunSourceMessageId } from "../chat-channels/run-origin.js";
import { captureRunIdentity, runIdentityTaskFields } from "../run-identity.js";
import { boundRunIssueId } from "../run-task-binding.js";

export interface TelegramTaskBinding {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string;
  workMode?: string;
  /** Selects a server-verified Telegram bot connection assigned to this agent. */
  endpointId?: string;
  /** Controller-only operation snapshot; never part of a tool argument schema. */
  identityContextId?: string | null;
  approvedInvocationId?: string;
}

export interface TelegramTaskAuthority {
  endpoint: typeof chatEndpoints.$inferSelect;
  issueId: string;
  conversation: typeof chatConversations.$inferSelect | null;
  userId: string;
  /** Numeric Telegram user ID (`chat_external_principals.externalId`) of the linked requester. */
  telegramUserId: string;
  /** Numeric Telegram bot user ID (`chat_endpoints.botExternalId` / `providerAccountId`). */
  botUserId: string;
  principalId: string;
  deliveryId: string | null;
  identityContextId: string | null;
  revision: string;
  workMode: string;
  botToken: string;
}

export type TelegramTaskAuthorization = Omit<TelegramTaskAuthority, "revision">;

const authorities = new WeakMap<
  Db,
  {
    resolve: (binding: TelegramTaskBinding) => Promise<TelegramTaskAuthority>;
    authorize?: (
      binding: TelegramTaskBinding,
    ) => Promise<TelegramTaskAuthorization>;
  }
>();

export function registerTelegramTaskAuthority(
  db: Db,
  resolve: (binding: TelegramTaskBinding) => Promise<TelegramTaskAuthority>,
  authorize?: (
    binding: TelegramTaskBinding,
  ) => Promise<TelegramTaskAuthorization>,
) {
  const registration = { resolve, authorize };
  authorities.set(db, registration);
  return () => {
    if (authorities.get(db) === registration) authorities.delete(db);
  };
}

type TelegramPreparationScope = {
  db: Db;
  companyId: string;
  agentId: string;
  runId: string;
  candidates: Map<string, Promise<Array<{ id: string; connectionId: string }>>>;
  authorities: Map<string, Promise<TelegramTaskAuthority>>;
  authorizations: Map<string, Promise<TelegramTaskAuthorization>>;
};

const preparationScopes = new AsyncLocalStorage<TelegramPreparationScope>();

export function withTelegramPreparationScope<T>(
  db: Db,
  input: { companyId: string; agentId: string; runId: string },
  fn: () => Promise<T>,
): Promise<T> {
  const existing = preparationScopes.getStore();
  if (
    existing &&
    existing.db === db &&
    existing.companyId === input.companyId &&
    existing.agentId === input.agentId &&
    existing.runId === input.runId
  ) {
    return fn();
  }
  return preparationScopes.run(
    {
      db,
      companyId: input.companyId,
      agentId: input.agentId,
      runId: input.runId,
      candidates: new Map(),
      authorities: new Map(),
      authorizations: new Map(),
    },
    fn,
  );
}

function getPreparationScope(
  db: Db,
  companyId: string,
  agentId: string,
  runId: string,
) {
  const scope = preparationScopes.getStore();
  return scope &&
    scope.db === db &&
    scope.companyId === companyId &&
    scope.agentId === agentId &&
    scope.runId === runId
    ? scope
    : null;
}

function bindingKey(binding: TelegramTaskBinding): string {
  return JSON.stringify([
    binding.companyId,
    binding.agentId,
    binding.runId,
    binding.issueId,
    binding.endpointId ?? "",
    binding.identityContextId ?? "",
    binding.approvedInvocationId ?? "",
  ]);
}

export function computeTelegramAuthorityRevision(input: {
  endpointId: string;
  botUserId: string;
  credentialHash: string;
  userId: string;
  telegramUserId: string;
  principalId: string;
  allowDirectMessages: boolean;
  allowGroupChats: boolean;
  workMode: string;
  status: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.endpointId,
        input.botUserId,
        input.credentialHash,
        input.userId,
        input.telegramUserId,
        input.principalId,
        input.allowDirectMessages,
        input.allowGroupChats,
        input.workMode,
        input.status,
      ]),
    )
    .digest("hex");
}

export async function telegramEndpointCandidates(
  db: Db,
  companyId: string,
  agentId: string,
  runId: string,
  connectionIds?: ReadonlySet<string>,
): Promise<Array<{ id: string; connectionId: string }>> {
  const scope = getPreparationScope(db, companyId, agentId, runId);
  const key = connectionIds ? [...connectionIds].sort().join(",") : "*";
  const cached = scope?.candidates.get(key);
  if (cached) return cached;

  const query = (async () => {
    const rows = await db
      .select({ id: chatEndpoints.id, connectionId: chatEndpoints.connectionId })
      .from(chatEndpoints)
      .where(
        and(
          eq(chatEndpoints.companyId, companyId),
          eq(chatEndpoints.provider, "telegram"),
          eq(chatEndpoints.assignedAgentId, agentId),
          eq(chatEndpoints.status, "active"),
          ...(connectionIds && connectionIds.size > 0
            ? [inArray(chatEndpoints.connectionId, [...connectionIds])]
            : []),
        ),
      );
    if (rows.length === 0) return rows;

    const [run] = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
        ),
      )
      .limit(1);

    const snapshot =
      run?.contextSnapshot && typeof run.contextSnapshot === "object"
        ? (run.contextSnapshot as Record<string, unknown>)
        : null;
    const chatConversationId =
      typeof snapshot?.chatConversationId === "string"
        ? snapshot.chatConversationId
        : null;
    let sourceEndpointId =
      typeof snapshot?.chatEndpointId === "string"
        ? snapshot.chatEndpointId
        : null;
    const sourceProvider =
      typeof snapshot?.chatProvider === "string"
        ? snapshot.chatProvider
        : typeof snapshot?.source === "string"
          ? snapshot.source
          : null;

    if (!sourceEndpointId && chatConversationId) {
      const [conv] = await db
        .select({ endpointId: chatConversations.endpointId })
        .from(chatConversations)
        .where(
          and(
            eq(chatConversations.id, chatConversationId),
            eq(chatConversations.companyId, companyId),
          ),
        )
        .limit(1);
      sourceEndpointId = conv?.endpointId ?? null;
    }

    if (
      sourceEndpointId &&
      (sourceProvider === "telegram" || Boolean(chatConversationId))
    ) {
      return rows.filter((r) => r.id === sourceEndpointId);
    }
    return rows;
  })();

  if (scope) scope.candidates.set(key, query);
  return query;
}

export async function resolveTelegramTaskAuthority(
  db: Db,
  binding: TelegramTaskBinding,
): Promise<TelegramTaskAuthority> {
  const registered = authorities.get(db);
  if (!registered) {
    throw forbidden("Telegram task authority is not registered", {
      code: "telegram_authority_unavailable",
    });
  }
  const scope = getPreparationScope(
    db,
    binding.companyId,
    binding.agentId,
    binding.runId,
  );
  const key = bindingKey(binding);
  if (scope && !binding.approvedInvocationId) {
    const cached = scope.authorities.get(key);
    if (cached) return cached;
    const promise = registered.resolve(binding);
    scope.authorities.set(key, promise);
    return promise;
  }
  return registered.resolve(binding);
}

export async function resolveTelegramTaskAuthorization(
  db: Db,
  binding: TelegramTaskBinding,
): Promise<TelegramTaskAuthorization> {
  const registered = authorities.get(db);
  if (!registered) {
    throw forbidden("Telegram task authority is not registered", {
      code: "telegram_authority_unavailable",
    });
  }
  const fn = registered.authorize ?? registered.resolve;
  const scope = getPreparationScope(
    db,
    binding.companyId,
    binding.agentId,
    binding.runId,
  );
  const key = bindingKey(binding);
  if (scope && !binding.approvedInvocationId) {
    const cached = scope.authorizations.get(key);
    if (cached) return cached;
    const promise = fn(binding);
    scope.authorizations.set(key, promise);
    return promise;
  }
  return fn(binding);
}

export async function resolveTelegramRunIdentityContext(
  db: Db,
  binding: TelegramTaskBinding,
): Promise<{
  userId: string | null;
  identityContextId: string | null;
  sourceMessageId: string | null;
}> {
  const [run] = await db
    .select()
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, binding.runId),
        eq(heartbeatRuns.companyId, binding.companyId),
        eq(heartbeatRuns.agentId, binding.agentId),
      ),
    )
    .limit(1);
  if (!run) {
    throw forbidden("Telegram tools require a live agent run", {
      code: "telegram_run_not_found",
    });
  }
  const boundIssue = boundRunIssueId(run);
  if (boundIssue && boundIssue !== binding.issueId) {
    throw forbidden("Telegram tool task binding does not match active run", {
      code: "telegram_task_mismatch",
    });
  }

  let currentUserId: string | null = null;
  let identityContextId = binding.identityContextId ?? null;

  if (binding.approvedInvocationId && binding.identityContextId) {
    // Approved execution may run after the originating heartbeat run finishes;
    // verify the saved identity context directly without requiring an active run.
    const [ctx] = await db
      .select({ responsibleUserId: runIdentityContexts.responsibleUserId })
      .from(runIdentityContexts)
      .where(
        and(
          eq(runIdentityContexts.id, binding.identityContextId),
          eq(runIdentityContexts.companyId, binding.companyId),
        ),
      )
      .limit(1);
    if (!ctx?.responsibleUserId) {
      throw forbidden(
        "Saved Telegram identity context is no longer valid for approved execution",
        { code: "telegram_identity_changed" },
      );
    }
    currentUserId = ctx.responsibleUserId;
  } else {
    const captured = await captureRunIdentity(db, {
      companyId: binding.companyId,
      agentId: binding.agentId,
      runId: binding.runId,
    });
    const cap = captured as {
      context?: { id?: string; responsibleUserId?: string | null };
      id?: string;
      responsibleUserId?: string | null;
    };
    currentUserId =
      cap.context?.responsibleUserId ?? cap.responsibleUserId ?? null;
    identityContextId =
      cap.context?.id ?? cap.id ?? binding.identityContextId ?? null;

    if (binding.identityContextId) {
      const [ctx] = await db
        .select({ responsibleUserId: runIdentityContexts.responsibleUserId })
        .from(runIdentityContexts)
        .where(
          and(
            eq(runIdentityContexts.id, binding.identityContextId),
            eq(runIdentityContexts.companyId, binding.companyId),
          ),
        )
        .limit(1);
      if (!ctx || !currentUserId || ctx.responsibleUserId !== currentUserId) {
        throw forbidden(
          "Task responsible user changed since this Telegram identity context was captured",
          { code: "telegram_identity_changed" },
        );
      }
      identityContextId = binding.identityContextId;
    }
  }

  return {
    userId: currentUserId,
    identityContextId,
    sourceMessageId: await chatRunSourceMessageId(db, run),
  };
}
