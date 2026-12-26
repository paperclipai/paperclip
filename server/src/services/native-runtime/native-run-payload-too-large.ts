export const NATIVE_RUN_PAYLOAD_TOO_LARGE = "native_run_payload_too_large" as const;

/** A submitted command exceeded the durable journal size bound; only shrinking the input fixes it. */
export const NATIVE_COMMAND_PAYLOAD_TOO_LARGE = "native_command_payload_too_large" as const;

/**
 * PostgreSQL POSIX case-insensitive regex (`~*`) matching historical failed runs
 * whose `errorCode` predates `native_run_payload_too_large` classification.
 */
export const NATIVE_RUN_CONFIGURATION_LIMIT_SQL_PATTERN =
  "(AgentCore context exceeds the (Harness skill-source|aggregate (file|byte)) limit"
  + "|managed runtime context exceeds the (provider skill|aggregate file|aggregate byte) limit"
  + "|Cursor Cloud (asset is binary|instructions are empty or exceed|instruction/skill assets exceed|asset is unsupported or exceeds|rendered instruction/skill payload exceeds)"
  + "|The encoded Cursor Cloud request exceeds the client limit"
  + "|Codex arguments exceed the bounded launch contract"
  + "|Codex instructions exceed the 1 MiB limit"
  + "|ACPX system instructions exceed their bounded contract"
  + "|ACPX sidecar request exceeds the frame limit"
  + "|(Codex )?authorized tool set exceeds the operation limit"
  + "|Codex tool input schema exceeds the 1 MiB limit"
  + "|runtime context[^\\n]*exceeds"
  + "|runner_skill_"
  + "|durable_prp_canonical_json_too_large"
  + "|command_payload_too_large"
  + "|native_run_payload_too_large)";

export const NATIVE_RUN_PAYLOAD_TOO_LARGE_ACTION =
  "This agent's setup is too large to start. Shorten its instructions or unpin unused skills, then press Retry.";

const CONFIGURATION_LIMIT_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  message: string;
  manageSkills: boolean;
}> = [
  {
    pattern: /AgentCore context exceeds the Harness skill-source limit/i,
    message:
      "This agent has too many pinned skills for AWS AgentCore (maximum 49). Unpin skills this agent does not need every run—it can still find library skills on demand—then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /AgentCore context exceeds the aggregate (?:file|byte) limit/i,
    message:
      "This agent's pinned skills and instructions exceed the AWS AgentCore size limit. Unpin large skills or trim supporting files, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /managed runtime context exceeds the (?:provider skill|aggregate file|aggregate byte) limit/i,
    message:
      "This agent's pinned skills and instructions exceed the Claude Managed limit (up to 499 skills and 32 MiB total). Unpin skills this agent does not need, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /Cursor Cloud asset is binary/i,
    message:
      "One of this agent's pinned skills contains a binary file, which Cursor Cloud does not support. Unpin that skill or remove the binary file, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /Cursor Cloud (?:instructions are empty or exceed|instruction\/skill assets exceed|asset is unsupported or exceeds|rendered instruction\/skill payload exceeds)|The encoded Cursor Cloud request exceeds the client limit/i,
    message:
      "This agent's pinned skills and instructions exceed Cursor Cloud's 1 MiB / 1,024-file inline limit. Unpin skills this agent does not need or shorten its instructions, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /Codex arguments exceed the bounded launch contract/i,
    message:
      "This agent's launch configuration exceeds Codex's argument limit, usually because too many skills are pinned. Unpin skills this agent does not need every run, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /Codex instructions exceed the 1 MiB limit|ACPX system instructions exceed their bounded contract/i,
    message:
      "This agent's instructions exceed the 1 MiB provider limit. Shorten the agent's instructions, then press Retry.",
    manageSkills: false,
  },
  {
    pattern: /ACPX sidecar request exceeds the frame limit/i,
    message:
      "This agent's skills, instructions, and connected tools together exceed the 1 MiB session startup limit. Shorten the instructions or unpin unused skills, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /(?:Codex )?authorized tool set exceeds the operation limit/i,
    message: "Paperclip included too many tools for this run to start. If Retry fails again, report this run to support.",
    manageSkills: false,
  },
  {
    pattern: /Codex tool input schema exceeds the 1 MiB limit/i,
    message: "One tool's input definition exceeds the 1 MiB limit for Codex. Report this run to support.",
    manageSkills: false,
  },
  {
    pattern: /runtime context\b[^\n]*\bexceeds|\brunner_skill_/i,
    message:
      "One of this agent's pinned skills exceeds the runtime bundle limit (64 MiB or 10,000 files per skill). Unpin or trim the oversized skill, then press Retry.",
    manageSkills: true,
  },
  {
    pattern: /durable_prp_canonical_json_too_large|command_payload_too_large|\bnative_run_payload_too_large\b/,
    message: NATIVE_RUN_PAYLOAD_TOO_LARGE_ACTION,
    manageSkills: true,
  },
];

function matchConfigurationLimitPattern(error: unknown, depth = 0): { message: string; manageSkills: boolean } | null {
  if (typeof error === "string") {
    for (const entry of CONFIGURATION_LIMIT_PATTERNS) {
      if (entry.pattern.test(error)) return { message: entry.message, manageSkills: entry.manageSkills };
    }
    return null;
  }
  if (!error || typeof error !== "object" || depth > 5) return null;
  const value = error as { cause?: unknown; errors?: unknown; message?: unknown };
  if (typeof value.message === "string") {
    const matched = matchConfigurationLimitPattern(value.message, depth + 1);
    if (matched) return matched;
  }
  const causeMatch = matchConfigurationLimitPattern(value.cause, depth + 1);
  if (causeMatch) return causeMatch;
  if (Array.isArray(value.errors)) {
    for (const item of value.errors.slice(0, 3)) {
      const itemMatch = matchConfigurationLimitPattern(item, depth + 1);
      if (itemMatch) return itemMatch;
    }
  }
  return null;
}

const COMMAND_JOURNAL_BOUND = /command journal bound exceeded: command_payload_too_large/i;

export function isNativeCommandJournalBound(error: unknown, depth = 0): boolean {
  if (typeof error === "string") return COMMAND_JOURNAL_BOUND.test(error);
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as { cause?: unknown; errors?: unknown; message?: unknown };
  if (typeof value.message === "string" && COMMAND_JOURNAL_BOUND.test(value.message)) return true;
  return isNativeCommandJournalBound(value.cause, depth + 1)
    || (Array.isArray(value.errors) && value.errors.slice(0, 3).some(item => isNativeCommandJournalBound(item, depth + 1)));
}

export function isNativeRunPayloadTooLarge(error: unknown, depth = 0): boolean {
  return matchConfigurationLimitPattern(error, depth) !== null;
}

/**
 * Returns closed, plain-language user guidance for a run configuration/skill
 * limit failure. Never echoes raw error text, internal IDs, or stack traces.
 */
export function describeNativeRunConfigurationLimit(error: unknown): { message: string; manageSkills: boolean } {
  return matchConfigurationLimitPattern(error) ?? {
    message: NATIVE_RUN_PAYLOAD_TOO_LARGE_ACTION,
    manageSkills: true,
  };
}
