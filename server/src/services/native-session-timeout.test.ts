import { describe, expect, it } from "vitest";
import { classifyContinuationFailure } from "./recovery/service.js";
import { nativeSessionFailureDisposition, nativeSessionFailureSourceCode } from "./native-runtime/native-session-executor.js";

describe("a native turn that reaches the operator timeout", () => {
  it("ends the run with its own code and does not resume or replace it", () => {
    const typed = Object.assign(new Error("native session timed out after 7200000ms"), {
      code: "native_session_timed_out",
    });
    for (const failure of [typed, new Error("native session timed out after 120000ms")]) {
      const code = nativeSessionFailureSourceCode(failure);
      expect(code).toBe("native_session_timed_out");
      expect(nativeSessionFailureDisposition(1, new Date(0), code)).toEqual({
        phase: "terminal_failure", failureCode: "native_session_timed_out", nextAttemptAt: null,
      });
      expect(classifyContinuationFailure({ errorCode: code, resultJson: null } as never))
        .toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
    }
  });

  it("keeps other interruptions retryable", () => {
    const code = nativeSessionFailureSourceCode(new Error("native session interrupted"));
    expect(code).toBe("native_session_interrupted");
    expect(nativeSessionFailureDisposition(1, new Date(0), code).phase).toBe("retryable_failure");
  });
});
