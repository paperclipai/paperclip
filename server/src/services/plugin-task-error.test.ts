import { describe, expect, it } from "vitest";
import { JSONRPC_ERROR_CODES, JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import {
  classifyPluginTaskRpcError,
  DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE,
  PluginTaskHostError,
  pluginTaskOperationFailureMessage,
  readPluginRpcErrorCodeName,
} from "./plugin-task-error.js";
import { PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";

describe("pluginTaskOperationFailureMessage", () => {
  it("returns the runner revision mismatch message instead of the generic unavailable message", () => {
    const expected =
      "The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically.";

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "describe", errorCode: "runner_revision_mismatch", rpcErrorCode: "worker_error", retryable: true },
        "runner_revision_mismatch",
        null,
      ),
    ).toBe(expected);

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", errorCode: "runner_revision_mismatch" },
        null,
        null,
      ),
    ).toBe(expected);
  });

  it("keeps the default unavailable message and non-retryable / workspace failure messages for other failures", () => {
    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", rpcErrorCode: "timeout", cause: "rpc_timeout", retryable: true },
        null,
        null,
      ),
    ).toBe(DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE);

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", rpcErrorCode: "capability_denied", cause: "capability_denied", retryable: false },
        null,
        null,
      ),
    ).toContain("automatic retry is disabled");

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", rpcErrorCode: "worker_error", workspaceFailureReason: "storage_grant_unavailable", retryable: false },
        null,
        "storage_grant_unavailable",
      ),
    ).toBe("Project storage access is unavailable or out of date; reconcile the project's storage before retrying");
  });
});

describe("readPluginRpcErrorCodeName and classifyPluginTaskRpcError", () => {
  it("extracts and classifies typed host and worker unavailability errors", () => {
    const workerUnavailable = new PluginWorkerUnavailableError({
      pluginId: "plugin-1",
      workerStatus: "stopped",
      message: "Cannot call \"environmentTask\" — worker is stopped",
    });
    expect(readPluginRpcErrorCodeName(workerUnavailable)).toBe("worker_unavailable");
    expect(classifyPluginTaskRpcError(workerUnavailable, "worker_unavailable", null, null)).toEqual({
      cause: "worker_unavailable",
      retryable: true,
    });

    const wrappedUnavailable = new Error("wrapped", { cause: workerUnavailable });
    expect(readPluginRpcErrorCodeName(wrappedUnavailable)).toBe("worker_unavailable");

    const hostWorkerChanged = new PluginTaskHostError("worker_unavailable", "Plugin worker changed during task preparation");
    expect(readPluginRpcErrorCodeName(hostWorkerChanged)).toBe("worker_unavailable");
    expect(classifyPluginTaskRpcError(hostWorkerChanged, "worker_unavailable", null, null)).toEqual({
      cause: "worker_unavailable",
      retryable: true,
    });

    const hostTransportUnavailable = new PluginTaskHostError("transport_unavailable", "Plugin task transport unavailable");
    expect(readPluginRpcErrorCodeName(hostTransportUnavailable)).toBe("worker_unavailable");
    expect(classifyPluginTaskRpcError(hostTransportUnavailable, "worker_unavailable", null, null)).toEqual({
      cause: "upstream_transport_error",
      retryable: true,
    });

    const hostReplacementUnavailable = new PluginTaskHostError("replacement_unavailable", "Plugin replacement task unavailable");
    expect(readPluginRpcErrorCodeName(hostReplacementUnavailable)).toBe("unknown");
    expect(classifyPluginTaskRpcError(hostReplacementUnavailable, "unknown", null, null)).toEqual({
      cause: "worker_exception",
      retryable: true,
    });
  });

  it("extracts and classifies external timeout, closed-context, and IPC send failures", () => {
    for (const timeoutError of [
      new Error("native_execution_startup_expired"),
      new Error("Task asset preparation timed out"),
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    ]) {
      const code = readPluginRpcErrorCodeName(timeoutError);
      expect(code).toBe("timeout");
      expect(classifyPluginTaskRpcError(timeoutError, code, null, null)).toEqual({
        cause: "rpc_timeout",
        retryable: true,
      });
    }

    for (const closedOrWorkerError of [
      new Error("native_execution_startup_completed"),
      new Error("Plugin is held for idle sleep"),
      new Error("Plugin startup group is retiring"),
      new Error("Provider inspection concurrency limit reached"),
    ]) {
      const code = readPluginRpcErrorCodeName(closedOrWorkerError);
      expect(code).toBe("worker_unavailable");
      expect(classifyPluginTaskRpcError(closedOrWorkerError, code, null, null)).toEqual({
        cause: "worker_unavailable",
        retryable: true,
      });
    }

    const sendFailure = new Error('Failed to send "environmentTask" to worker: write EPIPE');
    expect(readPluginRpcErrorCodeName(sendFailure)).toBe("worker_unavailable");
    expect(classifyPluginTaskRpcError(sendFailure, "worker_unavailable", null, null)).toEqual({
      cause: "upstream_transport_error",
      retryable: true,
    });
  });

  it("does not fabricate retryable classification for unrecognized non-RPC errors", () => {
    for (const unknownHostError of [
      new Error("native_session_lease_lost"),
      new Error("Plugin Runner admission receipt is stale"),
      new DOMException("The operation was aborted", "AbortError"),
    ]) {
      const code = readPluginRpcErrorCodeName(unknownHostError);
      expect(code).toBeNull();
      expect(classifyPluginTaskRpcError(unknownHostError, code, null, null)).toEqual({});
    }
  });

  it("maps standard JSON-RPC codes on JsonRpcCallError deliberately", () => {
    const methodNotFound = new JsonRpcCallError({
      code: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
      message: "Method not found",
    });
    expect(readPluginRpcErrorCodeName(methodNotFound)).toBe("method_not_implemented");
    expect(classifyPluginTaskRpcError(methodNotFound, "method_not_implemented", null, null)).toEqual({
      cause: "method_not_implemented",
      retryable: false,
    });

    for (const invalidCode of [
      JSONRPC_ERROR_CODES.PARSE_ERROR,
      JSONRPC_ERROR_CODES.INVALID_REQUEST,
      JSONRPC_ERROR_CODES.INVALID_PARAMS,
    ]) {
      const err = new JsonRpcCallError({ code: invalidCode, message: "bad jsonrpc request" });
      expect(readPluginRpcErrorCodeName(err)).toBe("unknown");
      expect(classifyPluginTaskRpcError(err, "unknown", null, null)).toEqual({
        cause: "invalid_request",
        retryable: false,
      });
    }

    const internalError = new JsonRpcCallError({
      code: JSONRPC_ERROR_CODES.INTERNAL_ERROR,
      message: "Internal error",
    });
    expect(readPluginRpcErrorCodeName(internalError)).toBe("unknown");
    expect(classifyPluginTaskRpcError(internalError, "unknown", null, null)).toEqual({
      cause: "worker_exception",
      retryable: true,
    });

    const workerError = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "boom",
    });
    expect(readPluginRpcErrorCodeName(workerError)).toBe("worker_error");

    const crossModuleRpcError = Object.assign(new Error("boom"), {
      name: "JsonRpcCallError",
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    });
    expect(readPluginRpcErrorCodeName(crossModuleRpcError)).toBe("worker_error");
  });
});
