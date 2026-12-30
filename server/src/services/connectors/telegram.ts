import type { Db } from "@paperclipai/db";
import { TELEGRAM_TOOLS } from "@paperclipai/shared";
import { badRequest, forbidden } from "../../errors.js";
import {
  resolveTelegramTaskAuthority,
  resolveTelegramTaskAuthorization,
  telegramEndpointCandidates,
  type TelegramTaskBinding,
} from "./telegram-authority.js";
import {
  prepareTelegramEndpoints,
  syncTelegramBotTools,
  telegramBotCatalogIsCurrent,
} from "./telegram-catalog.js";
import {
  executeTelegramChatAdmins,
  executeTelegramChatInfo,
  executeTelegramChatMember,
  executeTelegramChats,
  executeTelegramDelivery,
  executeTelegramFile,
  executeTelegramHistory,
  executeTelegramSearch,
} from "./telegram-reads.js";
import { executeTelegramWriteTool } from "./telegram-writes.js";

const toolMap = new Map<string, (typeof TELEGRAM_TOOLS)[number]>(
  TELEGRAM_TOOLS.map((t) => [t.name, t]),
);

export async function telegramAssignedResource(
  db: Db,
  binding: { companyId: string; agentId: string; runId?: string; issueId?: string },
) {
  if (!binding.runId || !binding.issueId) return [];
  const candidates = await telegramEndpointCandidates(
    db,
    binding.companyId,
    binding.agentId,
    binding.runId,
  );
  if (candidates.length === 0) return [];

  const authorized: Array<{
    endpointId: string;
    connectionId: string;
    label: string;
    conversationChatId: string | null;
    userId: string;
  }> = [];

  await prepareTelegramEndpoints(candidates, async (candidate) => {
    try {
      const auth = await resolveTelegramTaskAuthorization(db, {
        companyId: binding.companyId,
        agentId: binding.agentId,
        runId: binding.runId!,
        issueId: binding.issueId!,
        endpointId: candidate.id,
      });
      const current = await telegramBotCatalogIsCurrent(db, {
        id: auth.endpoint.id,
        companyId: auth.endpoint.companyId,
        connectionId: auth.endpoint.connectionId,
      });
      if (!current) {
        await db.transaction((tx) =>
          syncTelegramBotTools(tx, auth.endpoint, auth.userId, true),
        );
      }
      authorized.push({
        endpointId: auth.endpoint.id,
        connectionId: auth.endpoint.connectionId,
        label: auth.endpoint.botUsername
          ? `@${auth.endpoint.botUsername}`
          : auth.endpoint.botDisplayName ?? auth.endpoint.id,
        conversationChatId: auth.conversation?.externalConversationId ?? null,
        userId: auth.userId,
      });
    } catch {
      // Skip endpoints without valid linked requester authority.
    }
  });

  return authorized.map((a) => ({
    id: a.endpointId,
    label: a.label,
    connectionId: a.connectionId,
    metadata: a.conversationChatId ? { chatId: a.conversationChatId } : undefined,
  }));
}

export async function executeTelegramTool(
  db: Db,
  binding: TelegramTaskBinding,
  toolName: string,
  rawArgs: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  invocationId?: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const def = toolMap.get(toolName);
  if (!def) {
    throw badRequest(`Unknown Telegram tool: ${toolName}`);
  }
  const parsed = def.schema.safeParse(rawArgs);
  if (!parsed.success) {
    throw badRequest(
      `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  const args = parsed.data as Record<string, unknown>;
  if (
    typeof args.endpointId === "string" &&
    binding.endpointId &&
    args.endpointId !== binding.endpointId
  ) {
    throw forbidden("Telegram connection selector does not match this task", {
      code: "telegram_endpoint_mismatch",
    });
  }
  const effectiveBinding: TelegramTaskBinding = {
    ...binding,
    endpointId:
      binding.endpointId ||
      (typeof args.endpointId === "string" ? args.endpointId : undefined),
  };

  const authority = await resolveTelegramTaskAuthority(db, effectiveBinding);

  switch (def.name) {
    case "telegram_delivery":
      return executeTelegramDelivery(db, authority, args as { actionId: string });
    case "telegram_chats":
      return executeTelegramChats(
        db,
        authority,
        args as { cursor?: string; limit?: number },
        fetchImpl,
      );
    case "telegram_chat_info":
      return executeTelegramChatInfo(
        db,
        authority,
        args as { chatId: string },
        fetchImpl,
      );
    case "telegram_chat_member":
      return executeTelegramChatMember(
        db,
        authority,
        args as { chatId: string; userId: string },
        fetchImpl,
      );
    case "telegram_chat_admins":
      return executeTelegramChatAdmins(
        db,
        authority,
        args as { chatId: string },
        fetchImpl,
      );
    case "telegram_history":
      return executeTelegramHistory(
        db,
        authority,
        args as {
          chatId: string;
          messageThreadId?: number;
          oldest?: string;
          latest?: string;
          cursor?: string;
          limit?: number;
        },
        fetchImpl,
      );
    case "telegram_search":
      return executeTelegramSearch(
        db,
        authority,
        args as {
          chatIds: string[];
          query?: string;
          fromUserId?: string;
          oldest?: string;
          latest?: string;
          cursor?: string;
          limit?: number;
        },
        fetchImpl,
      );
    case "telegram_file":
      return executeTelegramFile(
        db,
        authority,
        args as { attachmentId: string },
        fetchImpl,
      );
    default:
      return executeTelegramWriteTool(
        db,
        authority,
        effectiveBinding,
        def.name,
        args,
        invocationId,
        fetchImpl,
        signal,
      );
  }
}

export async function executeGovernedTelegramTool(
  db: Db,
  binding: TelegramTaskBinding,
  name: string,
  value: unknown,
) {
  const tool = TELEGRAM_TOOLS.find((t) => t.name === name);
  if (!tool) throw forbidden("Unknown Telegram tool");
  const { endpointId, ...args } = tool.schema.parse(value) as Record<
    string,
    unknown
  >;
  if (endpointId !== undefined) {
    if (binding.endpointId && binding.endpointId !== endpointId) {
      throw forbidden("Telegram connection selector does not match this task");
    }
    binding = { ...binding, endpointId: String(endpointId) };
  }
  const authority = await resolveTelegramTaskAuthority(db, binding);
  binding = { ...binding, endpointId: authority.endpoint.id };
  if (
    binding.workMode &&
    binding.workMode !== "standard" &&
    tool.risk !== "read"
  ) {
    throw forbidden(
      `Telegram writes require standard work mode (current task mode: ${binding.workMode})`,
      {
        code: "telegram_work_mode_forbidden",
        workMode: binding.workMode,
      },
    );
  }
  const { createToolGatewayService } = await import("../tool-gateway.js");
  const gateway = createToolGatewayService(db);
  const session = await gateway.createSession(binding);
  const assigned = await telegramAssignedResource(db, binding);
  const gatewayToolName =
    assigned.length === 1
      ? name
      : `telegram-bot.${authority.endpoint.id}:${name}`;
  return gateway.executeTool({
    sessionToken: session.token,
    timeoutMs: 120_000,
    tool: gatewayToolName,
    parameters: args,
    idempotencyKey:
      typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
  });
}
