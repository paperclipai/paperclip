import { describe, expect, it } from "vitest";
import { HOST_CALL_REFUSAL_REASONS, hostCallRefusalErrorData, readHostCallRefusalReason } from "../src/host-call-refusal.js";
import { JsonRpcCallError } from "../src/protocol.js";

const refusal = (reason: unknown) => Object.assign(new Error("Core wording stays in the message"), { hostCallRefusalReason: reason });

describe("host call refusal reasons", () => {
  it("carries only the closed reason in the RPC error data and reads it back through causes", () => {
    const data = hostCallRefusalErrorData(refusal("git_authorization_required"));
    expect(data).toEqual({ schema: "paperclip/host-call-refusal/v1", reason: "git_authorization_required" });
    const callError = new JsonRpcCallError({ code: -32603, message: "Authorize this project's GitHub connection", data });
    expect(readHostCallRefusalReason(callError)).toBe("git_authorization_required");
    expect(readHostCallRefusalReason(new Error("wrapped", { cause: new Error("again", { cause: callError }) })))
      .toBe("git_authorization_required");
    expect(HOST_CALL_REFUSAL_REASONS).toEqual(["git_authorization_required"]);
  });

  it("sends nothing for an ordinary error or an unknown reason, and reads nothing from other data", () => {
    expect(hostCallRefusalErrorData(new Error("database unavailable"))).toBeUndefined();
    expect(hostCallRefusalErrorData(refusal("provider text"))).toBeUndefined();
    expect(hostCallRefusalErrorData(Object.create({ hostCallRefusalReason: "git_authorization_required" }))).toBeUndefined();
    expect(readHostCallRefusalReason(new JsonRpcCallError({ code: -32603, message: "failed" }))).toBeNull();
    expect(readHostCallRefusalReason(new JsonRpcCallError({ code: -32603, message: "failed",
      data: { schema: "paperclip/host-call-refusal/v1", reason: "storage_pending" } }))).toBeNull();
    expect(readHostCallRefusalReason(new JsonRpcCallError({ code: -32603, message: "failed",
      data: { schema: "paperclip/workspace-operation-error/v1", reason: "git_authorization_required" } }))).toBeNull();
  });
});
