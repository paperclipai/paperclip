import type { QualifiedAcpxAgent } from "./qualified-profiles.js";

export const ACPX_AUTH_JSON_FILE_ENV = "PAPERCLIP_ACPX_AUTH_JSON_FILE";

export const ACPX_CREDENTIAL_FILE_AGENTS: readonly QualifiedAcpxAgent[] = ["codex", "grok", "antigravity"];

export function supportsAcpxCredentialFile(agent: QualifiedAcpxAgent): boolean {
  return ACPX_CREDENTIAL_FILE_AGENTS.includes(agent);
}

const CONFLICTING_CREDENTIAL_SOURCES: Readonly<Partial<Record<QualifiedAcpxAgent, readonly string[]>>> = {
  codex: ["PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET", "OPENAI_API_KEY", "CODEX_API_KEY"],
  antigravity: ["PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET", "GEMINI_API_KEY"],
  grok: ["PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET", "XAI_API_KEY"],
};

export function assertAcpxCredentialFileAdmissible(
  environment: NodeJS.ProcessEnv | undefined,
  agent: QualifiedAcpxAgent,
): string | undefined {
  const file = acpxCredentialFileSourcePath(environment);
  if (file === undefined) return undefined;
  if (!supportsAcpxCredentialFile(agent)) {
    throw new Error("Managed credential files require a supported ACPX profile");
  }
  if ((CONFLICTING_CREDENTIAL_SOURCES[agent] ?? []).some(name => nonEmpty(environment?.[name]))) {
    throw new Error("Managed credential file source is ambiguous");
  }
  return file;
}

export function acpxCredentialFileSourcePath(environment: NodeJS.ProcessEnv | undefined): string | undefined {
  const value = environment?.[ACPX_AUTH_JSON_FILE_ENV];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

const GROK_IDENTITY_KEY = /^(?:.+::[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|cursor::[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

function parseJsonObject(bytes: Buffer, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`${label} credential is malformed`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} credential is malformed`);
  }
  return value as Record<string, unknown>;
}

const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;

export function validateGrokAuthDocument(bytes: Buffer): void {
  const entries = Object.entries(parseJsonObject(bytes, "Grok"));
  const [identity, auth] = entries[0] ?? [];
  if (entries.length !== 1 || !GROK_IDENTITY_KEY.test(identity ?? "") ||
    auth === null || typeof auth !== "object" || Array.isArray(auth) ||
    !nonEmpty((auth as Record<string, unknown>).key) ||
    !nonEmpty((auth as Record<string, unknown>).refresh_token)) {
    throw new Error("Grok credential is malformed");
  }
}

export function validateCodexAuthDocument(bytes: Buffer): void {
  const value = parseJsonObject(bytes, "Codex");
  if (nonEmpty(value.OPENAI_API_KEY)) return;
  const tokens = value.tokens;
  if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) {
    throw new Error("Codex credential is malformed");
  }
  const record = tokens as Record<string, unknown>;
  if (!nonEmpty(record.account_id) || !["id_token", "access_token", "refresh_token"].some(key => nonEmpty(record[key]))) {
    throw new Error("Codex credential is malformed");
  }
}
