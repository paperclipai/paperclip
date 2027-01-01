import fs from "node:fs";
import path from "node:path";
import { PaperclipError } from "@paperclipai/shared/sdk";
import { resolvePaperclipHomeDir } from "../../config/home.js";
import { detectGitWorkspaceInfo } from "../git-workspace.js";

function resolveEffectiveStoreHome(homeDir?: string): string {
  if (homeDir) return homeDir;
  if (process.env.PAPERCLIP_HOME?.trim()) {
    return resolvePaperclipHomeDir();
  }
  const git = detectGitWorkspaceInfo(process.cwd());
  const roots = Array.from(new Set([...(git ? [git.root] : []), path.resolve(process.cwd())]));
  for (const root of roots) {
    const localPaperclipDir = path.join(root, ".paperclip");
    if (fs.existsSync(path.join(localPaperclipDir, "context.json"))) {
      return localPaperclipDir;
    }
  }
  return resolvePaperclipHomeDir();
}

export interface StoredAgentProfileRecord {
  agentId: string;
  agentName: string;
  companyId: string;
  apiBase: string;
  apiKey: string;
  role?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface StoredClaimRecord {
  companyId: string;
  issueId: string;
  identifier: string;
  claimToken: string;
  claimEpoch: number;
  leaseExpiresAt: string;
  profile: string | null;
  updatedAt: string;
}

export interface ResolvedClaimCredentials {
  claimToken: string;
  claimEpoch?: number;
  issueId?: string;
  identifier?: string;
  source: "env" | "store";
}

function sanitizeSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safe || safe === "." || safe === ".." || safe !== trimmed) {
    throw new Error(`Invalid ${label} "${raw}" for local credential storage.`);
  }
  return safe;
}

function sanitizeFilename(raw: string): string {
  const safe = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === "..") {
    throw new Error(`Invalid identifier "${raw}" for local storage.`);
  }
  return safe;
}

function writeSecureJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems
  }
}

function readJsonOrNull<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function resolveProfileStorePath(profileName: string, homeDir?: string): string {
  const baseHome = resolveEffectiveStoreHome(homeDir);
  const safeName = sanitizeSegment(profileName, "profile name");
  return path.join(baseHome, "profiles", `${safeName}.json`);
}

export function readProfileRecord(
  profileName: string,
  homeDir?: string,
): StoredAgentProfileRecord | null {
  try {
    const filePath = resolveProfileStorePath(profileName, homeDir);
    const parsed = readJsonOrNull<Partial<StoredAgentProfileRecord>>(filePath);
    if (!parsed) return null;
    const apiKey =
      (typeof parsed.apiKey === "string" && parsed.apiKey) ||
      ((parsed as Record<string, unknown>).agent_api_key as string | undefined) ||
      ((parsed as Record<string, unknown>).agentApiKey as string | undefined);
    if (!apiKey) return null;
    return {
      agentId: typeof parsed.agentId === "string" ? parsed.agentId : "",
      agentName: typeof parsed.agentName === "string" ? parsed.agentName : profileName,
      companyId: typeof parsed.companyId === "string" ? parsed.companyId : "",
      apiBase: typeof parsed.apiBase === "string" ? parsed.apiBase : "",
      apiKey,
      ...(typeof parsed.role === "string" ? { role: parsed.role } : {}),
      ...(typeof parsed.createdAt === "string" ? { createdAt: parsed.createdAt } : {}),
      ...(typeof parsed.updatedAt === "string" ? { updatedAt: parsed.updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function writeProfileRecord(
  profileName: string,
  record: StoredAgentProfileRecord,
  homeDir?: string,
): string {
  const filePath = resolveProfileStorePath(profileName, homeDir);
  const now = new Date().toISOString();
  writeSecureJson(filePath, {
    ...record,
    createdAt: record.createdAt ?? now,
    updatedAt: now,
  });
  return filePath;
}

export function resolveClaimsCompanyDir(companyId: string, homeDir?: string): string {
  const baseHome = resolveEffectiveStoreHome(homeDir);
  return path.join(baseHome, "claims", sanitizeFilename(companyId));
}

export function resolveClaimFilePath(
  companyId: string,
  issueId: string,
  homeDir?: string,
): string {
  return path.join(resolveClaimsCompanyDir(companyId, homeDir), `${sanitizeFilename(issueId)}.json`);
}

export function saveClaimRecord(record: StoredClaimRecord, homeDir?: string): string {
  const filePath = resolveClaimFilePath(record.companyId, record.issueId, homeDir);
  writeSecureJson(filePath, record);
  return filePath;
}

export function findClaimRecord(
  companyId: string,
  issueRef: string,
  homeDir?: string,
): StoredClaimRecord | null {
  const trimmed = issueRef.trim();
  if (!trimmed) return null;

  const directPath = resolveClaimFilePath(companyId, trimmed, homeDir);
  const direct = readJsonOrNull<StoredClaimRecord>(directPath);
  if (direct && typeof direct.claimToken === "string") {
    return direct;
  }

  const dir = resolveClaimsCompanyDir(companyId, homeDir);
  if (!fs.existsSync(dir)) return null;

  const upper = trimmed.toUpperCase();
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    const candidate = readJsonOrNull<StoredClaimRecord>(path.join(dir, entry));
    if (!candidate || typeof candidate.claimToken !== "string") continue;
    if (
      candidate.issueId === trimmed ||
      candidate.identifier?.toUpperCase() === upper
    ) {
      return candidate;
    }
  }
  return null;
}

export function deleteClaimRecord(
  companyId: string,
  issueRef: string,
  homeDir?: string,
): boolean {
  const existing = findClaimRecord(companyId, issueRef, homeDir);
  if (!existing) return false;
  const filePath = resolveClaimFilePath(companyId, existing.issueId, homeDir);
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveClaimCredentials(input: {
  companyId: string;
  issueRef: string;
  activeProfile: string | null;
  requireClaim: boolean;
  homeDir?: string;
}): ResolvedClaimCredentials | null {
  const envToken = process.env.PAPERCLIP_CLAIM_TOKEN?.trim();
  const envTaskId = process.env.PAPERCLIP_TASK_ID?.trim();
  const envIssueUuid = process.env.PAPERCLIP_ISSUE_UUID?.trim();
  const envProfile = process.env.PAPERCLIP_PROFILE?.trim() || null;

  if (envToken) {
    const refUpper = input.issueRef.trim().toUpperCase();
    const matchesEnvTarget =
      (!envTaskId && !envIssueUuid) ||
      envTaskId?.toUpperCase() === refUpper ||
      envIssueUuid?.toLowerCase() === input.issueRef.trim().toLowerCase();

    if (matchesEnvTarget) {
      if (envProfile !== null && (input.activeProfile ?? null) !== envProfile) {
        throw new PaperclipError({
          status: 409,
          code: "claim_not_held",
          message: `Task "${input.issueRef}" claim in environment belongs to profile "${envProfile}", not "${input.activeProfile ?? "default"}"`,
          next: [`Retry with --as ${envProfile}`],
        });
      }
      const rawEpoch = process.env.PAPERCLIP_CLAIM_EPOCH?.trim();
      const parsedEpoch =
        rawEpoch !== undefined && /^\d+$/.test(rawEpoch)
          ? Number.parseInt(rawEpoch, 10)
          : undefined;
      return {
        claimToken: envToken,
        ...(parsedEpoch !== undefined ? { claimEpoch: parsedEpoch } : {}),
        ...(envIssueUuid ? { issueId: envIssueUuid } : {}),
        ...(envTaskId ? { identifier: envTaskId } : {}),
        source: "env",
      };
    }
  }

  const stored = findClaimRecord(input.companyId, input.issueRef, input.homeDir);
  if (stored) {
    const heldProfile = stored.profile ?? null;
    const callerProfile = input.activeProfile ?? null;
    if (heldProfile !== callerProfile) {
      throw new PaperclipError({
        status: 409,
        code: "claim_not_held",
        message: `Task "${input.issueRef}" is claimed locally by profile "${heldProfile ?? "(none)"}", not "${callerProfile ?? "(none)"}"`,
        next: heldProfile
          ? [`pc tasks complete ${input.issueRef} --as ${heldProfile}`]
          : [`pc tasks claim ${input.issueRef}${callerProfile ? ` --as ${callerProfile}` : ""}`],
      });
    }
    return {
      claimToken: stored.claimToken,
      claimEpoch: stored.claimEpoch,
      issueId: stored.issueId,
      identifier: stored.identifier,
      source: "store",
    };
  }

  if (input.requireClaim) {
    throw new PaperclipError({
      status: 409,
      code: "claim_not_held",
      message: `No active local claim held for task "${input.issueRef}"`,
      next: [`pc tasks claim ${input.issueRef}${input.activeProfile ? ` --as ${input.activeProfile}` : ""}`],
    });
  }

  return null;
}
