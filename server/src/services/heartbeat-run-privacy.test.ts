import type { Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationActor, AuthorizationDecision } from "./authorization.js";
import { canActorReadHeartbeatRun, getHeartbeatRunReadDecisions } from "./heartbeat-run-privacy.js";

const companyId = "00000000-0000-4000-8000-000000000001";
const otherCompanyId = "00000000-0000-4000-8000-000000000002";
const issueId = "00000000-0000-4000-8000-000000000003";

const boardActor = {
  type: "board",
  userId: "user-1",
  source: "cloud_tenant",
} as AuthorizationActor;

const issueRun = {
  companyId,
  scopeKind: "issue" as const,
  issueId,
};

function disconnected(code = "CONNECTION_CLOSED") {
  return new Error("Failed query", {
    cause: Object.assign(new Error(`write ${code}`), { code }),
  });
}

function createFixture(options: {
  rows?: Array<{ id: string }>;
  decideAllowed?: boolean;
  selectFailures?: Error[];
} = {}) {
  let selectAttempts = 0;
  const whereClauses: unknown[] = [];
  const select = vi.fn(() => ({
    from: () => ({
      where: (clause: unknown) => {
        whereClauses.push(clause);
        const attempt = selectAttempts++;
        const result = Promise.resolve().then(() => {
          const failure = options.selectFailures?.[attempt];
          if (failure) throw failure;
          return options.rows ?? [{ id: issueId }];
        });
        return { then: result.then.bind(result) };
      },
    }),
  }));

  const decide = vi.fn(async () => ({
    allowed: options.decideAllowed ?? true,
  }) as AuthorizationDecision);

  return {
    db: { select } as unknown as Db,
    access: { decide },
    select,
    decide,
    whereClauses,
  };
}

describe("canActorReadHeartbeatRun verifiedCompanyScopeReadId SQL pushdown", () => {
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeEach(() => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  });

  afterEach(() => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
  });

  it("evaluates readable issue in a single SQL pushdown query with 0 access.decide calls for eligible board actors", async () => {
    const test = createFixture({ rows: [{ id: issueId }] });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, boardActor, issueRun, {
      verifiedCompanyScopeReadId: companyId,
    });

    expect(allowed).toBe(true);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).not.toHaveBeenCalled();
  });

  it("fails closed (false) in 1 query when issue is missing or filtered out by privacy SQL condition", async () => {
    const test = createFixture({ rows: [] });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, boardActor, issueRun, {
      verifiedCompanyScopeReadId: companyId,
    });

    expect(allowed).toBe(false);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).not.toHaveBeenCalled();
  });

  it("retries transient disconnects on the SQL pushdown query", async () => {
    const test = createFixture({
      rows: [{ id: issueId }],
      selectFailures: [disconnected(), disconnected("CONNECT_TIMEOUT")],
    });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, boardActor, issueRun, {
      verifiedCompanyScopeReadId: companyId,
    });

    expect(allowed).toBe(true);
    expect(test.select).toHaveBeenCalledTimes(3);
    expect(test.decide).not.toHaveBeenCalled();
  });

  it("falls back to 2-step select + access.decide when verifiedCompanyScopeReadId is omitted", async () => {
    const test = createFixture({ rows: [{ id: issueId }], decideAllowed: false });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, boardActor, issueRun);

    expect(allowed).toBe(false);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).toHaveBeenCalledTimes(1);
  });

  it("falls back to 2-step select + access.decide when verifiedCompanyScopeReadId does not match run.companyId", async () => {
    const test = createFixture({ rows: [{ id: issueId }], decideAllowed: false });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, boardActor, issueRun, {
      verifiedCompanyScopeReadId: otherCompanyId,
    });

    expect(allowed).toBe(false);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "agent actor",
      actor: { type: "agent", agentId: "agent-1", companyId } as AuthorizationActor,
    },
    {
      label: "mcp_oauth board actor",
      actor: { type: "board", userId: "user-1", source: "mcp_oauth" } as AuthorizationActor,
    },
    {
      label: "board actor with ignoreInstanceAdmin",
      actor: { type: "board", userId: "user-1", source: "cloud_tenant", ignoreInstanceAdmin: true } as AuthorizationActor,
    },
    {
      label: "board actor with authorizingUserId",
      actor: { type: "board", userId: "user-1", source: "cloud_tenant", authorizingUserId: "user-2" } as AuthorizationActor,
    },
  ])("falls back to 2-step select + access.decide for $label", async ({ actor }) => {
    const test = createFixture({ rows: [{ id: issueId }], decideAllowed: false });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, actor, issueRun, {
      verifiedCompanyScopeReadId: companyId,
    });

    expect(allowed).toBe(false);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).toHaveBeenCalledTimes(1);
  });

  it("falls back to 2-step select + access.decide in shadow privacy mode", async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "shadow";
    const test = createFixture({ rows: [{ id: issueId }], decideAllowed: true });

    const allowed = await canActorReadHeartbeatRun(test.db, test.access, boardActor, issueRun, {
      verifiedCompanyScopeReadId: companyId,
    });

    expect(allowed).toBe(true);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).toHaveBeenCalledTimes(1);
  });

  it("short-circuits company-scoped runs and missing issueId without DB queries", async () => {
    const companyTest = createFixture();
    await expect(
      canActorReadHeartbeatRun(
        companyTest.db,
        companyTest.access,
        boardActor,
        { companyId, scopeKind: "company", issueId: null },
        { verifiedCompanyScopeReadId: companyId },
      ),
    ).resolves.toBe(true);
    expect(companyTest.select).not.toHaveBeenCalled();
    expect(companyTest.decide).not.toHaveBeenCalled();

    const missingIssueIdTest = createFixture();
    await expect(
      canActorReadHeartbeatRun(
        missingIssueIdTest.db,
        missingIssueIdTest.access,
        boardActor,
        { companyId, scopeKind: "issue", issueId: null },
        { verifiedCompanyScopeReadId: companyId },
      ),
    ).resolves.toBe(false);
    expect(missingIssueIdTest.select).not.toHaveBeenCalled();
    expect(missingIssueIdTest.decide).not.toHaveBeenCalled();
  });

  it("forwards verifiedCompanyScopeReadId from getHeartbeatRunReadDecisions when decideReads is absent", async () => {
    const test = createFixture({ rows: [{ id: issueId }] });

    const decisions = await getHeartbeatRunReadDecisions(
      test.db,
      test.access,
      boardActor,
      [issueRun],
      { verifiedCompanyScopeReadId: companyId },
    );

    expect(decisions).toEqual([true]);
    expect(test.select).toHaveBeenCalledTimes(1);
    expect(test.decide).not.toHaveBeenCalled();
  });
});
