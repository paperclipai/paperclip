import { randomUUID } from "node:crypto";

import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { publishPluginDomainEvent } from "../activity-log.js";
import type { NativeRunStoreBinding } from "./native-run-coordinator-store.js";

const APPROVAL_REQUEST_KINDS = new Set(["command_approval", "file_approval", "permission_approval"]);
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const PROMPT_LIMIT = 1000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function publishNativePermissionRequested(input: {
  binding: Pick<NativeRunStoreBinding, "companyId" | "issueId" | "runId" | "agentId">;
  event: PrpEvent;
}): void {
  if (input.event.eventType !== "runtime_request.created" || input.event.runId !== input.binding.runId) return;
  const request = record(record(input.event.payload)?.request);
  if (
    !request
    || request.status !== "pending"
    || typeof request.requestId !== "string"
    || !REQUEST_ID_PATTERN.test(request.requestId)
    || (request.type !== "permission" && !APPROVAL_REQUEST_KINDS.has(String(request.requestKind)))
  ) return;
  const origin = record(request.origin);
  publishPluginDomainEvent({
    eventId: randomUUID(),
    eventType: "agent.run.permission_requested",
    occurredAt: new Date().toISOString(),
    actorId: input.binding.agentId,
    actorType: "agent",
    entityId: input.binding.runId,
    entityType: "heartbeat_run",
    companyId: input.binding.companyId,
    payload: {
      companyId: input.binding.companyId,
      agentId: input.binding.agentId,
      runId: input.binding.runId,
      issueId: nonEmptyString(input.binding.issueId),
      requestId: request.requestId,
      requestKind: nonEmptyString(request.requestKind),
      prompt: typeof request.prompt === "string" ? request.prompt.slice(0, PROMPT_LIMIT) : "",
      provider: nonEmptyString(origin?.provider) ?? nonEmptyString(origin?.adapter),
    },
  });
}
