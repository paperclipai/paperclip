import fs from "node:fs/promises";
import path from "node:path";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  asString,
  ensureCommandResolvable,
  ensurePathInEnv,
  parseObject,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
  resolveVibeApprovalPolicy,
  resolveVibeCommand,
  resolveVibeModel,
  resolveVibeThinking,
} from "./config.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const command = resolveVibeCommand(config);
  const cwd = asString(config.cwd, "").trim() || process.cwd();
  const model = resolveVibeModel(config);
  const thinking = resolveVibeThinking(config);
  const approvalPolicy = resolveVibeApprovalPolicy(config);
  const configuredVibeHome = asString(config.vibeHome, "").trim();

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

  const env = ensurePathInEnv(sanitizeInheritedPaperclipEnv(process.env));
  try {
    await ensureCommandResolvable(command, cwd, env);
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

  checks.push({
    code: "vibe_home_isolated",
    level: "info",
    message: configuredVibeHome
      ? `VIBE_HOME override: ${path.resolve(configuredVibeHome)}`
      : `Each agent gets its own VIBE_HOME under the Paperclip instance root: companies/${ctx.companyId}/vibe/agents/<agentId>/home`,
    detail: "Created with mode 0700 at run time; override per agent with the vibeHome config field.",
  });

  checks.push({
    code: "vibe_model_alias",
    level: "info",
    message: model
      ? `Model alias "${model}" is passed as --model ${model} and must exist in the agent's own Vibe config.toml.`
      : "No model alias configured; Vibe uses the active_model of the agent's own VIBE_HOME config.toml.",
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
      "Authentication comes from the agent's own VIBE_HOME config or env bindings; this adapter requires no specific provider key and makes no network calls during this test.",
  });

  return {
    adapterType: "vibe_local",
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
