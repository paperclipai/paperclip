import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  commandLooksLike,
  summarizeEnvironmentStatus,
  summarizeProbeDetail,
} from "@paperclipai/adapter-utils/environment-test-utils";
import {
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetDirectory,
  isAdapterExecutionTargetUnavailableError,
  maybeRunSandboxInstallCommand,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetProcess,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { asNumber, asString, parseObject } from "@paperclipai/adapter-utils/server-utils";
import { firstNonEmptyLine, truncateText } from "@paperclipai/adapter-utils/text-utils";
import { SANDBOX_INSTALL_COMMAND } from "../index.js";
import { detectCopilotEnvAuth, detectLocalCopilotAuth } from "./auth.js";
import { buildCopilotArgs, readCopilotAllowAll, readCopilotExtraArgs } from "./copilot-args.js";
import { buildCopilotHeadlessEnv, buildCopilotRuntimeEnv } from "./env.js";
import { detectCopilotAuthRequired, isCopilotModelNotFoundError, parseCopilotJsonl } from "./parse.js";

const HELLO_PROMPT = "Respond with hello.";
const VERSION_PROBE_TIMEOUT_SEC = 15;
const DEFAULT_HELLO_PROBE_TIMEOUT_SEC = 60;
const PROBE_GRACE_SEC = 5;
const LOGIN_HINT =
  "Run `copilot login` on the target host, or set COPILOT_GITHUB_TOKEN (or GH_TOKEN) in the adapter env.";

interface Probe {
  runId: string;
  target: AdapterExecutionTarget | null;
  cwd: string;
  command: string;
  env: Record<string, string>;
}

function readStringEnv(value: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parseObject(value))) {
    if (typeof entry === "string") env[key] = entry;
  }
  return env;
}

async function checkWorkingDirectory(probe: Probe): Promise<AdapterEnvironmentCheck> {
  try {
    await ensureAdapterExecutionTargetDirectory(probe.runId, probe.target, probe.cwd, {
      cwd: probe.cwd,
      env: {},
      createIfMissing: true,
    });
    return { code: "copilot_cwd_valid", level: "info", message: `Working directory is valid: ${probe.cwd}` };
  } catch (err) {
    return {
      code: "copilot_cwd_invalid",
      ...(isAdapterExecutionTargetUnavailableError(err) ? { retryable: true } : {}),
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: probe.cwd,
    };
  }
}

async function checkCommand(probe: Probe, runtimeEnv: Record<string, string>): Promise<AdapterEnvironmentCheck> {
  try {
    await ensureAdapterExecutionTargetCommandResolvable(probe.command, probe.target, probe.cwd, runtimeEnv);
    return { code: "copilot_command_resolvable", level: "info", message: `Command is executable: ${probe.command}` };
  } catch (err) {
    return {
      code: "copilot_command_unresolvable",
      ...(isAdapterExecutionTargetUnavailableError(err) ? { retryable: true } : {}),
      level: "error",
      message: err instanceof Error ? err.message : "Command is not executable",
      detail: probe.command,
    };
  }
}

async function probeVersion(probe: Probe): Promise<AdapterEnvironmentCheck> {
  const result = await runAdapterExecutionTargetProcess(probe.runId, probe.target, probe.command, ["--version"], {
    cwd: probe.cwd,
    env: probe.env,
    timeoutSec: VERSION_PROBE_TIMEOUT_SEC,
    graceSec: PROBE_GRACE_SEC,
    onLog: async () => {},
  });
  const versionLine = firstNonEmptyLine(result.stdout) || firstNonEmptyLine(result.stderr);
  if (!result.timedOut && (result.exitCode ?? 1) === 0) {
    return {
      code: "copilot_version_detected",
      level: "info",
      message: `GitHub Copilot CLI detected${versionLine ? `: ${truncateText(versionLine.replace(/\s+/g, " ").trim(), 120)}` : "."}`,
    };
  }
  return {
    code: "copilot_version_probe_failed",
    level: "warn",
    message: result.timedOut ? "`copilot --version` timed out." : "`copilot --version` did not exit cleanly.",
    ...(versionLine ? { detail: versionLine } : {}),
  };
}

async function checkAuth(env: Record<string, string>, targetIsRemote: boolean): Promise<AdapterEnvironmentCheck> {
  const source = targetIsRemote ? detectCopilotEnvAuth(env) : await detectLocalCopilotAuth(env);
  if (source) {
    return {
      code: "copilot_auth_detected",
      level: "info",
      message: "GitHub Copilot authentication material detected.",
      detail: `Source: ${source}.`,
    };
  }
  return {
    code: "copilot_auth_missing",
    level: "warn",
    message: "No GitHub Copilot authentication detected.",
    hint: LOGIN_HINT,
  };
}

async function probeHello(probe: Probe, config: Record<string, unknown>): Promise<AdapterEnvironmentCheck> {
  const args = buildCopilotArgs({
    model: asString(config.model, "").trim(),
    effort: asString(config.effort, ""),
    resumeSessionId: null,
    usageOutputFile: null,
    addDirs: [],
    extraArgs: readCopilotExtraArgs(config).args,
    allowAll: readCopilotAllowAll(config),
  });
  const result = await runAdapterExecutionTargetProcess(probe.runId, probe.target, probe.command, args, {
    cwd: probe.cwd,
    env: probe.env,
    stdin: HELLO_PROMPT,
    timeoutSec: Math.max(1, asNumber(config.helloProbeTimeoutSec, DEFAULT_HELLO_PROBE_TIMEOUT_SEC)),
    graceSec: PROBE_GRACE_SEC,
    onLog: async () => {},
  });

  if (result.timedOut) {
    return {
      code: "copilot_hello_probe_timed_out",
      level: "warn",
      message: "Copilot hello probe timed out.",
      hint: 'Retry the probe. If this persists, run `copilot -p "Respond with hello." --allow-all` manually from this directory.',
    };
  }

  const parsed = parseCopilotJsonl(result.stdout);
  if ((result.exitCode ?? 1) === 0) {
    const summary = parsed.summary.trim();
    const hasHello = /\bhello\b/i.test(summary);
    return {
      code: hasHello ? "copilot_hello_probe_passed" : "copilot_hello_probe_unexpected_output",
      level: hasHello ? "info" : "warn",
      message: hasHello
        ? "Copilot hello probe succeeded."
        : "Copilot probe ran but did not return `hello` as expected.",
      ...(summary ? { detail: truncateText(summary.replace(/\s+/g, " ").trim(), 240) } : {}),
      ...(hasHello
        ? {}
        : { hint: 'Run `copilot -p "Respond with hello." --allow-all --output-format json` manually to inspect the output.' }),
    };
  }

  const detail = summarizeProbeDetail(result.stdout, result.stderr, parsed.errorMessage);
  const failure = { stdout: result.stdout, stderr: result.stderr };
  if (detectCopilotAuthRequired(failure).requiresAuth) {
    return {
      code: "copilot_hello_probe_auth_required",
      level: "warn",
      message: "GitHub Copilot CLI is installed, but authentication is not ready.",
      ...(detail ? { detail } : {}),
      hint: `${LOGIN_HINT} Then retry the probe.`,
    };
  }
  if (isCopilotModelNotFoundError(result.stdout, result.stderr)) {
    return {
      code: "copilot_hello_probe_model_unavailable",
      level: "error",
      message: "The configured model is not available to this Copilot account.",
      ...(detail ? { detail } : {}),
      hint: 'Choose a model this Copilot account can use, or use "auto". The picker lists the account on the Paperclip host, so enter the model id by hand when this agent uses another account.',
    };
  }
  return {
    code: "copilot_hello_probe_failed",
    level: "error",
    message: "Copilot hello probe failed.",
    ...(detail ? { detail } : {}),
    hint: 'Run `copilot -p "Respond with hello." --allow-all` manually in this working directory to debug.',
  };
}

export async function testEnvironment(ctx: AdapterEnvironmentTestContext): Promise<AdapterEnvironmentTestResult> {
  const config = parseObject(ctx.config);
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";
  const env = readStringEnv(config.env);
  const probe: Probe = {
    runId: `copilot-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    target,
    cwd: resolveAdapterExecutionTargetCwd(target, asString(config.cwd, ""), process.cwd()),
    command: asString(config.command, "copilot"),
    env: buildCopilotHeadlessEnv(env),
  };
  const checks: AdapterEnvironmentCheck[] = [];

  if (targetIsRemote) {
    checks.push({
      code: "copilot_environment_target",
      level: "info",
      message: `Probing inside environment: ${ctx.environmentName ?? describeAdapterExecutionTarget(target)}`,
    });
  }

  checks.push(await checkWorkingDirectory(probe));
  const installCheck = await maybeRunSandboxInstallCommand({
    runId: probe.runId,
    target,
    adapterKey: "copilot",
    installCommand: SANDBOX_INSTALL_COMMAND,
    detectCommand: probe.command,
    env,
  });
  if (installCheck) checks.push(installCheck);
  checks.push(await checkCommand(probe, buildCopilotRuntimeEnv(env)));

  const canRunProbe = checks.every(
    (check) => check.code !== "copilot_cwd_invalid" && check.code !== "copilot_command_unresolvable",
  );
  const isCopilotCommand = commandLooksLike(probe.command, "copilot");

  if (canRunProbe && isCopilotCommand) checks.push(await probeVersion(probe));
  checks.push(await checkAuth(env, targetIsRemote));
  if (canRunProbe) {
    checks.push(
      isCopilotCommand
        ? await probeHello(probe, config)
        : {
            code: "copilot_hello_probe_skipped_custom_command",
            level: "info",
            message: "Skipped hello probe because command is not `copilot`.",
            detail: probe.command,
            hint: "Use the `copilot` CLI command to run the automatic installation and auth probe.",
          },
    );
  }

  return {
    adapterType: ctx.adapterType,
    status: summarizeEnvironmentStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
