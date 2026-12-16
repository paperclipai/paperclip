import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolGatewayHttpError, type ToolGatewayDescriptor, type ToolGatewayService } from "../tool-gateway.js";
import {
  ASSIGNED_CATALOG_RETAIN_TTL_MS,
  createAssignedMcpTools,
  invalidateAssignedMcpToolsCache,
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
    expect(run1.cacheMeta).toEqual({ cacheHit: false, missReason: "no_digest_entry" });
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
    expect(runIssueB.cacheMeta).toEqual({ cacheHit: false, missReason: "no_digest_entry" });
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
    expect(runB.cacheMeta).toEqual({ cacheHit: false, missReason: "no_digest_entry" });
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

    // 9. Cache invalidation evicts the digest entry immediately.
    invalidateAssignedMcpToolsCache({ companyId: companyA });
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
    expect(run5.cacheMeta).toEqual({ cacheHit: false, missReason: "no_digest_entry" });
    run5.close();
    run2.close();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("aligns digest-index expiry to post-close retention (5m TTL) so long turns and 2m idle gaps still hit on Turn 2, and fences rebindForRun on invalidation", async () => {
    expect(ASSIGNED_CATALOG_RETAIN_TTL_MS).toBe(300_000);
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
    expect(turn1.cacheMeta).toEqual({ cacheHit: false, missReason: "no_digest_entry" });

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
});
