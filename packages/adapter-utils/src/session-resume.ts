import path from "node:path";
import type { AdapterRuntime } from "./types.js";
import { adapterExecutionTargetSessionMatches, type AdapterExecutionTarget } from "./execution-target.js";
import { asString, parseObject } from "./server-utils.js";

export interface SavedSessionResumeDecision {
  sessionId: string | null;
  notice: string | null;
}

export function decideSavedSessionResume(input: {
  runtime: Pick<AdapterRuntime, "sessionId" | "sessionParams">;
  executionCwd: string;
  executionTarget: AdapterExecutionTarget | null | undefined;
  adapterLabel: string;
}): SavedSessionResumeDecision {
  const saved = parseObject(input.runtime.sessionParams);
  const savedSessionId = asString(saved.sessionId, input.runtime.sessionId ?? "");
  if (!savedSessionId) return { sessionId: null, notice: null };

  if (!adapterExecutionTargetSessionMatches(parseObject(saved.remoteExecution), input.executionTarget)) {
    return {
      sessionId: null,
      notice:
        `[paperclip] ${input.adapterLabel} session "${savedSessionId}" does not match the current execution target ` +
        `and will not be resumed in "${input.executionCwd}". Starting a fresh session.\n`,
    };
  }
  const savedCwd = asString(saved.cwd, "");
  if (savedCwd.length > 0 && path.resolve(savedCwd) !== path.resolve(input.executionCwd)) {
    return {
      sessionId: null,
      notice:
        `[paperclip] ${input.adapterLabel} session "${savedSessionId}" was saved for cwd "${savedCwd}" ` +
        `and will not be resumed in "${input.executionCwd}".\n`,
    };
  }
  return { sessionId: savedSessionId, notice: null };
}
