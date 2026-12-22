import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import { readAdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { HOST_PROCESS_RESTRICTED_CODE, hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import {
  asString,
  ensureCommandResolvable,
  ensurePathInEnv,
  isForbiddenConfigEnvKey,
  parseObject,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
  applyVibeIsolationEnv,
  MINIMUM_VIBE_VERSION,
  resolveDefaultVibeHome,
  resolveVibeApprovalPolicy,
  resolveVibeCommand,
  resolveVibeModel,
  resolveVibeThinking,
} from "./config.js";

const execFileAsync = promisify(execFile);
const REQUIRED_VIBE_FLAGS = [
  "--prompt-file",
  "--output",
  "--output-dir",
  "--workdir",
  "--approval-policy",
  "--trust",
  "--model",
  "--thinking",
  "--resume",
  "--session-id",
] as const;

function parseVersion(output: string): [number, number, number] | null {
  const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionAtLeast(actual: [number, number, number], minimum: [number, number, number]): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  if (await hostProcessesRestricted()) {
    checks.push({
      code: HOST_PROCESS_RESTRICTED_CODE,
      level: "error",
      message: "This instance runs agents only in the managed sandbox, which the Vibe local adapter does not support.",
    });
    return {
      adapterType: "vibe_local",
      status: "fail",
      checks,
      testedAt: new Date().toISOString(),
    };
  }
  const config = parseObject(ctx.config);
  const command = resolveVibeCommand(config);
  const cwd = asString(config.cwd, "").trim() || process.cwd();
  const model = resolveVibeModel(config);
  const thinking = resolveVibeThinking(config);
  const approvalPolicy = resolveVibeApprovalPolicy(config);
  const configuredVibeHome = asString(config.vibeHome, "").trim();
  const executionTarget = readAdapterExecutionTarget({ executionTarget: ctx.executionTarget });
  const invalidTarget = Boolean(ctx.executionTarget !== undefined && ctx.executionTarget !== null && !executionTarget);
  if (executionTarget?.kind === "remote" || invalidTarget) {
    checks.push({
      code: "vibe_remote_target_unsupported",
      level: "error",
      message: "The Vibe local adapter only probes and runs on the local host; remote execution targets are not supported.",
    });
    return {
      adapterType: "vibe_local",
      status: "fail",
      checks,
      testedAt: new Date().toISOString(),
    };
  }

  if (path.isAbsolute(cwd)) {
    const stats = await fs.stat(cwd).catch(() => null);
    if (stats?.isDirectory()) {
      checks.push({
        code: "vibe_cwd_valid",
        level: "info",
        message: `Working directory is valid: ${cwd}`,
      });
    } else {
      checks.push({
        code: "vibe_cwd_invalid",
        level: "error",
        message: `Working directory does not exist or is not a directory: ${cwd}`,
      });
    }
  } else {
    checks.push({
      code: "vibe_cwd_invalid",
      level: "error",
      message: `Working directory must be an absolute path: ${cwd}`,
    });
  }

  const env: NodeJS.ProcessEnv = sanitizeInheritedPaperclipEnv(process.env);
  for (const [key, value] of Object.entries(parseObject(config.env))) {
    if (typeof value === "string" && !isForbiddenConfigEnvKey(key)) env[key] = value;
  }
  const probeVibeHome = configuredVibeHome
    ? path.resolve(configuredVibeHome)
    : resolveDefaultVibeHome(ctx.companyId, "environment-probe");
  applyVibeIsolationEnv(env, probeVibeHome);
  const probeEnv = ensurePathInEnv(env);
  let commandResolvable = false;
  try {
    await ensureCommandResolvable(command, cwd, probeEnv);
    commandResolvable = true;
    checks.push({
      code: "vibe_command_resolvable",
      level: "info",
      message: `Vibe CLI command resolves: ${command}`,
    });
  } catch (err) {
    checks.push({
      code: "vibe_command_missing",
      level: "error",
      message: err instanceof Error ? err.message : String(err),
      hint: "Install the vibe CLI or set command / PAPERCLIP_VIBE_CLI_PATH to its absolute path.",
    });
  }

  if (commandResolvable) {
    try {
      const [{ stdout: versionOutput }, { stdout: helpOutput }] = await Promise.all([
        execFileAsync(command, ["--version"], { cwd, env: probeEnv, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 }),
        execFileAsync(command, ["--help"], { cwd, env: probeEnv, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 }),
      ]);
      const actualVersion = parseVersion(String(versionOutput));
      const minimumVersion = parseVersion(MINIMUM_VIBE_VERSION)!;
      if (!actualVersion || !versionAtLeast(actualVersion, minimumVersion)) {
        checks.push({
          code: "vibe_version_unsupported",
          level: "error",
          message: `Vibe ${MINIMUM_VIBE_VERSION} or newer is required; probe output: ${String(versionOutput).trim() || "unreadable version"}`,
        });
      } else {
        checks.push({
          code: "vibe_version_supported",
          level: "info",
          message: `Vibe version ${actualVersion.join(".")} supports the required headless interface (minimum ${MINIMUM_VIBE_VERSION}).`,
        });
      }
      const missingFlags = REQUIRED_VIBE_FLAGS.filter((flag) => !String(helpOutput).includes(flag));
      checks.push({
        code: missingFlags.length > 0 ? "vibe_flags_unsupported" : "vibe_flags_supported",
        level: missingFlags.length > 0 ? "error" : "info",
        message: missingFlags.length > 0
          ? `Vibe help is missing required flags: ${missingFlags.join(", ")}`
          : "Vibe help includes every flag used by this adapter.",
      });
    } catch (err) {
      checks.push({
        code: "vibe_probe_failed",
        level: "error",
        message: `Could not probe Vibe version and flags: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  checks.push({
    code: "vibe_home_isolated",
    level: "info",
    message: configuredVibeHome
      ? `VIBE_HOME override: ${path.resolve(configuredVibeHome)}`
      : `Each agent gets its own VIBE_HOME under the Paperclip instance root: companies/${ctx.companyId}/vibe/agents/<agentId>/home`,
    detail: "VIBE_HOME and AGENTS_HOME are created per agent with mode 0700; override the Vibe home with vibeHome. The host OS keyring and Vibe subagents are disabled.",
  });

  checks.push({
    code: "vibe_model_alias",
    level: "info",
    message: model
      ? `Model alias "${model}" is passed as --model ${model} and must exist in the agent's own Vibe config.toml.`
      : "No model alias configured; Vibe uses the active_model of the agent's own VIBE_HOME config.toml.",
    detail: "This probe does not read the config or verify alias existence; Vibe validates the alias when the run starts.",
  });

  if (thinking) {
    checks.push({
      code: "vibe_thinking_level",
      level: "info",
      message: `Thinking level "${thinking}" is passed as --thinking ${thinking}.`,
    });
  }

  checks.push({
    code: "vibe_approval_policy",
    level: approvalPolicy === "auto-approve" ? "warn" : "info",
    message:
      approvalPolicy === "auto-approve"
        ? "approvalPolicy is auto-approve: every tool call runs without prompting."
        : `Approval policy "${approvalPolicy}" is passed as --approval-policy ${approvalPolicy} (default accept-edits).`,
  });

  checks.push({
    code: "vibe_auth_generic",
    level: "info",
    message:
      "Authentication comes from the agent's own VIBE_HOME files or env bindings; the shared host OS keyring is disabled. This adapter requires no specific provider key and makes no network calls during this test.",
  });

  checks.push({
    code: "vibe_accounting_scope",
    level: "info",
    message:
      "Usage is captured from Vibe's final export. Missing or invalid exports and exports with subagents are marked incomplete; live usage checkpoints are not available from this adapter.",
  });

  return {
    adapterType: "vibe_local",
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
