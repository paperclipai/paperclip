import { describe, expect, it } from "vitest";
import { cancellationResultJson, canContinueCancelledRun, controllerLeaseLossCancellation, isUnexpectedRunCancellation,
  readControllerLeaseLossCause, readRunCancellation, requestedRunCancellation } from "./run-cancellation.js";
import { currentControllerBootId } from "./controller-process-identity.js";

describe("cancellation provenance", () => {
  const run = { status: "cancelled", runtimeMode: "legacy" as const, startedAt: new Date(0), finishedAt: new Date(1),
    error: "Cancelled", errorCode: "cancelled", resultJson: null, controllerBootId: null };
  it("preserves operator intent over adapter completion metadata", () => {
    const cancellation = requestedRunCancellation({ cancelledByUserId: "board", cancelledByActorType: "user" }, "Stop");
    const resultJson = cancellationResultJson({ ...run, resultJson: { cancellation } }, "cancelled", { status: "cancelled" });
    expect(resultJson?.cancellation).toEqual(cancellation);
    expect(isUnexpectedRunCancellation({ ...run, resultJson })).toBe(false);
    expect(canContinueCancelledRun({ ...run, resultJson })).toBe(false);
  });
  it("records queue interruption and shutdown as expected system actions", () => {
    expect(requestedRunCancellation({ queuedCommentInterruptQueueId: "queue", cancelledByUserId: "board" }, "Send messages"))
      .toMatchObject({ source: "queued_message", expected: true, initiator: { type: "user", id: "board" } });
    expect(cancellationResultJson(run, "interrupted", {}, "server_shutdown_interrupted")?.cancellation)
      .toMatchObject({ source: "shutdown", expected: true });
    expect(requestedRunCancellation({ queuedCommentInterruptQueueId: "queue", interruptedByActorType: "user", interruptedByActorId: "board" }, "Send messages"))
      .toMatchObject({ source: "queued_message", initiator: { type: "user", id: "board" } });
  });
  it.each([
    { runtimeMode: "legacy", source: "dependency_gate" },
    { runtimeMode: "legacy", source: "stale_queued_run_gate" },
    { runtimeMode: "native", source: "stale_queued_run_gate" },
  ] as const)("records an unstarted $runtimeMode $source dependency cancellation without authorizing a continuation", ({ runtimeMode, source }) => {
    const queued = { ...run, runtimeMode, startedAt: null };
    const resultJson = cancellationResultJson(queued, "cancelled", {
      stopReason: "issue_dependencies_blocked", timeoutSource: source,
    }, "issue_dependencies_blocked");
    expect(resultJson?.cancellation).toMatchObject({ source: "control_plane", expected: true });
    expect(canContinueCancelledRun({ ...queued, resultJson })).toBe(false);
    expect(cancellationResultJson(run, "cancelled", {}, "issue_dependencies_blocked")?.cancellation)
      .toMatchObject({ expected: false });
  });
  it("attributes a host lease loss instead of reporting an unknown stop", () => {
    const resultJson = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_deadline") });
    const cancellation = readRunCancellation(resultJson);
    expect(cancellation).toMatchObject({ source: "controller_lease", expected: false, initiator: { type: "system" } });
    expect(readControllerLeaseLossCause(cancellation!)).toBe("renewal_deadline");
    expect(isUnexpectedRunCancellation({ ...run, resultJson })).toBe(true);
    expect(canContinueCancelledRun({ ...run, resultJson: { ...resultJson,
      acpToolInventoryComplete: true, acpPendingToolCount: 0 } })).toBe(false);
    expect(readControllerLeaseLossCause({ ...cancellation!, reason: "Legacy controller lease lost (forged)" })).toBeNull();
  });
  it("keeps a recorded stop request over a later lease loss", () => {
    const requested = requestedRunCancellation({}, "Stop");
    const resultJson = cancellationResultJson({ ...run, resultJson: { cancellation: requested } }, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_rejected") });
    expect(resultJson?.cancellation).toEqual(requested);
  });
  it("requires positive provider evidence and a complete empty tool inventory for saved input", () => {
    const resultJson = cancellationResultJson(run, "cancelled", { status: "cancelled", acpToolInventoryComplete: true, acpPendingToolCount: 0 });
    expect(resultJson?.cancellation).toMatchObject({ source: "provider", expected: false });
    expect(canContinueCancelledRun({ ...run, resultJson })).toBe(true);
    expect(canContinueCancelledRun({ ...run, resultJson: { ...resultJson, acpPendingToolCount: 1 } })).toBe(false);
    expect(canContinueCancelledRun({ ...run, resultJson: { ...resultJson, acpToolInventoryComplete: false } })).toBe(false);
    expect(canContinueCancelledRun({ ...run, resultJson: {} })).toBe(false);
    expect(isUnexpectedRunCancellation(run)).toBe(true);
    expect(isUnexpectedRunCancellation({ ...run, resultJson: {
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    } })).toBe(false);
  });
  it("continues this boot's own controller-lease loss but holds an earlier boot's", () => {
    const resultJson = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_deadline"),
      acpToolInventoryComplete: true, acpPendingToolCount: 0 });
    // The watchdog of this very boot aborted the run while it still held the
    // lease, so the stop is a stalled renewal, not an ownership change.
    expect(canContinueCancelledRun({ ...run, controllerBootId: currentControllerBootId(), resultJson })).toBe(true);
    // A loss recorded by another boot is unprovable here: keep the hold.
    expect(canContinueCancelledRun({ ...run, controllerBootId: "00000000-0000-4000-8000-000000000000", resultJson })).toBe(false);
    expect(canContinueCancelledRun({ ...run, controllerBootId: null, resultJson })).toBe(false);
    // A rejected renewal already proved another owner held the lease.
    const rejected = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_rejected"),
      acpToolInventoryComplete: true, acpPendingToolCount: 0 });
    expect(canContinueCancelledRun({ ...run, controllerBootId: currentControllerBootId(), resultJson: rejected })).toBe(false);
  });
  it("continues a same-boot gateway lease loss only with positive termination evidence", () => {
    const resultJson = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_deadline"),
      errorCode: "openclaw_gateway_request_failed" });
    const gatewayRun = { ...run, errorCode: "openclaw_gateway_request_failed",
      controllerBootId: currentControllerBootId(),
      runnerProfileJson: { adapterDispatch: { adapterType: "openclaw_gateway" } } };
    // Adapter type plus same-boot proves nothing: a mid-flight kill leaves no
    // termination receipt, so the reconciliation hold stays (also for rows
    // written before receipts existed).
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson })).toBe(false);
    // Explicit pending inventory is authoritative even for gateway rows.
    expect(canContinueCancelledRun({ ...gatewayRun,
      resultJson: { ...resultJson, acpPendingToolCount: 1,
        acpToolInventoryComplete: false } })).toBe(false);
    // A settled receipt with a terminal gateway status is positive evidence.
    const settled = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_deadline"),
      errorCode: "openclaw_gateway_request_failed",
      gatewayExecution: { boundary: "settled", status: "ok", settledAt: new Date().toISOString() } });
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: settled })).toBe(true);
    // A pre-dispatch receipt attests the agent request never crossed the wire.
    const preDispatch = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_deadline"),
      errorCode: "openclaw_gateway_request_failed",
      gatewayExecution: { boundary: "pre_dispatch" } });
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: preDispatch })).toBe(true);
    // Non-terminal or malformed receipts fail closed.
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: { ...resultJson,
      gatewayExecution: { boundary: "settled", status: "timeout" } } })).toBe(false);
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: { ...resultJson,
      gatewayExecution: { boundary: "request_sent" } } })).toBe(false);
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: { ...resultJson,
      gatewayExecution: "settled" } })).toBe(false);
    // Pending inventory holds even alongside a settled receipt.
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: { ...settled,
      acpPendingToolCount: 2, acpToolInventoryComplete: false } })).toBe(false);
    // A rejected renewal remains non-retryable for gateway runs too.
    const rejected = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_rejected"),
      gatewayExecution: { boundary: "settled", status: "ok", settledAt: new Date().toISOString() } });
    expect(canContinueCancelledRun({ ...gatewayRun, resultJson: rejected })).toBe(false);
    // Other adapters without positive tool inventory evidence stay held.
    expect(canContinueCancelledRun({ ...run, controllerBootId: currentControllerBootId(), resultJson })).toBe(false);
    expect(canContinueCancelledRun({ ...gatewayRun,
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
      resultJson: settled })).toBe(false);
  });

  it("still continues a gateway same-boot lease loss with a complete empty inventory", () => {
    const resultJson = cancellationResultJson(run, "cancelled", {
      cancellation: controllerLeaseLossCancellation("renewal_deadline"),
      acpToolInventoryComplete: true, acpPendingToolCount: 0 });
    expect(canContinueCancelledRun({ ...run, controllerBootId: currentControllerBootId(),
      runnerProfileJson: { adapterDispatch: { adapterType: "openclaw_gateway" } },
      resultJson })).toBe(true);
  });
});
