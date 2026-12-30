import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import type { AgentApiKeyScope } from "@paperclipai/shared";
import { resolveDeploymentMode } from "../../config-file.js";
import { forbidden } from "../../errors.js";
import { resolvePaperclipInstanceId } from "../../home-paths.js";
import type { AuthorizationActor } from "../authorization.js";
import { issueService } from "../issues.js";
import { nativeRunKeyScope } from "./native-skill-test-scope.js";

export type FoundryRunTokenPurpose = "mcp" | "token_refresh";

export interface FoundryRunMcpGrant {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  responsibleUserId: string | null;
  purpose?: FoundryRunTokenPurpose;
  connectionId?: string;
  keyScope?: AgentApiKeyScope;
  workMode?: string;
}

export interface MintedFoundryRunMcpToken {
  token: string;
  urlPath: string;
}

interface FoundryRunMcpTokenClaims {
  v: 1;
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  purpose?: FoundryRunTokenPurpose;
  connectionId?: string;
  iat: number;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOUNDRY_MCP_SIGNING_DOMAIN = "paperclip.foundry-run-mcp.v1";
const MAX_LOCAL_REVOKED_RUNS = 4096;
const EPHEMERAL_TEST_SECRET = randomBytes(32).toString("hex");
const REVOKED_RUN_IDS = new Set<string>();

const READ_ONLY_FOUNDRY_MCP_TOOLS = new Set<string>([
  "paperclip_get_task",
  "paperclip_list_record_databases",
  "paperclip_query_records",
]);

const SKILL_TEST_FOUNDRY_MCP_TOOLS = new Set<string>(["paperclip_get_task"]);

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resolveFoundryMcpMasterSecret(): string | null {
  const configured =
    process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  if (
    process.env.NODE_ENV === "test" ||
    process.env.VITEST ||
    resolveDeploymentMode() === "local_trusted"
  ) {
    return EPHEMERAL_TEST_SECRET;
  }
  return null;
}

function deriveFoundryRunSigningKey(
  masterSecret: string,
  companyId: string,
  instanceId: string,
): Buffer {
  return createHmac("sha256", masterSecret)
    .update(`${FOUNDRY_MCP_SIGNING_DOMAIN}:${instanceId}:${companyId}`)
    .digest();
}

function signClaimsPayload(
  signingKey: Buffer,
  payloadBase64Url: string,
): string {
  return createHmac("sha256", signingKey)
    .update(payloadBase64Url, "utf8")
    .digest("base64url");
}

function safeCompareStrings(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length === 0 || leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

export function mintFoundryRunMcpToken(input: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  purpose?: FoundryRunTokenPurpose;
  connectionId?: string;
  nowMs?: number;
}): MintedFoundryRunMcpToken {
  const masterSecret = resolveFoundryMcpMasterSecret();
  if (!masterSecret) {
    throw new Error(
      "Foundry run MCP requires PAPERCLIP_AGENT_JWT_SECRET or BETTER_AUTH_SECRET",
    );
  }
  REVOKED_RUN_IDS.delete(input.runId);
  const claims: FoundryRunMcpTokenClaims = {
    v: 1,
    runId: input.runId,
    companyId: input.companyId,
    agentId: input.agentId,
    issueId: input.issueId,
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    iat: input.nowMs ?? Date.now(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signingKey = deriveFoundryRunSigningKey(
    masterSecret,
    input.companyId,
    resolvePaperclipInstanceId(),
  );
  const sigB64 = signClaimsPayload(signingKey, payloadB64);
  return {
    token: `${payloadB64}.${sigB64}`,
    urlPath: `/api/mcp/foundry-runs/${input.runId}`,
  };
}

export function revokeFoundryRunMcpTokensForRun(runId: string): number {
  if (REVOKED_RUN_IDS.has(runId)) return 0;
  if (REVOKED_RUN_IDS.size >= MAX_LOCAL_REVOKED_RUNS) {
    const oldest = REVOKED_RUN_IDS.values().next().value;
    if (oldest !== undefined) REVOKED_RUN_IDS.delete(oldest);
  }
  REVOKED_RUN_IDS.add(runId);
  return 1;
}

export function clearAllFoundryRunMcpTokensForTest(): void {
  REVOKED_RUN_IDS.clear();
}

function readSnapshotWorkMode(contextSnapshot: unknown): string | undefined {
  const snapshot = asRecord(contextSnapshot);
  const snapshotIssue = asRecord(snapshot.paperclipIssue);
  if (typeof snapshotIssue.workMode === "string" && snapshotIssue.workMode.trim()) {
    return snapshotIssue.workMode.trim();
  }
  if (typeof snapshot.workMode === "string" && snapshot.workMode.trim()) {
    return snapshot.workMode.trim();
  }
  return undefined;
}

async function resolveBoundIssueWorkMode(
  db: Db,
  companyId: string,
  issueId: string,
  contextSnapshot: unknown,
): Promise<string> {
  const snapshotWorkMode = readSnapshotWorkMode(contextSnapshot);
  try {
    const liveIssue = await issueService(db).getById(issueId);
    if (
      liveIssue &&
      liveIssue.companyId === companyId &&
      typeof (liveIssue as { workMode?: unknown }).workMode === "string" &&
      (liveIssue as { workMode: string }).workMode.trim().length > 0
    ) {
      if (snapshotWorkMode === "skill_test") return "skill_test";
      return (liveIssue as { workMode: string }).workMode.trim();
    }
  } catch {
    // Minimal mock DBs in token-only unit tests may not implement unjoined issue selects;
    // fall back to contextSnapshot or standard mode while preserving fail-closed snapshot flags.
  }
  return snapshotWorkMode ?? "standard";
}

export async function authenticateFoundryRunMcpToken(
  db: Db,
  pathRunId: string | undefined,
  authorizationHeader: string | undefined,
  options?: { expectedPurpose?: FoundryRunTokenPurpose },
): Promise<FoundryRunMcpGrant | null> {
  if (!pathRunId || !UUID_RE.test(pathRunId) || !authorizationHeader) {
    return null;
  }
  const masterSecret = resolveFoundryMcpMasterSecret();
  if (!masterSecret) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;
  const bearerToken = match[1]!.trim();
  const parts = bearerToken.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];
  if (!payloadB64 || !sigB64) return null;

  let parsed: Partial<FoundryRunMcpTokenClaims>;
  try {
    parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Partial<FoundryRunMcpTokenClaims>;
  } catch {
    return null;
  }

  if (
    parsed.v !== 1 ||
    typeof parsed.runId !== "string" ||
    parsed.runId !== pathRunId ||
    typeof parsed.companyId !== "string" ||
    !UUID_RE.test(parsed.companyId) ||
    typeof parsed.agentId !== "string" ||
    !UUID_RE.test(parsed.agentId) ||
    typeof parsed.issueId !== "string" ||
    !UUID_RE.test(parsed.issueId) ||
    (parsed.purpose !== undefined &&
      parsed.purpose !== "mcp" &&
      parsed.purpose !== "token_refresh") ||
    (parsed.connectionId !== undefined &&
      (typeof parsed.connectionId !== "string" ||
        !UUID_RE.test(parsed.connectionId)))
  ) {
    return null;
  }

  const tokenPurpose: FoundryRunTokenPurpose = parsed.purpose ?? "mcp";
  const expectedPurpose: FoundryRunTokenPurpose =
    options?.expectedPurpose ?? "mcp";
  if (tokenPurpose !== expectedPurpose) {
    return null;
  }

  if (REVOKED_RUN_IDS.has(parsed.runId)) {
    return null;
  }

  const signingKey = deriveFoundryRunSigningKey(
    masterSecret,
    parsed.companyId,
    resolvePaperclipInstanceId(),
  );
  const expectedSig = signClaimsPayload(signingKey, payloadB64);
  if (!safeCompareStrings(sigB64, expectedSig)) {
    return null;
  }

  const [liveRun] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      agentStatus: agents.status,
    })
    .from(heartbeatRuns)
    .innerJoin(
      agents,
      and(
        eq(agents.id, heartbeatRuns.agentId),
        eq(agents.companyId, heartbeatRuns.companyId),
      ),
    )
    .where(
      and(
        eq(heartbeatRuns.id, parsed.runId),
        eq(heartbeatRuns.companyId, parsed.companyId),
        eq(heartbeatRuns.agentId, parsed.agentId),
      ),
    )
    .limit(1);

  if (
    !liveRun ||
    liveRun.id !== parsed.runId ||
    liveRun.companyId !== parsed.companyId ||
    liveRun.agentId !== parsed.agentId ||
    liveRun.status !== "running" ||
    liveRun.agentStatus === "terminated" ||
    liveRun.agentStatus === "archived"
  ) {
    return null;
  }

  const workMode = await resolveBoundIssueWorkMode(
    db,
    parsed.companyId,
    parsed.issueId,
    liveRun.contextSnapshot,
  );
  const keyScope = nativeRunKeyScope({
    contextSnapshot: liveRun.contextSnapshot,
    issueId: parsed.issueId,
    workMode,
  });

  return {
    runId: parsed.runId,
    companyId: parsed.companyId,
    agentId: parsed.agentId,
    issueId: parsed.issueId,
    responsibleUserId:
      liveRun.responsibleUserId === "local-board"
        ? null
        : (liveRun.responsibleUserId ?? null),
    purpose: tokenPurpose,
    ...(parsed.connectionId ? { connectionId: parsed.connectionId } : {}),
    keyScope,
    workMode,
  };
}

export function effectiveFoundryGrantKeyScope(
  grant: FoundryRunMcpGrant,
): AgentApiKeyScope {
  if (grant.keyScope) return grant.keyScope;
  return nativeRunKeyScope({
    issueId: grant.issueId,
    workMode: grant.workMode,
  });
}

export function buildFoundryAgentAuthActor(
  grant: FoundryRunMcpGrant,
): AuthorizationActor {
  return {
    type: "agent",
    agentId: grant.agentId,
    companyId: grant.companyId,
    source: "agent_jwt",
    runId: grant.runId,
    onBehalfOfUserId: grant.responsibleUserId,
    keyScope: effectiveFoundryGrantKeyScope(grant),
  };
}

export function isFoundryMcpToolAllowedForGrant(
  grant: FoundryRunMcpGrant,
  toolName: string,
): boolean {
  const keyScope = effectiveFoundryGrantKeyScope(grant);
  const workMode = (grant.workMode ?? "standard").trim() || "standard";
  if (keyScope.kind === "skill_test" || workMode === "skill_test") {
    return SKILL_TEST_FOUNDRY_MCP_TOOLS.has(toolName);
  }
  if (workMode !== "standard") {
    return READ_ONLY_FOUNDRY_MCP_TOOLS.has(toolName);
  }
  return true;
}

export function filterFoundryMcpToolsForGrant<
  T extends { readonly name: string },
>(grant: FoundryRunMcpGrant, tools: readonly T[]): readonly T[] {
  return tools.filter((tool) => isFoundryMcpToolAllowedForGrant(grant, tool.name));
}

export function assertFoundryMcpToolAllowedForGrant(
  grant: FoundryRunMcpGrant,
  toolName: string,
): void {
  const keyScope = effectiveFoundryGrantKeyScope(grant);
  const workMode = (grant.workMode ?? "standard").trim() || "standard";
  if (keyScope.kind === "skill_test" || workMode === "skill_test") {
    if (!SKILL_TEST_FOUNDRY_MCP_TOOLS.has(toolName)) {
      throw forbidden(
        `Skill-test runs may only read their own harness task; tool "${toolName}" is not permitted.`,
      );
    }
    return;
  }
  if (workMode !== "standard" && !READ_ONLY_FOUNDRY_MCP_TOOLS.has(toolName)) {
    throw forbidden(
      `Tool "${toolName}" is not permitted while the task is in read-only "${workMode}" work mode.`,
    );
  }
}
