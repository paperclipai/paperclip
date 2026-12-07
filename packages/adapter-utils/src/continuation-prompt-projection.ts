import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

export const CONTINUATION_PROMPT_MESSAGE_BODY_TOTAL_CHARS = 12_000;
export const CONTINUATION_PROMPT_COMPLETED_WORK_CHARS = 4_000;

type ContinuationMessage = ExecutionContinuationEnvelope["messages"][number];

function latestUserRequestMessageId(
  messages: ContinuationMessage[] | undefined,
  objectiveSource: ExecutionContinuationEnvelope["objectiveSource"],
): string | null {
  const rows = messages ?? [];
  if (objectiveSource?.kind === "comment") return objectiveSource.id;
  const latest = rows.findLast(
    (row) =>
      row.authorType === "user" &&
      !row.createdByRunId &&
      !row.deleted &&
      row.body.trim().length > 0,
  );
  return latest?.id ?? null;
}

function projectMessagesForPrompt(
  messages: ContinuationMessage[] | undefined,
  protectMessageIds: ReadonlySet<string>,
): ContinuationMessage[] {
  const list = messages ?? [];
  const newestFirst = list
    .map((message, index) => ({ message, index }))
    .sort(
      (left, right) =>
        Date.parse(right.message.updatedAt) -
          Date.parse(left.message.updatedAt) ||
        right.index - left.index,
    )
    .map((row) => row.message);
  const includeBody = new Set<string>();
  let remainingChars = CONTINUATION_PROMPT_MESSAGE_BODY_TOTAL_CHARS;
  for (const message of newestFirst) {
    if (message.deleted) {
      includeBody.add(message.id);
      continue;
    }
    if (protectMessageIds.has(message.id)) {
      includeBody.add(message.id);
      continue;
    }
    const bodyChars = message.body.length;
    if (bodyChars === 0) {
      includeBody.add(message.id);
      continue;
    }
    if (remainingChars >= bodyChars) {
      includeBody.add(message.id);
      remainingChars -= bodyChars;
    }
  }

  return list.map((message) => {
    if (message.deleted || includeBody.has(message.id)) return message;
    return { ...message, body: "", bodyOmitted: true } as ContinuationMessage;
  });
}

export function projectExecutionContinuationForPrompt(
  continuation: ExecutionContinuationEnvelope,
  options: { bodyShownAboveIds?: ReadonlySet<string> } = {},
): ExecutionContinuationEnvelope {
  const latestUserRequestId = latestUserRequestMessageId(
    continuation.messages,
    continuation.objectiveSource,
  );
  const protectMessageIds = new Set<string>(continuation.originCommentIds);
  if (latestUserRequestId) protectMessageIds.add(latestUserRequestId);
  if (options.bodyShownAboveIds) {
    for (const id of options.bodyShownAboveIds) protectMessageIds.add(id);
  }

  const projectWithProtection = (messages: ContinuationMessage[]) =>
    projectMessagesForPrompt(messages, protectMessageIds);

  const completedWorkTruncationNote = "\n[completedWork truncated]";
  const completedWork =
    continuation.completedWork &&
    continuation.completedWork.length > CONTINUATION_PROMPT_COMPLETED_WORK_CHARS
      ? `${continuation.completedWork.slice(
          0,
          CONTINUATION_PROMPT_COMPLETED_WORK_CHARS -
            completedWorkTruncationNote.length,
        )}${completedWorkTruncationNote}`
      : continuation.completedWork;

  return {
    ...continuation,
    messages: projectWithProtection(continuation.messages),
    completedWork,
    ...(continuation.resumeDelta
      ? {
          resumeDelta: {
            ...continuation.resumeDelta,
            messages: projectWithProtection(continuation.resumeDelta.messages),
          },
        }
      : {}),
  };
}