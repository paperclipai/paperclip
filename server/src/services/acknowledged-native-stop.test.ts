import { expect, it } from "vitest";
import { hasRecordedUserStopRequest, isAcknowledgedNativeReassignmentStop, isAcknowledgedNativeStop } from "./acknowledged-native-stop.js";
const run = { id: "run", companyId: "company", nativeIssueId: "issue", status: "cancelled", resultJson: {
  cancelledByActorType: "user", cancelledByUserId: "board", nativeCancellation: {
    schema: "paperclip.native-cancellation.v1", runId: "run", companyId: "company", issueId: "issue",
    scope: "run", reasonCode: "cancellation_run_only", dispatchState: "acknowledged", dispatched: true,
    intentAuditId: "intent", acknowledgementAuditId: "ack",
  },
} };
it("recognizes the native receipt used by the Stop button", () => {
  expect(isAcknowledgedNativeStop(run)).toBe(true);
});
it.each([{ runId: "other" }, { companyId: "other" }, { issueId: "other" }, { dispatchState: "pending" }, { dispatched: false },
  { scope: "subtree" }, { acknowledgementAuditId: undefined }])("refuses unrelated or incomplete receipts %j", change => {
  expect(isAcknowledgedNativeStop({ ...run, resultJson: { ...run.resultJson,
    nativeCancellation: { ...run.resultJson.nativeCancellation, ...change } } })).toBe(false);
});

it("recognizes an audited handoff without granting operator Stop semantics", () => {
  const handoff = { ...run, resultJson: { reassignmentStopRequested: true, nativeCancellation: run.resultJson.nativeCancellation } };
  expect(isAcknowledgedNativeReassignmentStop(handoff)).toBe(true);
  expect(isAcknowledgedNativeStop(handoff)).toBe(false);
  expect(isAcknowledgedNativeReassignmentStop({ ...handoff, status: "running" })).toBe(false);
  expect(isAcknowledgedNativeReassignmentStop(run)).toBe(false);
});
it.each([{ runId: "other" }, { companyId: "other" }, { issueId: "other" }, { dispatchState: "pending" }, { dispatched: false },
  { scope: "subtree" }, { acknowledgementAuditId: undefined }])("requires an audited handoff receipt %j", change => {
  expect(isAcknowledgedNativeReassignmentStop({ ...run, resultJson: { reassignmentStopRequested: true,
    nativeCancellation: { ...run.resultJson.nativeCancellation, ...change } } })).toBe(false);
});

const agentStop = { cancelledByActorType: "agent", cancelledByAgentId: "manager", agentStopRequested: true };
it("recognizes a Stop by an authorized agent", () => {
  expect(isAcknowledgedNativeStop({ ...run, resultJson: { ...agentStop, nativeCancellation: run.resultJson.nativeCancellation } })).toBe(true);
  expect(hasRecordedUserStopRequest({ resultJson: { ...agentStop, executionCancellation: { state: "requested" } } })).toBe(true);
});
it.each([{ agentStopRequested: undefined }, { agentStopRequested: "true" }, { cancelledByAgentId: undefined }, { cancelledByAgentId: "" }])(
  "does not treat a conditional agent cancellation as a Stop %j", change => {
    expect(isAcknowledgedNativeStop({ ...run, resultJson: { ...agentStop, ...change,
      nativeCancellation: run.resultJson.nativeCancellation } })).toBe(false);
    expect(hasRecordedUserStopRequest({ resultJson: { ...agentStop, ...change, executionCancellation: { state: "requested" } } })).toBe(false);
  });
