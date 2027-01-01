import { describe, expect, it, vi } from "vitest";

const runsThatUsedGoogleWorkspace = vi.hoisted(() => vi.fn(async () => new Set<string>()));
vi.mock("./tool-access/connections/google-content-retention.js", () => ({ runsThatUsedGoogleWorkspace }));

import {
  assertSupportSessionMayMintCredentials,
  assertSupportSessionMayReadRun,
  assertSupportSessionMayUseConnections,
  isCloudSupportSession,
  SUPPORT_SESSION_GOOGLE_DATA_CODE,
  withoutAgentErrorForSupportSession,
  withoutGoogleActiveRunsForSupportSession,
  withoutGoogleActivityDetailsForSupportSession,
  withoutGoogleOperationsForSupportSession,
  withoutGoogleRowsForSupportSession,
  withoutGoogleRunContentForSupportSession,
  withoutSavedRunTextForSupportSession,
  withoutGoalTextForSupportSession,
  withoutNestedRunText,
  withoutGoogleToolRowsForSupportSession,
  withoutHandoffTextForSupportSession,
  withoutLeaseErrorForSupportSession,
  withoutRecoveryTextForSupportSession,
} from "./cloud-support-session.js";
import type { Db } from "@paperclipai/db";

const support = { type: "board", source: "cloud_tenant", supportSession: true };
const owner = { type: "board", source: "cloud_tenant" };

/** A select chain that answers with the given Google connection ids. */
function fakeDb(googleIds: string[]) {
  const select = vi.fn(() => ({ from: () => ({ where: async () => googleIds.map((id) => ({ id })) }) }));
  return { db: { select } as unknown as Pick<Db, "select">, select };
}

describe("cloud support session", () => {
  it("is only a cloud tenant board actor that Cloud marked", () => {
    expect(isCloudSupportSession(support)).toBe(true);
    expect(isCloudSupportSession(owner)).toBe(false);
    expect(isCloudSupportSession({ ...support, source: "session" })).toBe(false);
    expect(isCloudSupportSession({ ...support, type: "agent" })).toBe(false);
    expect(isCloudSupportSession(undefined)).toBe(false);
  });

  it("refuses Google Workspace apps and connections, and nothing else", async () => {
    const { db, select } = fakeDb(["google-connection"]);
    await expect(assertSupportSessionMayUseConnections(db, support, "company", [{ provider: "gmail" }]))
      .rejects.toMatchObject({ status: 403, details: { code: SUPPORT_SESSION_GOOGLE_DATA_CODE } });
    await expect(assertSupportSessionMayUseConnections(db, support, "company", [{ connectionId: "google-connection" }]))
      .rejects.toMatchObject({ status: 403 });
    await expect(assertSupportSessionMayUseConnections(fakeDb([]).db, support, "company", [{ connectionId: "github-connection", provider: "github" }]))
      .resolves.toBeUndefined();
    select.mockClear();
    await expect(assertSupportSessionMayUseConnections(db, owner, "company", [{ connectionId: "google-connection", provider: "gmail" }]))
      .resolves.toBeUndefined();
    expect(select).not.toHaveBeenCalled();
  });

  it("drops Google rows from lists for a support session only", async () => {
    const rows = [{ connectionId: "google-connection" }, { connectionId: "github-connection" }, { connectionId: null }];
    const { db } = fakeDb(["google-connection"]);
    expect(await withoutGoogleRowsForSupportSession(db, support, "company", rows, (row) => row.connectionId))
      .toEqual([{ connectionId: "github-connection" }, { connectionId: null }]);
    expect(await withoutGoogleRowsForSupportSession(db, owner, "company", rows, (row) => row.connectionId)).toBe(rows);
  });

  it("refuses the content of a run that used Google Workspace", async () => {
    const { db } = fakeDb([]);
    runsThatUsedGoogleWorkspace.mockResolvedValueOnce(new Set(["run-google"]));
    await expect(assertSupportSessionMayReadRun(db, support, { id: "run-google", companyId: "company" }))
      .rejects.toMatchObject({ status: 403, details: { code: SUPPORT_SESSION_GOOGLE_DATA_CODE } });
    runsThatUsedGoogleWorkspace.mockResolvedValueOnce(new Set());
    await expect(assertSupportSessionMayReadRun(db, support, { id: "run-plain", companyId: "company" })).resolves.toBeUndefined();
    runsThatUsedGoogleWorkspace.mockClear();
    await expect(assertSupportSessionMayReadRun(db, owner, { id: "run-google", companyId: "company" })).resolves.toBeUndefined();
    expect(runsThatUsedGoogleWorkspace).not.toHaveBeenCalled();
  });

  it("looks nothing up for an ordinary session, and returns its rows as they are", async () => {
    const { db, select } = fakeDb([]);
    const rows = [{ id: "run-google", runId: "run-google", actorType: "agent", entityId: "task", action: "read", details: {}, errorReason: "text", heartbeatRunId: "run-google", metadata: null,
      activeRun: { id: "run-google" } }];
    runsThatUsedGoogleWorkspace.mockClear();
    expect(await withoutGoogleRunContentForSupportSession(db, owner, "company", rows, (row) => row.runId)).toBe(rows);
    expect(await withoutGoogleActiveRunsForSupportSession(db, owner, "company", rows)).toBe(rows);
    expect(withoutAgentErrorForSupportSession(owner, rows[0]!)).toBe(rows[0]);
    expect(withoutSavedRunTextForSupportSession(owner, rows[0]!)).toBe(rows[0]);
    const action = { nextAction: "Retry", resolutionNote: null, evidence: { runId: "run" } };
    const goal = { goal: { objective: "Ship", lastReason: null } };
    const states = new Map([["task", { detectedProgressSummary: "Half done" }]]);
    const lease = { failureReason: "Timed out" };
    expect(withoutRecoveryTextForSupportSession(owner, action)).toBe(action);
    expect(withoutGoalTextForSupportSession(owner, goal)).toBe(goal);
    expect(withoutHandoffTextForSupportSession(owner, states)).toBe(states);
    expect(withoutLeaseErrorForSupportSession(owner, lease)).toBe(lease);
    expect(await withoutGoogleToolRowsForSupportSession(db, owner, "company", rows)).toBe(rows);
    expect(await withoutGoogleOperationsForSupportSession(db, owner, "company", rows)).toBe(rows);
    expect(await withoutGoogleActivityDetailsForSupportSession(db, owner, "company", rows)).toBe(rows);
    expect(select).not.toHaveBeenCalled();
    expect(runsThatUsedGoogleWorkspace).not.toHaveBeenCalled();
  });

  it("refuses credential minting to a support session only", () => {
    expect(() => assertSupportSessionMayMintCredentials(support))
      .toThrow(expect.objectContaining({ status: 403, details: { code: "support_session_credentials_restricted" } }));
    expect(() => assertSupportSessionMayMintCredentials(owner)).not.toThrow();
  });
});

describe("the filter over every answer to a support session", () => {
  const support = { type: "board", source: "cloud_tenant", supportSession: true, companyIds: [] as string[] };
  const text = "Reply to the bank";
  const answer = { tasks: [{ waitsOn: [{ recovery: { cause: "stranded", nextAction: text, resolutionNote: text, evidence: { summary: text } } }] }],
    blocker: { cause: "failed", nextAction: text, runError: text }, execution: { phase: "failed", nextAction: text },
    goal: { objective: text, lastReason: text, status: "active" }, session: { id: "s", goalJson: { objective: text }, lastError: text },
    test: { outputSnapshot: text, outputBody: text, error: text, status: "succeeded" },
    agent: { adapterType: "process", errorReason: text }, handoff: { detectedProgressSummary: text },
    run: { id: "run", status: "failed", resultJson: { summary: text }, stdoutExcerpt: text, error: text } };
  const noLookup = { select: () => { throw new Error("looked up"); } } as never;

  it("hides known run text at any depth and keeps the rest", async () => {
    const shown = await withoutNestedRunText(noLookup, support, answer) as typeof answer;
    expect(JSON.stringify(shown)).not.toContain(text);
    expect([shown.run.status, shown.goal.status, shown.blocker.cause]).toEqual(["failed", "active", "failed"]);
    expect(JSON.stringify(answer)).toContain(text);
  });

  it("leaves a person's own record alone, and every answer to another session", async () => {
    const record = { fields: { nextAction: "Call the customer", objective: "Grow" } };
    expect(await withoutNestedRunText(noLookup, support, record)).toEqual(record);
    expect(await withoutNestedRunText(noLookup, { ...support, supportSession: false }, answer)).toBe(answer);
  });
});
