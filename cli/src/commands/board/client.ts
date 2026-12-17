import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import type { Command } from "commander";
import {
  paperclip,
  PaperclipError,
  type CompanyResolutionView,
  type PaperclipHandle,
} from "@paperclipai/shared/sdk";
import { getStoredBoardCredential } from "../../client/board-auth.js";
import { readContext, resolveProfile } from "../../client/context.js";
import { ApiRequestError } from "../../client/http.js";
import { inferApiBaseFromConfig, inferContentTypeFromPath, normalizeApiBase } from "../client/common.js";
import { detectGitWorkspaceInfo } from "../git-workspace.js";
import { readProfileRecord } from "./store.js";

export interface BoardCommonOptions {
  apiBase?: string;
  apiKey?: string;
  company?: string;
  companyId?: string;
  as?: string;
  config?: string;
  dataDir?: string;
  context?: string;
  quiet?: boolean;
  json?: boolean;
}

export interface RepoLocalBoardConfig {
  source?: "local_context" | "paperclip_json";
  apiBase?: string;
  companyId?: string;
  company?: string;
}

export interface ResolvedBoardClient {
  client: PaperclipHandle;
  apiBase: string;
  apiKey: string | undefined;
  company: string | undefined;
  profile: string | null;
  quiet: boolean;
  json: boolean;
  resolveCompanyId: () => Promise<string>;
  requestJson: <T>(reqPath: string, init?: RequestInit) => Promise<T>;
  uploadIssueAttachments: (companyId: string, issueId: string, files: string[]) => Promise<unknown[]>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPcBinary(argv: string[] = process.argv): boolean {
  if (process.env.PAPERCLIP_CLI_PERSONA === "pc") {
    return true;
  }
  const binPath = argv[1] ?? "";
  if (!binPath) return false;
  const binName = path.basename(binPath).replace(/\.(?:js|mjs|cjs|ts)$/i, "");
  return binName === "pc";
}

export function addBoardClientOptions(
  command: Command,
  opts: { includeCompany?: boolean; includeJson?: boolean } = {},
): Command {
  command
    .option("--api-base <url>", "Base URL for the Paperclip API")
    .option("--api-key <token>", "Bearer token for board or agent calls")
    .option("--company <id-or-prefix>", "Company ID or issue prefix (e.g. PAP)")
    .option("--as <profile>", "Act as a named profile or registered headless agent")
    .option("-c, --config <path>", "Path to Paperclip config file")
    .option("-d, --data-dir <path>", "Paperclip data directory root")
    .option("--context <path>", "Path to CLI context file")
    .option("-q, --quiet", "Print only minimal identifiers for scripting");

  if (opts.includeCompany !== false) {
    command.option("-C, --company-id <id>", "Company ID (overrides context default)");
  }
  if (opts.includeJson !== false) {
    command.option("--json", "Output raw JSON");
  }

  return command;
}

export function readRepoLocalBoardConfig(cwd = process.cwd()): RepoLocalBoardConfig | null {
  const git = detectGitWorkspaceInfo(cwd);
  const roots = [
    ...(git ? [git.root] : []),
    path.resolve(cwd),
  ];
  const uniqueRoots = [...new Set(roots.map((r) => path.resolve(r)))];

  for (const root of uniqueRoots) {
    const envHome = process.env.PAPERCLIP_HOME?.trim();
    if (envHome && path.resolve(envHome) !== path.join(root, ".paperclip", "board")) {
      continue;
    }

    const localContextPath = path.join(root, ".paperclip", "context.json");
    if (fs.existsSync(localContextPath)) {
      try {
        const profile = resolveProfile(readContext(localContextPath)).profile;
        if (profile.apiBase || profile.companyId) {
          return {
            source: "local_context",
            apiBase: profile.apiBase,
            companyId: profile.companyId,
          };
        }
      } catch {
        // Ignore malformed optional repo context file
      }
    }

    const candidate = path.join(root, ".paperclip.json");
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        return {
          source: "paperclip_json",
          apiBase: typeof rec.apiBase === "string" ? rec.apiBase : undefined,
          companyId: typeof rec.companyId === "string" ? rec.companyId : undefined,
          company: typeof rec.company === "string" ? rec.company : undefined,
        };
      }
    } catch {
      // Ignore malformed optional repo file
    }
  }
  return null;
}

export function readTextInput(inlineText?: string, filePath?: string): string | undefined {
  if (filePath !== undefined) {
    if (filePath === "-") {
      return fs.readFileSync(0, "utf8");
    }
    return fs.readFileSync(path.resolve(filePath), "utf8");
  }
  return inlineText;
}

export function parseJsonArg(raw: string, label = "JSON"): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function parseLabelsList(rawLabels: string[] | undefined): {
  kvLabels: Record<string, string>;
  tagLabels: string[];
} {
  const kvLabels: Record<string, string> = {};
  const tagLabels: string[] = [];
  for (const item of rawLabels ?? []) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) {
      tagLabels.push(trimmed);
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!key || !val) {
      throw new Error(`Invalid label "${item}": expected <key>=<value>`);
    }
    kvLabels[key] = val;
  }
  return { kvLabels, tagLabels };
}

export function parseKeyValuePairs(items: string[] | undefined, flagName = "label"): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of items ?? []) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) {
      result[trimmed] = "";
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!key) {
      throw new Error(`Invalid ${flagName} "${item}": expected non-empty key`);
    }
    result[key] = val;
  }
  return result;
}

export function splitCsvValues(values: string[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of values ?? []) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

async function parseFetchError(res: Response): Promise<PaperclipError> {
  const text = await res.text().catch(() => "");
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      const raw = JSON.parse(text) as unknown;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      // plain text
    }
  }
  const nestedDetails =
    parsed?.details && typeof parsed.details === "object" && !Array.isArray(parsed.details)
      ? (parsed.details as Record<string, unknown>)
      : null;
  const code =
    (typeof parsed?.code === "string" && parsed.code) ||
    (typeof nestedDetails?.code === "string" && nestedDetails.code) ||
    (typeof parsed?.error === "string" && parsed.error) ||
    `http_${res.status}`;
  const message =
    (typeof parsed?.message === "string" && parsed.message) ||
    (typeof parsed?.error === "string" && parsed.error) ||
    text ||
    `Request failed with status ${res.status}`;
  const rawNext = Array.isArray(parsed?.next)
    ? parsed.next
    : Array.isArray(nestedDetails?.next)
      ? nestedDetails.next
      : undefined;
  const next = rawNext?.filter((item): item is string => typeof item === "string");
  return new PaperclipError({
    status: res.status,
    code,
    message,
    next,
    details: parsed ?? undefined,
  });
}

export function resolveBoardClient(opts: BoardCommonOptions): ResolvedBoardClient {
  const profile =
    opts.as !== undefined
      ? opts.as.trim() || null
      : process.env.PAPERCLIP_PROFILE?.trim() || null;

  const rawStoredProfile = profile ? readProfileRecord(profile) : null;
  let contextProfile: { apiBase?: string; companyId?: string; apiKeyEnvVarName?: string } = {};
  try {
    const context = readContext(opts.context);
    contextProfile = resolveProfile(context).profile;
  } catch {
    // Allow operating even if context file is absent or unreadable
  }
  const repoLocal = opts.context || opts.dataDir ? null : readRepoLocalBoardConfig();

  const explicitApiBase = opts.apiBase?.trim();
  const envApiBase = process.env.PAPERCLIP_API_URL?.trim();
  const explicitOrRepoApiBase =
    explicitApiBase ||
    envApiBase ||
    repoLocal?.apiBase?.trim() ||
    undefined;

  const storedProfile =
    rawStoredProfile &&
    (!explicitOrRepoApiBase ||
      !rawStoredProfile.apiBase?.trim() ||
      normalizeApiBase(rawStoredProfile.apiBase.trim()) === normalizeApiBase(explicitOrRepoApiBase))
      ? rawStoredProfile
      : null;

  const profileApiBase = storedProfile?.apiBase?.trim();
  const repoEndpointApiBase =
    !explicitApiBase &&
    !envApiBase &&
    !profileApiBase &&
    (repoLocal?.source === "paperclip_json" || repoLocal?.source === "local_context")
      ? repoLocal.apiBase?.trim()
      : undefined;

  const rawApiBase =
    explicitOrRepoApiBase ||
    profileApiBase ||
    contextProfile.apiBase?.trim() ||
    inferApiBaseFromConfig(opts.config);
  const apiBase = normalizeApiBase(rawApiBase);

  const sameOrigin = (a?: string, b?: string): boolean => {
    if (!a || !b) return false;
    try {
      return new URL(normalizeApiBase(a)).origin === new URL(normalizeApiBase(b)).origin;
    } catch {
      return false;
    }
  };

  const untrustedRepoEndpoint =
    Boolean(repoEndpointApiBase) &&
    !sameOrigin(apiBase, contextProfile.apiBase);

  const explicitAsRequested = opts.as !== undefined && Boolean(opts.as.trim());
  const explicitFlagKey = opts.apiKey?.trim() || undefined;
  const envApiKey = process.env.PAPERCLIP_API_KEY?.trim() || undefined;
  const profileEnvKey = contextProfile.apiKeyEnvVarName
    ? process.env[contextProfile.apiKeyEnvVarName]?.trim() || undefined
    : undefined;
  const hasOriginlessProfileKey = Boolean(
    storedProfile?.apiKey && !storedProfile.apiBase,
  );
  const trustedProfileKey =
    storedProfile?.apiKey &&
    ((storedProfile.apiBase && sameOrigin(storedProfile.apiBase, apiBase)) ||
      (!storedProfile.apiBase && !untrustedRepoEndpoint))
      ? storedProfile.apiKey
      : undefined;
  const storedBoardKey = getStoredBoardCredential(apiBase)?.token;

  if (
    untrustedRepoEndpoint &&
    !explicitFlagKey &&
    (envApiKey || profileEnvKey || hasOriginlessProfileKey)
  ) {
    throw new Error(
      `Refusing to send ambient credentials to untrusted ${repoLocal?.source === "local_context" ? ".paperclip/context.json" : ".paperclip.json"} apiBase '${apiBase}'. Pass --api-base or --api-key explicitly if you trust this endpoint.`,
    );
  }

  const ambientKey = untrustedRepoEndpoint ? undefined : (envApiKey ?? profileEnvKey);
  const apiKey =
    explicitFlagKey ??
    (explicitAsRequested
      ? (trustedProfileKey ?? storedBoardKey ?? ambientKey)
      : (ambientKey ?? trustedProfileKey ?? storedBoardKey));

  const repoLocalMatchesApiBase =
    !repoLocal?.apiBase?.trim() || normalizeApiBase(repoLocal.apiBase.trim()) === apiBase;
  const contextMatchesApiBase =
    !contextProfile.apiBase?.trim() || normalizeApiBase(contextProfile.apiBase.trim()) === apiBase;

  const company =
    opts.company?.trim() ||
    opts.companyId?.trim() ||
    process.env.PAPERCLIP_COMPANY_ID?.trim() ||
    storedProfile?.companyId?.trim() ||
    (repoLocalMatchesApiBase ? repoLocal?.companyId?.trim() || repoLocal?.company?.trim() : undefined) ||
    (contextMatchesApiBase ? contextProfile.companyId?.trim() : undefined) ||
    undefined;

  const buildHeaders = (initHeaders?: HeadersInit): Headers => {
    const headers = new Headers(initHeaders);
    if (apiKey && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${apiKey}`);
    }
    if (profile && !storedProfile?.apiKey && !headers.has("x-paperclip-actor-profile")) {
      headers.set("x-paperclip-actor-profile", profile);
    }
    return headers;
  };

  const requestJson = async <T>(reqPath: string, init: RequestInit = {}): Promise<T> => {
    const url = `${apiBase}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;
    const headers = buildHeaders(init.headers);
    if (init.body !== undefined && typeof init.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (!headers.has("accept")) {
      headers.set("accept", "application/json");
    }
    const res = await fetch(url, { ...init, headers });
    if (!res.ok) {
      throw await parseFetchError(res);
    }
    if (res.status === 204) {
      return null as T;
    }
    return (await res.json()) as T;
  };

  let cachedCompanyId: string | null = null;
  const resolveCompanyId = async (): Promise<string> => {
    if (cachedCompanyId) return cachedCompanyId;
    if (company && UUID_RE.test(company)) {
      cachedCompanyId = company.toLowerCase();
      return cachedCompanyId;
    }
    const qs = company ? `?company=${encodeURIComponent(company)}` : "";
    const resolved = await requestJson<CompanyResolutionView>(`/api/companies/resolve-default${qs}`, {
      method: "GET",
    });
    cachedCompanyId = resolved.id;
    return resolved.id;
  };

  const uploadIssueAttachments = async (
    resolvedCompanyId: string,
    issueId: string,
    files: string[],
  ): Promise<unknown[]> => {
    const uploaded: unknown[] = [];
    for (const filePath of files) {
      const resolvedPath = path.resolve(filePath);
      const bytes = fs.readFileSync(resolvedPath);
      const form = new FormData();
      const mimeType = inferContentTypeFromPath(resolvedPath) ?? "application/octet-stream";
      form.set("file", new Blob([bytes], { type: mimeType }), path.basename(resolvedPath));
      const url = `${apiBase}/api/companies/${encodeURIComponent(resolvedCompanyId)}/issues/${encodeURIComponent(issueId)}/attachments`;
      const headers = buildHeaders();
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: form,
      });
      if (!res.ok) {
        throw await parseFetchError(res);
      }
      uploaded.push(await res.json());
    }
    return uploaded;
  };

  // Pass a non-existent homeDir only when storedProfile wasn't used, or pass explicit apiKey/profile:
  // Note: when storedProfile?.apiKey was found in store.ts, we already placed it in apiKey above!
  const client = paperclip({
    apiBase,
    apiKey,
    company,
    profile: storedProfile?.apiKey ? null : profile,
  });

  return {
    client,
    apiBase,
    apiKey,
    company,
    profile,
    quiet: Boolean(opts.quiet),
    json: Boolean(opts.json),
    resolveCompanyId,
    requestJson,
    uploadIssueAttachments,
  };
}

export function isScriptOutput(opts: { quiet?: boolean; json?: boolean }): boolean {
  return !opts.json && (Boolean(opts.quiet) || !process.stdout.isTTY);
}

export function handleBoardError(error: unknown, opts: { json?: boolean } = {}): never {
  let code = "cli_error";
  let message = error instanceof Error ? error.message : String(error);
  let next: string[] | undefined;

  if (error instanceof PaperclipError) {
    code = error.code;
    message = error.message;
    next = error.next;
  } else if (error instanceof ApiRequestError) {
    code = `http_${error.status}`;
    message = error.message;
  }

  if (opts.json) {
    console.error(
      JSON.stringify({
        error: code,
        message,
        ...(next && next.length > 0 ? { next } : {}),
      }),
    );
    process.exit(1);
  }

  console.error(pc.red(`Error (${code}): ${message}`));
  if (next && next.length > 0) {
    for (const suggestion of next) {
      console.error(pc.dim(`  next: ${suggestion}`));
    }
  }
  process.exit(1);
}
