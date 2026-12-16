import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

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
  runtimeSkillEntries: Array<{ key: string; source?: string | null }>;
  /**
   * Exported instruction files from `agentInstructionsService.exportFiles(agent)`
   * (preferred over raw directory scanning because it respects managed storage,
   * legacy templates, and native export exclusions).
   */
  instructionFiles?: Record<string, string> | null;
  instructionSources?: string[];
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

async function collectAssetFiles(
  targetPath: string,
  options?: { excludeIgnoredInstructionEntries?: boolean },
): Promise<Array<{ filePath: string; relativePath: string }> | null> {
  let targetStat;
  try {
    targetStat = await lstat(targetPath);
  } catch {
    return null;
  }
  if (targetStat.isFile()) {
    return [{ filePath: targetPath, relativePath: path.basename(targetPath) }];
  }
  if (!targetStat.isDirectory()) return null;

  const excludeIgnored = options?.excludeIgnoredInstructionEntries === true;
  const files: Array<{ filePath: string; relativePath: string }> = [];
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
      if (excludeIgnored) {
        if (entry.isDirectory() && IGNORED_INSTRUCTION_DIRECTORY_NAMES.has(entry.name)) continue;
        if (entry.isFile() && IGNORED_INSTRUCTION_FILE_NAMES.has(entry.name)) continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile()) {
        files.push({ filePath: fullPath, relativePath: path.relative(targetPath, fullPath) });
      }
    }
  }
  return files;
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

export async function validateAgentSkillLimits(
  input: ValidateAgentSkillLimitsInput,
): Promise<AgentSkillLimitCheckResult> {
  const provider = resolveNativeRunnerProvider(input.adapterType, input.adapterConfig);
  const policy = getProviderSkillLimits(provider);
  if (!provider || !policy) return { ok: true };

  const uniqueDesiredKeys = Array.from(new Set(input.desiredSkills));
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

  if (!needsAssetInspection || uniqueDesiredKeys.length === 0) {
    return { ok: true };
  }

  const desiredKeySet = new Set(uniqueDesiredKeys);
  const entriesByKey = new Map<string, { key: string; source?: string | null }>();
  for (const entry of input.runtimeSkillEntries) {
    if (desiredKeySet.has(entry.key) && !entriesByKey.has(entry.key)) {
      entriesByKey.set(entry.key, entry);
    }
  }

  let totalFiles = 0;
  let totalBytes = 0;

  // Providers share file/byte/UTF-8 budgets across agent instructions and pinned skills.
  // Prefer the exported instruction files (which already mirror native export exclusions
  // like .git, node_modules, and Python caches and include managed/legacy templates).
  if (input.instructionFiles && typeof input.instructionFiles === "object") {
    const sortedEntries = Object.entries(input.instructionFiles).sort(([a], [b]) => a.localeCompare(b));
    for (const [relativePath, content] of sortedEntries) {
      totalFiles += 1;
      if (policy.maxTotalFiles !== undefined && totalFiles > policy.maxTotalFiles) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: policy.maxTotalFiles,
          current: totalFiles,
          error: `Agent instructions and pinned skills exceed ${policy.label}'s file limit (${totalFiles} files; maximum is ${policy.maxTotalFiles}). Unpin large skills so they stay in the on-demand library.`,
        };
      }
      const contentBytes = Buffer.byteLength(content, "utf8");
      totalBytes += contentBytes;
      if (policy.maxTotalBytes !== undefined && totalBytes > policy.maxTotalBytes) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: policy.maxTotalBytes,
          current: totalBytes,
          error: `Agent instructions and pinned skills exceed ${policy.label}'s size limit (${formatMiB(totalBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
        };
      }
      if (policy.requireUtf8Text && content.includes("\0")) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: "utf8_text",
          current: `instructions/${relativePath}`,
          error: `${policy.label} only supports UTF-8 text files, but agent instructions contain a binary or non-UTF-8 file (${relativePath}).`,
        };
      }
    }
  } else {
    const instructionPaths = resolveInstructionPaths(input.adapterConfig, input.instructionSources);
    for (const instructionPath of instructionPaths) {
      const files = await collectAssetFiles(instructionPath, { excludeIgnoredInstructionEntries: true });
      if (!files) continue;
      for (const { filePath, relativePath } of files) {
        totalFiles += 1;
        if (policy.maxTotalFiles !== undefined && totalFiles > policy.maxTotalFiles) {
          return {
            ok: false,
            code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
            provider,
            limit: policy.maxTotalFiles,
            current: totalFiles,
            error: `Agent instructions and pinned skills exceed ${policy.label}'s file limit (${totalFiles} files; maximum is ${policy.maxTotalFiles}). Unpin large skills so they stay in the on-demand library.`,
          };
        }

        let fileStat;
        try {
          fileStat = await lstat(filePath);
        } catch {
          continue;
        }
        totalBytes += fileStat.size;
        if (policy.maxTotalBytes !== undefined && totalBytes > policy.maxTotalBytes) {
          return {
            ok: false,
            code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
            provider,
            limit: policy.maxTotalBytes,
            current: totalBytes,
            error: `Agent instructions and pinned skills exceed ${policy.label}'s size limit (${formatMiB(totalBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
          };
        }

        if (policy.requireUtf8Text) {
          let content: Buffer;
          try {
            content = await readFile(filePath);
          } catch {
            continue;
          }
          if (!isUtf8TextBuffer(content)) {
            return {
              ok: false,
              code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
              provider,
              limit: "utf8_text",
              current: `instructions/${relativePath}`,
              error: `${policy.label} only supports UTF-8 text files, but agent instructions contain a binary or non-UTF-8 file (${relativePath}).`,
            };
          }
        }
      }
    }
  }

  for (const key of uniqueDesiredKeys) {
    const entry = entriesByKey.get(key);
    if (!entry?.source) continue;
    const files = await collectAssetFiles(entry.source);
    if (!files) continue;

    for (const { filePath, relativePath } of files) {
      totalFiles += 1;
      if (policy.maxTotalFiles !== undefined && totalFiles > policy.maxTotalFiles) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: policy.maxTotalFiles,
          current: totalFiles,
          error: `Pinned skills exceed ${policy.label}'s file limit (${totalFiles} files; maximum is ${policy.maxTotalFiles}). Unpin large skills so they stay in the on-demand library.`,
        };
      }

      let fileStat;
      try {
        fileStat = await lstat(filePath);
      } catch {
        continue;
      }

      totalBytes += fileStat.size;
      if (policy.maxTotalBytes !== undefined && totalBytes > policy.maxTotalBytes) {
        return {
          ok: false,
          code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
          provider,
          limit: policy.maxTotalBytes,
          current: totalBytes,
          error: `Pinned skills exceed ${policy.label}'s size limit (${formatMiB(totalBytes)}; maximum is ${formatMiB(policy.maxTotalBytes)}). Unpin large skills so they stay in the on-demand library.`,
        };
      }

      if (policy.requireUtf8Text) {
        let content: Buffer;
        try {
          content = await readFile(filePath);
        } catch {
          continue;
        }
        if (!isUtf8TextBuffer(content)) {
          return {
            ok: false,
            code: AGENT_SKILL_LIMIT_EXCEEDED_CODE,
            provider,
            limit: "utf8_text",
            current: `${key}/${relativePath}`,
            error: `${policy.label} only supports UTF-8 text files in pinned skills, but "${key}" contains a binary or non-UTF-8 file (${relativePath}). Unpin this skill to keep it in the library.`,
          };
        }
      }
    }
  }

  return { ok: true };
}
