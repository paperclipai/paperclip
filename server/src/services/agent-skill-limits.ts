import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PAPERCLIP_EXECUTION_PROMPT } from "../vendor/paperclip-runner/index.js";

export const RECOMMENDED_MAX_PINNED_SKILLS = 10;
export const AGENT_SKILL_LIMIT_EXCEEDED_CODE = "agent_skill_limit_exceeded" as const;

export interface ProviderSkillLimitPolicy {
  label: string;
  maxSkills?: number;
  maxTotalFiles?: number;
  maxTotalBytes?: number;
  requireUtf8Text?: boolean;
}

export const PROVIDER_SKILL_LIMITS: Record<string, ProviderSkillLimitPolicy> = {
  aws_agentcore: {
    label: "AWS AgentCore",
    // MAX_CONTEXT_SKILL_SOURCES = 50 (1 reserved for instructions).
    maxSkills: 49,
  },
  claude_managed: {
    label: "Claude Managed Agents",
    // MAX_MANAGED_SKILL_ATTACHMENTS = 500 (1 reserved for instructions), 32 MiB aggregate.
    maxSkills: 499,
    maxTotalBytes: 32 * 1024 * 1024,
  },
  cursor_cloud: {
    label: "Cursor Cloud",
    // Inline prompt asset limits in cursor-cloud/inline-assets.ts.
    maxTotalFiles: 1024,
    maxTotalBytes: 1024 * 1024,
    requireUtf8Text: true,
  },
};

export interface AgentSkillLimitViolation {
  ok: false;
  code: typeof AGENT_SKILL_LIMIT_EXCEEDED_CODE;
  provider: string;
  limit: number | "utf8_text";
  current: number | string;
  error: string;
}

export type AgentSkillLimitCheckResult = { ok: true } | AgentSkillLimitViolation;

export interface ValidateAgentSkillLimitsInput {
  adapterType: string;
  adapterConfig: Record<string, unknown>;
  desiredSkills: string[];
  runtimeSkillEntries: Array<{ key: string; runtimeName?: string | null; source?: string | null }>;
  connectionInstructionsText?: string | null;
  instructionSources?: string[];
}

export function providerNeedsAssetInspection(
  adapterType: string,
  adapterConfig: Record<string, unknown>,
): boolean {
  const policy = getProviderSkillLimits(resolveNativeRunnerProvider(adapterType, adapterConfig));
  if (!policy) return false;
  return (
    policy.maxTotalFiles !== undefined ||
    policy.maxTotalBytes !== undefined ||
    policy.requireUtf8Text === true
  );
}

const IGNORED_INSTRUCTION_FILE_NAMES = new Set([".DS_Store", "Thumbs.db", "Desktop.ini"]);
const IGNORED_INSTRUCTION_DIRECTORY_NAMES = new Set([
  ".git",
  ".nox",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  ".venv",
  "__pycache__",
  "node_modules",
  "venv",
]);
// Matches company-skills.ts local skill inventory exclusions.
const IGNORED_SKILL_DIRECTORY_NAMES = new Set([".git", "node_modules"]);
// Fixed wrapper + execution prompt overhead in cursorCloudInlineInstructions().
const CURSOR_CLOUD_INLINE_ENVELOPE_OVERHEAD_BYTES =
  512 + Buffer.byteLength(PAPERCLIP_EXECUTION_PROMPT, "utf8");

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
}

export function resolveNativeRunnerProvider(
  adapterType: string,
  adapterConfig: Record<string, unknown>,
): string | null {
  if (adapterType !== "paperclip_runner") return null;
  const raw = adapterConfig.provider;
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function getProviderSkillLimits(provider: string | null): ProviderSkillLimitPolicy | null {
  if (!provider) return null;
  return PROVIDER_SKILL_LIMITS[provider] ?? null;
}

function isUtf8TextBuffer(buffer: Buffer): boolean {
  if (buffer.includes(0)) return false;
  try {
    utf8Decoder.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function resolveInstructionPaths(
  adapterConfig: Record<string, unknown>,
  explicitSources?: string[],
): string[] {
  const candidates: string[] = [];
  if (explicitSources) {
    for (const source of explicitSources) {
      if (typeof source === "string" && source.trim()) candidates.push(path.resolve(source.trim()));
    }
  }
  const rootPath =
    typeof adapterConfig.instructionsRootPath === "string" && adapterConfig.instructionsRootPath.trim()
      ? path.resolve(adapterConfig.instructionsRootPath.trim())
      : null;
  const filePath =
    typeof adapterConfig.instructionsFilePath === "string" && adapterConfig.instructionsFilePath.trim()
      ? path.resolve(adapterConfig.instructionsFilePath.trim())
      : null;

  if (rootPath) candidates.push(rootPath);
  if (
    filePath &&
    (!rootPath || (filePath !== rootPath && !filePath.startsWith(`${rootPath}${path.sep}`)))
  ) {
    candidates.push(filePath);
  }
  return Array.from(new Set(candidates));
}

interface BudgetState {
  totalFiles: number;
  totalBytes: number;
  renderedBytes: number;
}

/**
 * Bounded streaming asset inspector. Enforces file-count, byte-size, and UTF-8
 * text budgets incrementally during traversal and aborts as soon as any cap is
 * exceeded without buffering the directory tree in memory.
 */
async function inspectAssetPathBounded(params: {
  targetPath: string;
  provider: string;
  policy: ProviderSkillLimitPolicy;
  state: BudgetState;
  labelPrefix: string;
  virtualPathPrefix: string;
  subject: "instructions" | "skills";
}): Promise<AgentSkillLimitViolation | null> {
  const { targetPath, provider, policy, state, labelPrefix, virtualPathPrefix, subject } = params;
  let rootStat;
  try {
    rootStat = await lstat(targetPath);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink()) return null;

  const checkFile = async (filePath: string, relativePath: string, size: number): Promise<AgentSkillLimitViolation | null> => {
    state.totalFiles += 1;
    if (policy.maxTotalFiles !== undefined && state.totalFiles > policy.maxTotalFiles) {
      return {
        ok: false,
        code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
        provider,
        limit: policy.maxTotalFiles,
        current: state.totalFiles,
        error: `${subject === "instructions" ? "Agent instructions and pinned skills" : "Pinned skills"} exceed ${policy.label}'s file limit (${state.totalFiles} files; maximum is ${policy.maxTotalFiles}). Unpin large skills so they stay in the on-demand library.`,
      };
    }

    state.totalBytes += size;
    if (policy.maxTotalBytes !== undefined && state.totalBytes > policy.maxTotalBytes) {
      return {
        ok: false,
        code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
        provider,
        limit: policy.maxTotalBytes,
        current: state.totalBytes,
        error: `${subject === "instructions" ? "Agent instructions and pinned skills" : "Pinned skills"} exceed ${policy.label}'s size limit (${formatMiB(state.totalBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
      };
    }

    if (policy.requireUtf8Text) {
      let content: Buffer;
      try {
        content = await readFile(filePath);
      } catch {
        return null;
      }
      if (!isUtf8TextBuffer(content)) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: "utf8_text",
          current: `${labelPrefix}/${relativePath}`,
          error:
            subject === "instructions"
              ? `${policy.label} only supports UTF-8 text files, but agent instructions contain a binary or non-UTF-8 file (${relativePath}).`
              : `${policy.label} only supports UTF-8 text files in pinned skills, but "${labelPrefix}" contains a binary or non-UTF-8 file (${relativePath}). Unpin this skill to keep it in the library.`,
        };
      }
      if (policy.maxTotalBytes !== undefined) {
        const text = utf8Decoder.decode(content);
        const normalizedRelative = relativePath.split(path.sep).join("/");
        const virtualPath = `${virtualPathPrefix}/${normalizedRelative}`;
        state.renderedBytes += Buffer.byteLength(JSON.stringify({ path: virtualPath, text }), "utf8") + 1;
        if (state.renderedBytes > policy.maxTotalBytes) {
          return {
            ok: false,
            code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
            provider,
            limit: policy.maxTotalBytes,
            current: state.renderedBytes,
            error: `${subject === "instructions" ? "Agent instructions and pinned skills" : "Pinned skills"} exceed ${policy.label}'s inline payload limit (${formatMiB(state.renderedBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
          };
        }
      }
    }

    return null;
  };

  if (rootStat.isFile()) {
    return checkFile(targetPath, path.basename(targetPath), rootStat.size);
  }
  if (!rootStat.isDirectory()) return null;

  const ignoredDirs =
    subject === "instructions" ? IGNORED_INSTRUCTION_DIRECTORY_NAMES : IGNORED_SKILL_DIRECTORY_NAMES;
  const ignoredFiles = subject === "instructions" ? IGNORED_INSTRUCTION_FILE_NAMES : null;

  const queue: string[] = [targetPath];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (ignoredDirs.has(entry.name)) continue;
        queue.push(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || ignoredFiles?.has(entry.name)) continue;

      const filePath = path.join(dir, entry.name);
      let fileStat;
      try {
        fileStat = await lstat(filePath);
      } catch {
        continue;
      }
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;

      const violation = await checkFile(filePath, path.relative(targetPath, filePath), fileStat.size);
      if (violation) return violation;
    }
  }

  return null;
}

export async function validateAgentSkillLimits(
  input: ValidateAgentSkillLimitsInput,
): Promise<AgentSkillLimitCheckResult> {
  const provider = resolveNativeRunnerProvider(input.adapterType, input.adapterConfig);
  const policy = getProviderSkillLimits(provider);
  if (!provider || !policy) return { ok: true };

  const uniqueDesiredKeys = Array.from(new Set(input.desiredSkills));
  // Removing all pinned skills is always allowed.
  if (uniqueDesiredKeys.length === 0) return { ok: true };

  if (policy.maxSkills !== undefined && uniqueDesiredKeys.length > policy.maxSkills) {
    return {
      ok: false,
      code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
      provider,
      limit: policy.maxSkills,
      current: uniqueDesiredKeys.length,
      error: `Too many pinned skills for ${policy.label} (${uniqueDesiredKeys.length} selected; maximum is ${policy.maxSkills}). Unpin skills you don't need always-on — agents can still discover library skills on demand.`,
    };
  }

  const needsAssetInspection =
    policy.maxTotalFiles !== undefined ||
    policy.maxTotalBytes !== undefined ||
    policy.requireUtf8Text === true;

  if (!needsAssetInspection) return { ok: true };

  const state: BudgetState = {
    totalFiles: 0,
    totalBytes: 0,
    renderedBytes: policy.requireUtf8Text ? CURSOR_CLOUD_INLINE_ENVELOPE_OVERHEAD_BYTES : 0,
  };

  // Account for generated connection instructions (e.g. authorized app/MCP connection guidance)
  // that runtime delivery appends alongside agent instructions and skills.
  const connectionInstructionsFromConfig =
    input.adapterConfig.paperclipConnectionInstructions &&
    typeof input.adapterConfig.paperclipConnectionInstructions === "object" &&
    !Array.isArray(input.adapterConfig.paperclipConnectionInstructions) &&
    typeof (input.adapterConfig.paperclipConnectionInstructions as { text?: unknown }).text === "string"
      ? (input.adapterConfig.paperclipConnectionInstructions as { text: string }).text
      : null;
  const connectionInstructionsText =
    typeof input.connectionInstructionsText === "string" && input.connectionInstructionsText.length > 0
      ? input.connectionInstructionsText
      : connectionInstructionsFromConfig;
  if (connectionInstructionsText) {
    const connBytes = Buffer.byteLength(connectionInstructionsText, "utf8");
    state.totalBytes += connBytes;
    if (policy.requireUtf8Text) {
      state.renderedBytes += connBytes + 2;
    }
    const effectiveBytes = Math.max(state.totalBytes, state.renderedBytes);
    if (policy.maxTotalBytes !== undefined && effectiveBytes > policy.maxTotalBytes) {
      return {
        ok: false,
        code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
        provider,
        limit: policy.maxTotalBytes,
        current: effectiveBytes,
        error: `Agent instructions, connection instructions, and pinned skills exceed ${policy.label}'s size limit (${formatMiB(effectiveBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
      };
    }
  }

  // Providers share file/byte/UTF-8 budgets across agent instructions and pinned skills.
  const instructionPaths = resolveInstructionPaths(input.adapterConfig, input.instructionSources);
  for (const instructionPath of instructionPaths) {
    const violation = await inspectAssetPathBounded({
      targetPath: instructionPath,
      provider,
      policy,
      state,
      labelPrefix: "instructions",
      virtualPathPrefix: "instructions",
      subject: "instructions",
    });
    if (violation) return violation;
  }

  // Account for legacy inline prompt templates when no on-disk instruction files were found.
  if (state.totalFiles === 0) {
    const inlinePrompts = [
      input.adapterConfig.promptTemplate,
      input.adapterConfig.bootstrapPromptTemplate,
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
    if (inlinePrompts.length > 0) {
      state.totalFiles += 1;
      for (const prompt of inlinePrompts) {
        const promptBytes = Buffer.byteLength(prompt, "utf8");
        state.totalBytes += promptBytes;
        if (policy.requireUtf8Text) {
          state.renderedBytes += promptBytes;
        }
      }
      const effectiveBytes = Math.max(state.totalBytes, state.renderedBytes);
      if (policy.maxTotalBytes !== undefined && effectiveBytes > policy.maxTotalBytes) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: policy.maxTotalBytes,
          current: effectiveBytes,
          error: `Agent instructions and pinned skills exceed ${policy.label}'s size limit (${formatMiB(effectiveBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
        };
      }
    }
  }

  const desiredKeySet = new Set(uniqueDesiredKeys);
  const entriesByKey = new Map<string, { key: string; runtimeName?: string | null; source?: string | null }>();
  for (const entry of input.runtimeSkillEntries) {
    if (desiredKeySet.has(entry.key) && !entriesByKey.has(entry.key)) {
      entriesByKey.set(entry.key, entry);
    }
  }

  for (const key of uniqueDesiredKeys) {
    const entry = entriesByKey.get(key);
    if (!entry?.source) continue;
    const runtimeLabel =
      typeof entry.runtimeName === "string" && entry.runtimeName.trim().length > 0
        ? entry.runtimeName.trim()
        : key;
    const violation = await inspectAssetPathBounded({
      targetPath: entry.source,
      provider,
      policy,
      state,
      labelPrefix: key,
      virtualPathPrefix: `skills/${runtimeLabel}`,
      subject: "skills",
    });
    if (violation) return violation;
  }

  return { ok: true };
}
