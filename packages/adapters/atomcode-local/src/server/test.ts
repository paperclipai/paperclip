import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  asNumber,
  asString,
  ensurePathInEnv,
  parseObject,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetDirectory,
  isAdapterExecutionTargetUnavailableError,
  maybeRunSandboxInstallCommand,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import { SANDBOX_INSTALL_COMMAND } from "../index.js";
import { isAtomCodeAuthRequired, parseAtomCodeJsonl } from "./parse.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function normalizeEnv(input: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parseObject(input))) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

function summarizeProbeDetail(stdout: string, stderr: string, parsedError: string | null): string | null {
  const raw = parsedError?.trim() || firstNonEmptyLine(stderr) || firstNonEmptyLine(stdout);
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, " ").trim();
  const max = 240;
  return clean.length > max ? `${clean.slice(0, max - 1)}...` : clean;
}

/**
 * Diagnose an AtomCode setup without running a task.
 *
 * The probe is a one-word prompt through the same headless lane a real run
 * uses, so a passing check also proves provider auth and model selection — the
 * two things most likely to be wrong when a run fails at startup.
 */
export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const command = asString(config.command, "atomcode");
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";
  const cwd = resolveAdapterExecutionTargetCwd(target, asString(config.cwd, ""), process.cwd());
  const targetLabel = targetIsRemote
    ? ctx.environmentName ?? describeAdapterExecutionTarget(target)
    : null;
  const runId = `atomcode-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  if (targetLabel) {
    checks.push({
      code: "atomcode_environment_target",
      level: "info",
      message: `Probing inside environment: ${targetLabel}`,
    });
  }

  try {
    await ensureAdapterExecutionTargetDirectory(runId, target, cwd, {
      cwd,
      env: {},
      createIfMissing: false,
    });
    checks.push({
      code: "atomcode_cwd_valid",
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: "atomcode_cwd_invalid",
      ...(isAdapterExecutionTargetUnavailableError(err) ? { retryable: true } : {}),
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  const env = normalizeEnv(config.env);
  const runtimeEnv = normalizeEnv(
    ensurePathInEnv({ ...sanitizeInheritedPaperclipEnv(process.env), ...env }),
  );

  const cwdInvalid = checks.some((check) => check.code === "atomcode_cwd_invalid");
  if (cwdInvalid) {
    checks.push({
      code: "atomcode_command_skipped",
      level: "warn",
      message: "Skipped command check because working directory validation failed.",
      detail: command,
    });
  } else {
    const installCheck = await maybeRunSandboxInstallCommand({
      runId,
      target,
      adapterKey: "atomcode",
      installCommand: SANDBOX_INSTALL_COMMAND,
      detectCommand: command,
      env,
    });
    if (installCheck) checks.push(installCheck);
    try {
      await ensureAdapterExecutionTargetCommandResolvable(command, target, cwd, runtimeEnv);
      checks.push({
        code: "atomcode_command_resolvable",
        level: "info",
        message: `Command is executable: ${command}`,
      });
    } catch (err) {
      checks.push({
        code: "atomcode_command_unresolvable",
        ...(isAdapterExecutionTargetUnavailableError(err) ? { retryable: true } : {}),
        level: "error",
        message: err instanceof Error ? err.message : "Command is not executable",
        detail: command,
      });
    }
  }

  const canRunProbe = checks.every(
    (check) =>
      check.code !== "atomcode_cwd_invalid" && check.code !== "atomcode_command_unresolvable",
  );

  if (canRunProbe) {
    const model = asString(config.model, "").trim();
    const provider = asString(config.provider, "").trim();
    const args = ["-p", "Respond with the single word: hello", "--output-format", "jsonl"];
    if (model) args.push("--model", model);
    if (provider) args.push("--provider", provider);

    try {
      const probe = await runAdapterExecutionTargetProcess(runId, target, command, args, {
        cwd,
        env: runtimeEnv,
        timeoutSec: asNumber(config.probeTimeoutSec, 120),
        graceSec: 5,
        onLog: async () => {},
      });

      const parsed = parseAtomCodeJsonl(probe.stdout);
      const detail = summarizeProbeDetail(
        probe.stdout,
        probe.stderr,
        parsed.errors[0] ?? null,
      );
      const evidence = `${parsed.errors.join("\n")}\n${probe.stdout}\n${probe.stderr}`;

      if (probe.timedOut) {
        checks.push({
          code: "atomcode_hello_probe_timed_out",
          level: "warn",
          message: "AtomCode hello probe timed out.",
          hint: "Retry the probe. If this persists, run `atomcode -p \"hello\"` manually in this working directory.",
          detail,
        });
      } else if (isAtomCodeAuthRequired(evidence)) {
        checks.push({
          code: "atomcode_auth_required",
          level: "error",
          message: "AtomCode is not signed in, or its provider is not configured.",
          hint: "Run `atomcode login`, or configure a provider in ~/.atomcode/config.toml (or set ATOMCODE_API_KEY / ATOMCODE_BASE_URL).",
          detail,
        });
      } else if ((parsed.exitCode ?? probe.exitCode ?? 0) !== 0) {
        checks.push({
          code: "atomcode_hello_probe_failed",
          level: "error",
          message: "AtomCode hello probe failed.",
          hint: "Run the probe command manually to see the full error.",
          detail,
        });
      } else {
        checks.push({
          code: "atomcode_hello_probe_passed",
          level: "info",
          message: "AtomCode answered the hello probe; provider and model are usable.",
          ...(parsed.model ? { detail: `model: ${parsed.model}` } : {}),
        });
      }
    } catch (err) {
      checks.push({
        code: "atomcode_hello_probe_failed",
        level: "error",
        message: err instanceof Error ? err.message : "AtomCode hello probe failed.",
        hint: "Verify the command runs in this working directory.",
      });
    }
  }

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
