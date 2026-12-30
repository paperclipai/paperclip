import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectionGrants,
  toolCatalogEntries,
  toolConnections,
  toolMcpGateways,
  toolMcpGatewayTokens,
  toolProfileBindings,
  type Db,
} from "@paperclipai/db";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../assigned-mcp-invalidation-guard.js";
import { cacheInvalidationBus } from "../cache-invalidation-bus.js";
import { ToolGatewayHttpError, type ToolGatewayDescriptor, type ToolGatewayService } from "../tool-gateway.js";
import {
  ASSIGNED_CATALOG_RETAIN_TTL_MS,
  createAssignedMcpTools,
  invalidateAssignedMcpToolsCache,
  registerAssignedMcpGateway,
} from "./assigned-mcp-tools.js";

function descriptor(name: string): ToolGatewayDescriptor {
  return {
    name,
    displayName: name,
    description: `Run ${name}`,
    risk: "read",
    providerType: "mcp_remote",
    upstreamToolName: name,
    parametersSchema: { type: "object", properties: { q: { type: "string" } } },
  } as unknown as ToolGatewayDescriptor;
}

function fixture(tools: ToolGatewayDescriptor[]) {
  const listToolsForNamedGateway = vi.fn(async () => tools);
  const executeTool = vi.fn(async () => ({
    status: "completed" as const,
    result: { content: [{ type: "text", text: "ok" }], isError: false },
  }));
  return {
    gatewayPublicId: "gw-digest-fixture",
    listToolsForNamedGateway,
    executeTool,
    gateway: { listToolsForNamedGateway, executeTool } as unknown as ToolGatewayService,
  };
}

describe("assigned-MCP digest-indexed catalog cache", () => {
  it("reuses a digest-indexed catalog across fresh runs on the same issue, isolates across issues/companies, and enforces token validation, refresh bypass, and invalidation", async () => {
    const companyA = `company-digest-a-${Date.now()}`;
    const companyB = `company-digest-b-${Date.now()}`;
    const issueA = "issue-digest-a";
    const issueB = "issue-digest-b";
    const digest = "a".repeat(64);
    const f = fixture([descriptor("recall")]);
    let digestMatches = true;
    const validateNamedGatewayToken = vi.fn(async (args: { bearerToken: string; expectedAssignmentDigest: string }) => {
      if (args.bearerToken === "tok-revoked") {
        throw new ToolGatewayHttpError(401, "revoked token", "gateway_token_revoked");
      }
      return digestMatches && args.expectedAssignmentDigest === digest;
    });
    const gateway = { ...f.gateway, validateNamedGatewayToken } as unknown as ToolGatewayService;

    // 1. Cold call populates the digest-indexed catalog cache for (companyA, gw, issueA, digest).
    const run1 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      issueId: issueA,
      bearerToken: "tok-run-1",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    expect(run1.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry", digestEntriesForCompany: 0 });
    run1.close();

    // 2. Fresh Run 2 on same issueA with rotated token hits digest cache and skips listToolsForNamedGateway.
    const run2 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      issueId: issueA,
      bearerToken: "tok-run-2",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    expect(validateNamedGatewayToken).toHaveBeenCalledTimes(1);
    expect(validateNamedGatewayToken).toHaveBeenLastCalledWith({
      gatewayPublicId: f.gatewayPublicId,
      bearerToken: "tok-run-2",
      expectedAssignmentDigest: digest,
    });
    expect(run2.cacheMeta).toEqual({ cacheHit: true });
    const toolName = run2.definitions()[0]!.name as string;
    await run2.execute({ tool: toolName, arguments: { q: "from-run-2" } });
    expect(f.executeTool).toHaveBeenLastCalledWith({
      gatewayPublicId: f.gatewayPublicId,
      sessionToken: "tok-run-2",
      tool: "recall",
      parameters: { q: "from-run-2" },
    });

    // 3. Cross-issue isolation: issueB with same company/gateway/digest must NOT reuse issueA's filtered catalog.
    const runIssueB = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      issueId: issueB,
      bearerToken: "tok-issue-b",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    expect(runIssueB.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry", digestEntriesForCompany: 1 });
    runIssueB.close();

    // 4. Missing issueId fails closed without reusing any issue-scoped cache entry.
    const runNoIssue = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      bearerToken: "tok-no-issue",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(3);
    expect(runNoIssue.cacheMeta).toEqual({ cacheHit: false, missReason: "no_issue_id" });
    runNoIssue.close();

    // 5. Cross-company isolation: companyB with same gateway + issue + digest must NOT hit companyA's cache.
    const runB = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyB,
      agentId: "agent-1",
      issueId: issueA,
      bearerToken: "tok-company-b",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(4);
    expect(runB.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry", digestEntriesForCompany: 0 });
    runB.close();

    // 6. Auth failure (401/403) propagates fail-closed without falling back to listToolsForNamedGateway.
    await expect(
      createAssignedMcpTools({
        ...f,
        gateway,
        companyId: companyA,
        agentId: "agent-1",
        issueId: issueA,
        bearerToken: "tok-revoked",
        expectedAssignmentDigest: digest,
      }),
    ).rejects.toThrow("revoked token");
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(4);

    // 7. Digest mismatch in DB (validateNamedGatewayToken returns false) evicts entry and falls back to full discovery.
    digestMatches = false;
    const run3 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      issueId: issueA,
      bearerToken: "tok-run-3",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(5);
    expect(run3.cacheMeta).toEqual({ cacheHit: false, missReason: "token_digest_mismatch" });
    run3.close();

    // 8. refreshTools: true bypasses the cache even when a valid entry exists.
    digestMatches = true;
    const run4 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      issueId: issueA,
      bearerToken: "tok-run-4",
      expectedAssignmentDigest: digest,
      refreshTools: true,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(6);
    expect(run4.cacheMeta).toEqual({ cacheHit: false, missReason: "refresh_tools" });
    run4.close();

    // 9. Cache invalidation evicts the digest entry immediately and records diagnostic reason.
    invalidateAssignedMcpToolsCache({ companyId: companyA, reason: "test_evict" });
    const run5 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-1",
      issueId: issueA,
      bearerToken: "tok-run-5",
      expectedAssignmentDigest: digest,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(7);
    expect(run5.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:test_evict",
      digestEntriesForCompany: 0,
    });
    expect(run5.cacheMeta?.lastInvalidatedAgoMs).toBeGreaterThanOrEqual(0);
    run5.close();
    run2.close();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("aligns digest-index expiry to post-close retention (5m TTL) so long turns and 2m idle gaps still hit on Turn 2, and fences rebindForRun on invalidation", async () => {
    expect(ASSIGNED_CATALOG_RETAIN_TTL_MS).toBe(30 * 60_000);
    vi.useFakeTimers();
    const company = `company-long-turn-${Date.now()}`;
    const issue = "issue-long-turn";
    const digest = "sha256:long-turn-digest";
    const f = fixture([descriptor("github:list_issues")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = { ...f.gateway, validateNamedGatewayToken } as unknown as ToolGatewayService;

    // Turn 1 starts at t=0 and runs longer than ASSIGNED_CATALOG_RETAIN_TTL_MS (70s).
    const turn1 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: company,
      agentId: "agent-1",
      issueId: issue,
      bearerToken: "tok-1",
      expectedAssignmentDigest: digest,
    });
    expect(turn1.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry", digestEntriesForCompany: 0 });

    // Rebind on a live warm session succeeds with cacheHit: true while generation is unchanged.
    const reboundOk = await turn1.rebindForRun!({
      gatewayPublicId: f.gatewayPublicId,
      bearerToken: "tok-rebind-1",
      expectedAssignmentDigest: digest,
    });
    expect(reboundOk).not.toBeNull();
    expect(reboundOk?.cacheMeta).toEqual({ cacheHit: true });

    // Advance 70s (> 60s retain TTL) while Turn 1 is still active, then close Turn 1.
    vi.advanceTimersByTime(ASSIGNED_CATALOG_RETAIN_TTL_MS + 10_000);
    turn1.close();

    // Turn 2 arrives 2 minutes after Turn 1 closed — still within the 5-minute post-close retention window -> HIT!
    vi.advanceTimersByTime(120_000);
    const turn2 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: company,
      agentId: "agent-1",
      issueId: issue,
      bearerToken: "tok-2",
      expectedAssignmentDigest: digest,
    });
    expect(turn2.cacheMeta).toEqual({ cacheHit: true });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // Invalidation occurring *while* validateNamedGatewayToken is in flight must also fail closed (null).
    let resolveInFlightValidation!: (valid: boolean) => void;
    validateNamedGatewayToken.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => {
        resolveInFlightValidation = resolve;
      }),
    );
    const inFlightRebind = turn2.rebindForRun!({
      gatewayPublicId: f.gatewayPublicId,
      bearerToken: "tok-rebind-in-flight",
      expectedAssignmentDigest: digest,
    });
    invalidateAssignedMcpToolsCache({ companyId: company });
    resolveInFlightValidation(true);
    expect(await inFlightRebind).toBeNull();

    // Subsequent rebind after invalidation also fails closed before calling validateNamedGatewayToken.
    const callsBeforePostInvalidation = validateNamedGatewayToken.mock.calls.length;
    const reboundAfterInvalidation = await turn2.rebindForRun!({
      gatewayPublicId: f.gatewayPublicId,
      bearerToken: "tok-rebind-2",
      expectedAssignmentDigest: digest,
    });
    expect(reboundAfterInvalidation).toBeNull();
    expect(validateNamedGatewayToken).toHaveBeenCalledTimes(callsBeforePostInvalidation);
    turn2.close();
  });

  it("ignores brand-new gateway creation and background OAuth refreshes while preserving real invalidations and recording lastInvalidatedBy telemetry", async () => {
    const companyA = `company-inv-a-${Date.now()}`;
    const companyB = `company-inv-b-${Date.now()}`;
    const issue = "issue-inv";
    const digest = "sha256:inv-digest";
    const f = fixture([descriptor("slack:post_message")]);
    const validateNamedGatewayToken = vi.fn(async () => true);
    const gateway = { ...f.gateway, validateNamedGatewayToken } as unknown as ToolGatewayService;

    const makeMockDb = () => {
      const makeBuilder = () => {
        const builder: Record<string, unknown> = {
          values: () => builder,
          set: () => builder,
          where: () => builder,
          onConflictDoNothing: () => builder,
          returning: () => builder,
          then: (onFulfilled?: (v: unknown) => unknown) => Promise.resolve([]).then(onFulfilled),
        };
        return builder;
      };
      const mockDb: Record<string, unknown> = {
        insert: () => makeBuilder(),
        update: () => makeBuilder(),
        delete: () => makeBuilder(),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
          const tx: Record<string, unknown> = {
            insert: () => makeBuilder(),
            update: () => makeBuilder(),
            delete: () => makeBuilder(),
          };
          return await cb(tx);
        },
      };
      return mockDb as unknown as Db;
    };

    const mockDb = makeMockDb();
    registerAssignedMcpGateway(mockDb, gateway);

    // Cold populate for companyA.
    const t1 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-a",
      issueId: issue,
      bearerToken: "tok-a1",
      expectedAssignmentDigest: digest,
    });
    t1.close();
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(1);

    // 1. Another bot creating a new named gateway (insert toolMcpGateways + guarded gateway binding)
    // and minting a token must NOT evict companyA's catalog.
    await mockDb.transaction(async (tx) => {
      await tx.insert(toolMcpGateways).values({ companyId: companyA, name: "Other Bot GW" } as never);
      await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
        tx.insert(toolProfileBindings).values({
          companyId: companyA,
          targetType: "gateway",
          targetId: "gw-new",
        } as never),
      );
    });
    await mockDb.insert(toolMcpGatewayTokens).values({ companyId: companyA } as never);

    // 2. Background OAuth token refresh on toolConnections and connectionGrants must NOT evict.
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
      mockDb.update(toolConnections).set({
        config: {},
        transportConfig: {},
        credentialSecretRefs: [],
        credentialRefs: [],
        updatedAt: new Date(),
      } as never),
    );
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
      mockDb.transaction(async (tx) => {
        await tx.update(connectionGrants).set({
          credentialSecretRefs: [],
          providerTenant: {},
          updatedAt: new Date(),
        } as never);
      }),
    );

    // 3. Transaction insert scoped exclusively to companyB must NOT evict companyA.
    await mockDb.transaction(async (tx) => {
      await tx.insert(toolCatalogEntries).values({ companyId: companyB } as never);
    });

    // CompanyA still gets a warm cache HIT!
    const t2 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-a",
      issueId: issue,
      bearerToken: "tok-a2",
      expectedAssignmentDigest: digest,
    });
    expect(t2.cacheMeta).toEqual({ cacheHit: true });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(1);
    t2.close();

    // 4. Real agent-level profile binding insert MUST evict and record exact table+op reason.
    await mockDb.insert(toolProfileBindings).values({
      companyId: companyA,
      targetType: "agent",
      targetId: "agent-a",
    } as never);

    const t3 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-a",
      issueId: issue,
      bearerToken: "tok-a3",
      expectedAssignmentDigest: digest,
    });
    expect(t3.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:insert:tool_profile_bindings",
      digestEntriesForCompany: 0,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(2);
    t3.close();

    // 5. Remote peer invalidation with reason also evicts and surfaces remote:<reason>.
    cacheInvalidationBus.receivePeerInvalidation(
      {
        version: 1,
        originBootId: "peer-boot-other",
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "assigned_mcp_tools",
        companyId: companyA,
        reason: "update:tool_connections",
      },
      { localBootId: "local-boot-self" },
    );

    const t4 = await createAssignedMcpTools({
      ...f,
      gateway,
      companyId: companyA,
      agentId: "agent-a",
      issueId: issue,
      bearerToken: "tok-a4",
      expectedAssignmentDigest: digest,
    });
    expect(t4.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "remote:update:tool_connections",
      digestEntriesForCompany: 0,
    });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(3);
    t4.close();
  });
});
