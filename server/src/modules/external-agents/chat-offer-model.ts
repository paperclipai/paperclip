import { isDeepStrictEqual } from "node:util";
import { parseObject } from "../../adapters/utils.js";
import {
  buildNativeModelEnvelope,
  NATIVE_EXECUTION_INPUT_SCHEMA_V6,
  NATIVE_MODEL_ENVELOPE_SCHEMA,
  parseNativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";

export function readAdmittedChatOffer(
  projection: Record<string, unknown>,
  runnerProfile: Record<string, unknown> | null | undefined,
  provider: "openai_dot" | "grok_bot",
) {
  if (typeof projection.text !== "string") return;
  let execution: ReturnType<typeof parseNativeExecutionInput>;
  let admitted: Record<string, unknown>;
  try {
    execution = parseNativeExecutionInput(runnerProfile?.nativeExecutionInput);
    admitted = parseObject(JSON.parse(projection.text));
  } catch {
    return;
  }
  if (execution.schema !== NATIVE_EXECUTION_INPUT_SCHEMA_V6 || execution.provider.kind !== provider ||
    execution.completionSources) return;

  const model = buildNativeModelEnvelope(execution);
  const admittedTask = parseObject(admitted.task);
  const admittedPrompt = admittedTask.prompt;
  if (model.schema !== NATIVE_MODEL_ENVELOPE_SCHEMA || typeof admittedPrompt !== "string" ||
    !isDeepStrictEqual({ ...admitted, task: { ...admittedTask, prompt: model.task.prompt } }, model)) return;

  const { revision, criteria } = model.completionContract;
  const criterionIds = criteria.map(criterion => criterion.id);
  if (!criterionIds.length || !isDeepStrictEqual(projection.completionContract, { revision, criterionIds })) return;
  return { execution, model, admittedPrompt, revision, criterionIds };
}

const RUNNER_REDACTION = "[REDACTED]";

/** True when the Runner could have produced this line by masking parts of the original. */
function isMaskedLine(admitted: string, original: string) {
  const kept = admitted.split(RUNNER_REDACTION);
  if (kept.length < 2) return false;
  const first = kept[0]!, last = kept[kept.length - 1]!;
  if (!original.startsWith(first)) return false;
  let from = first.length;
  for (const text of kept.slice(1, -1)) {
    const at = original.indexOf(text, from);
    if (at < 0) return false;
    from = at + text.length;
  }
  return original.length - last.length >= from && original.endsWith(last);
}

/**
 * Replace the task note in the prompt the Runner admitted. The Runner may put a
 * handoff before the prompt, and it masks credential examples, such as the sample
 * Authorization header in the chat connector guides. Every other line must match.
 * The result keeps the Runner's masked text and never restores the original.
 * Pass maskNote when the note itself has a known credential example. The admitted
 * note must then be unchanged or equal its masked form, and the replacement gets the same mask.
 */
export function replaceAdmittedPromptNote(input: {
  admittedPrompt: string; prompt: string; noteStart: number; noteEnd: number; note: string;
  maskNote?: (text: string) => string;
}) {
  const { admittedPrompt, prompt, noteStart, noteEnd, note, maskNote } = input;
  if (admittedPrompt.endsWith(prompt)) {
    const handoff = admittedPrompt.slice(0, admittedPrompt.length - prompt.length);
    if (handoff && !handoff.endsWith("\n\n")) return undefined;
    return handoff + prompt.slice(0, noteStart) + note + prompt.slice(noteEnd);
  }
  if ((noteStart > 0 && prompt[noteStart - 1] !== "\n") || (noteEnd < prompt.length && prompt[noteEnd] !== "\n")) return undefined;
  const original = prompt.split("\n");
  const admitted = admittedPrompt.split("\n");
  const handoffLines = admitted.length - original.length;
  if (handoffLines < 0 || (handoffLines > 0 && (handoffLines < 2 || admitted[handoffLines - 1] !== ""))) return undefined;
  const noteLine = prompt.slice(0, noteStart).split("\n").length - 1;
  const afterNote = noteLine + prompt.slice(noteStart, noteEnd).split("\n").length;
  const originalNote = prompt.slice(noteStart, noteEnd);
  const admittedNote = admitted.slice(handoffLines + noteLine, handoffLines + afterNote).join("\n");
  const noteMasked = admittedNote !== originalNote;
  // The replacement note has not been through the Runner, so an unknown mask keeps the full offer.
  if (noteMasked && admittedNote !== maskNote?.(originalNote)) return undefined;
  for (const [index, line] of original.entries()) {
    if (index >= noteLine && index < afterNote) continue;
    const actual = admitted[handoffLines + index]!;
    if (actual !== line && !isMaskedLine(actual, line)) return undefined;
  }
  return [...admitted.slice(0, handoffLines + noteLine), noteMasked ? maskNote!(note) : note, ...admitted.slice(handoffLines + afterNote)].join("\n");
}
