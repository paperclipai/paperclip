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
