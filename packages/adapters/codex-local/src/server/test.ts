import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import {
  asString,
  parseObject,
  ensurePathInEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
  adapterExecutionTargetSetupEnv,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetDirectory,
  isAdapterExecutionTargetUnavailableError,
  maybeRunSandboxInstallCommand,
  runAdapterExecutionTargetProcess,
  describeAdapterExecutionTarget,
  resolveAdapterExecutionTargetCwd,
  prepareAdapterExecutionTargetRuntime,
  managedRemoteHomeEnvironment,
} from "@paperclipai/adapter-utils/execution-target";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { copyBackCodexAuth } from "./codex-auth-copyback.js";
import { parseCodexJsonl } from "./parse.js";
import { SANDBOX_INSTALL_COMMAND } from "../index.js";
import { codexHomeDir, readCodexAuthInfo } from "./quota.js";
import { buildCodexExecArgs } from "./codex-args.js";
import {
  isManagedCodexHomePath,
  prepareManagedCodexHome,
  resolveSharedCodexHomeDir,
  seedManagedCodexHome,
} from "./codex-home.js";
import {
  isCodexAuthCacheEnabled,
  resolveCodexAuthCacheEntryPath,
  selectVendCredential,
} from "./codex-auth-cache.js";
import { resolveCodexExecutionEngineForRun, testCodexAcpEnvironment } from "./acp.js";
import { ADAPTER_AUTH_MISSING_CHECK_CODE } from "./auth-check.js";
import { checkCodexCliVersionForModel, codexHelloProbeModelRejectionCheck } from "./cli-version.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function commandLooksLike(command: string, expected: string): boolean {
  const base = path.basename(command).toLowerCase();
  return base === expected || base === `${expected}.cmd` || base === `${expected}.exe`;
}

function summarizeProbeDetail(stdout: string, stderr: string, parsedError: string | null): string | null {
  const raw = parsedError?.trim() || firstNonEmptyLine(stderr) || firstNonEmptyLine(stdout);
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, " ").trim();
  const max = 240;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const CODEX_AUTH_REQUIRED_RE =
  /(?:not\s+logged\s+in|login\s+required|authentication\s+required|unauthorized|invalid(?:\s+or\s+missing)?\s+api(?:[_\s-]?key)?|openai[_\s-]?api[_\s-]?key|api[_\s-]?key.*required|please\s+run\s+`?codex\s+login`?)/i;

const PROBE_CLEANUP_WARNING = "[paperclip] Codex probe cleanup incomplete";

/**
 * The probe runtime could not be staged in the remote environment (for
 * example, the SSH host closed the connection during the upload). This is an
 * environment finding for the Test result, not a server failure.
 */
class CodexProbeRuntimeUnavailableError extends Error {}

async function prepareCodexHelloProbe(input: {
  runId: string;
  companyId: string;
  target: AdapterEnvironmentTestContext["executionTarget"] | null;
  targetIsRemote: boolean;
  cwd: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  probeApiKey: string | null;
  managedAiConnection?: boolean;
}): Promise<{
  command: string;
  args: string[];
  env: Record<string, string>;
  cleanup: () => Promise<void>;
}> {
  if (input.target?.kind === "remote" && input.target.transport === "ssh" && input.target.spec.useHostAuth === true) {
    return { command: input.command, args: input.args, env: { ...input.env }, cleanup: async () => {} };
  }
  let preparedRuntime: Awaited<ReturnType<typeof prepareAdapterExecutionTargetRuntime>> | null = null;
  let preparedRuntimeWorkspaceLocalDir: string | null = null;
  let probeHomeLocalDir: string | null = null;

  const cleanup = async () => {
    try {
      await preparedRuntime?.restoreWorkspace();
    } catch (error) {
      if (input.managedAiConnection) throw error;
    } finally {
      if (preparedRuntimeWorkspaceLocalDir) {
        await fs.rm(preparedRuntimeWorkspaceLocalDir, { recursive: true, force: true }).catch(() => {});
      }
      if (probeHomeLocalDir) {
        await fs.rm(probeHomeLocalDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  };

  if (input.targetIsRemote && !input.probeApiKey) {
    // Prepare the exact home a real run would use, mirroring execute.ts: vend
    // the shared credential's freshest same-identity cached copy, then seed the
    // effective home — the company default when no CODEX_HOME is configured, a
    // Paperclip-managed override (the per-agent home) seeded in place — and
    // stage that home's credentials. A genuine external override manages its
    // own auth: its bytes are staged as-is and it is never seeded or mutated.
    // Without this mirror the probe exercises a different credential than the
    // run, and the Test and real runs can disagree in both directions.
    const configuredCodexHome = isNonEmpty(input.env.CODEX_HOME)
      ? path.resolve(input.env.CODEX_HOME.trim())
      : null;
    const configuredHomeIsManaged =
      configuredCodexHome != null &&
      isManagedCodexHomePath(process.env, input.companyId, configuredCodexHome);
    if (!input.managedAiConnection && isCodexAuthCacheEnabled(process.env)) {
      // Identity-anchored cache vend, exactly as execute runs it before the
      // seeding below. Best-effort: a vend failure never blocks the probe, and
      // the probe then stages the shared credential as-is.
      const sharedHomeAuthPath = path.join(resolveSharedCodexHomeDir(process.env), "auth.json");
      await selectVendCredential(
        sharedHomeAuthPath,
        (accountId) => resolveCodexAuthCacheEntryPath(process.env, accountId, input.companyId),
        async () => {},
      ).catch(() => undefined);
    }
    let effectiveHome: string;
    if (configuredCodexHome == null) {
      effectiveHome = await prepareManagedCodexHome(process.env, async () => {}, input.companyId, {
        apiKey: null,
      });
    } else {
      if (configuredHomeIsManaged) {
        await seedManagedCodexHome(configuredCodexHome, process.env, async () => {}, {
          apiKey: null,
        });
      }
      effectiveHome = configuredCodexHome;
    }

    // Upload only the credential/config files the login probe needs, not the
    // entire effective CODEX_HOME. A real managed home accumulates hundreds of
    // MB of session/state history (`sessions/`, `state_*.sqlite`, …); tarring
    // and streaming all of it into the sandbox made the environment Test probe
    // take many minutes and look like it hung. The hello probe only needs auth.
    probeHomeLocalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `paperclip-codex-probe-home-${input.runId}-`),
    );
    let seededAuth = false;
    for (const file of ["auth.json", "config.toml"]) {
      // `fs.readFile` follows the home's `auth.json` symlink into the host's
      // `~/.codex`, so we copy the resolved bytes as a plain file.
      const contents = await fs.readFile(path.join(effectiveHome, file)).catch(() => null);
      if (contents) {
        await fs.writeFile(path.join(probeHomeLocalDir, file), contents);
        if (file === "auth.json") seededAuth = true;
      }
    }

    // When the host has no Codex credentials to seed, don't override CODEX_HOME.
    // Pointing Codex at an empty uploaded home would mask any login already
    // baked into the sandbox (e.g. a captured custom-image snapshot); leaving
    // CODEX_HOME unset lets the probe exercise that in-sandbox login instead.
    if (!seededAuth && !input.managedAiConnection) {
      return {
        command: input.command,
        args: input.args,
        env: { ...input.env },
        cleanup,
      };
    }

    preparedRuntimeWorkspaceLocalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `paperclip-codex-envtest-${input.runId}-`),
    );
    try {
      preparedRuntime = await prepareAdapterExecutionTargetRuntime({
        privateRuntime: Boolean(input.managedAiConnection),
        runId: input.runId,
        target: input.target,
        adapterKey: "codex",
        workspaceLocalDir: preparedRuntimeWorkspaceLocalDir,
        // Pass `input.cwd` as the base (not a pre-built per-run subdir).
        // `prepareRemoteManagedRuntime` itself appends
        // `.paperclip-runtime/runs/<runId>/workspace` to whatever it gets, so
        // pre-building a per-run path here would double-nest the run ID.
        workspaceRemoteDir: input.cwd,
        installCommand: SANDBOX_INSTALL_COMMAND,
        detectCommand: input.command,
        // The probe workspace is a throwaway temp dir; never wait on copy-back retries.
        workspaceRestoreRetryDelaysMs: [],
        assets: [
          {
            key: "home",
            localDir: probeHomeLocalDir,
            followSymlinks: true,
            restore: input.managedAiConnection
              ? async ({ assetDir, readFile }) => {
                await copyBackCodexAuth({
                  readSandboxAuth: () => readFile(path.posix.join(assetDir, "auth.json")),
                  hostAuthPath: path.join(effectiveHome, "auth.json"),
                  log: async () => {},
                });
              }
              : undefined,
          },
        ],
      });
    } catch (error) {
      await cleanup();
      throw new CodexProbeRuntimeUnavailableError("Codex probe runtime could not be staged", { cause: error });
    }

    return {
      command: input.command,
      args: input.args,
      env: preparedRuntime.assetDirs.home
        ? { ...input.env,
          ...(input.target?.kind === "remote" && input.target.transport === "ssh" && input.target.spec.useHostAuth === false && input.managedAiConnection && preparedRuntime.runtimeRootDir
            ? managedRemoteHomeEnvironment(preparedRuntime.runtimeRootDir) : {}),
          CODEX_HOME: preparedRuntime.assetDirs.home }
        : { ...input.env },
      cleanup,
    };
  }

  if (input.probeApiKey) {
    const probeHome = input.targetIsRemote
      ? path.posix.join(input.cwd, ".paperclip-runtime", "codex", `probe-home-${input.runId}`)
      : path.join(os.tmpdir(), `paperclip-codex-probe-${input.runId}`);
    // The local finally path retries cleanup independently of the model result.
    if (!input.targetIsRemote) probeHomeLocalDir = probeHome;
    return {
      command: "sh",
      args: [
        "-c",
        `set -e; umask 077; mkdir -p "$CODEX_HOME"; printf "%s" "$_PAPERCLIP_CODEX_AUTH_JSON" > "$CODEX_HOME/auth.json"; unset _PAPERCLIP_CODEX_AUTH_JSON; cleanup() { result=$?; trap - EXIT; rm -f "$CODEX_HOME/auth.json" || true; rm -rf "$CODEX_HOME" || printf '%s\\n' '${PROBE_CLEANUP_WARNING}' >&2; exit "$result"; }; trap cleanup EXIT; trap 'exit 130' INT; trap 'exit 143' TERM; "$0" "$@"`,
        input.command,
        ...input.args,
      ],
      env: {
        ...input.env,
        CODEX_HOME: probeHome,
        _PAPERCLIP_CODEX_AUTH_JSON: JSON.stringify({ OPENAI_API_KEY: input.probeApiKey }),
      },
      cleanup,
    };
  }

  return {
    command: input.command,
    args: input.args,
    env: { ...input.env },
    cleanup,
  };
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const target = ctx.executionTarget ?? null;
  const config = parseObject(ctx.config);
  const probeWorkspaceLocalDir =
    asString(config.cwd, "").trim().length === 0 && target?.kind !== "remote"
      ? await fs.mkdtemp(path.join(os.tmpdir(), `paperclip-codex-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}-`))
      : null;
  try {
    return await testEnvironmentImpl(ctx, probeWorkspaceLocalDir);
  } finally {
    if (probeWorkspaceLocalDir) {
      await fs.rm(probeWorkspaceLocalDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function testEnvironmentImpl(
  ctx: AdapterEnvironmentTestContext,
  probeWorkspaceLocalDir: string | null,
): Promise<AdapterEnvironmentTestResult> {
  const engineSelection = await resolveCodexExecutionEngineForRun({
    config: parseObject(ctx.config),
    executionTarget: ctx.executionTarget,
  });
  if (engineSelection.unavailableReason) {
    return {
      adapterType: "codex_local",
      status: "fail",
      checks: [{
        code: "adapter_engine_unavailable",
        level: "error",
        message: engineSelection.unavailableReason,
        hint: ctx.executionTarget?.kind === "remote"
          ? "In the agent’s runtime settings, select the CLI engine, or use a sandbox image with the Codex ACP server installed."
          : undefined,
      }],
      testedAt: new Date().toISOString(),
    };
  }
  if (engineSelection.engine === "acp") {
    return testCodexAcpEnvironment(ctx);
  }

  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const command = asString(config.command, "codex");
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";
  const targetIsSandbox = target?.kind === "remote" && target.transport === "sandbox";
  const configuredCwd = asString(config.cwd, "");
  const runId = `codex-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const cwd = resolveAdapterExecutionTargetCwd(target, configuredCwd, probeWorkspaceLocalDir ?? process.cwd());
  const targetLabel = targetIsRemote
    ? ctx.environmentName ?? describeAdapterExecutionTarget(target)
    : null;

  if (probeWorkspaceLocalDir) {
    checks.push({
      code: "codex_hello_probe_workspace",
      level: "info",
      message: "No agent working directory configured; probed in a temporary workspace instead of the server process directory.",
      detail: cwd,
    });
  }

  if (targetLabel) {
    checks.push({
      code: "codex_environment_target",
      level: "info",
      message: `Probing inside environment: ${targetLabel}`,
    });
  }

  try {
    await ensureAdapterExecutionTargetDirectory(runId, target, cwd, {
      cwd,
      env: {},
      createIfMissing: true,
    });
    checks.push({
      code: "codex_cwd_valid",
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: "codex_cwd_invalid",
      ...(isAdapterExecutionTargetUnavailableError(err) ? { retryable: true } : {}),
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") env[key] = value;
  }
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  const setupEnv = await adapterExecutionTargetSetupEnv(target, env, runtimeEnv);
  const installCheck = await maybeRunSandboxInstallCommand({
    runId,
    target,
    adapterKey: "codex",
    installCommand: SANDBOX_INSTALL_COMMAND,
    detectCommand: command,
    env,
  });
  if (installCheck) checks.push(installCheck);
  try {
    await ensureAdapterExecutionTargetCommandResolvable(command, target, cwd, setupEnv);
    checks.push({
      code: "codex_command_resolvable",
      level: "info",
      message: `Command is executable: ${command}`,
    });
  } catch (err) {
    checks.push({
      code: "codex_command_unresolvable",
      ...(isAdapterExecutionTargetUnavailableError(err) ? { retryable: true } : {}),
      level: "error",
      message: err instanceof Error ? err.message : "Command is not executable",
      detail: command,
    });
  }

  const configOpenAiKey = env.OPENAI_API_KEY;
  const hostOpenAiKey = targetIsRemote || Object.hasOwn(env, "OPENAI_API_KEY")
    ? undefined : process.env.OPENAI_API_KEY;
  if (config.managedAiRouting) {
    checks.push({
      code: "codex_managed_provider_configured",
      level: "info",
      message: "Testing the selected connection’s provider and model.",
    });
  } else if (isNonEmpty(configOpenAiKey) || isNonEmpty(hostOpenAiKey)) {
    const source = isNonEmpty(configOpenAiKey) ? "adapter config env" : "server environment";
    checks.push({
      code: "codex_openai_api_key_present",
      level: "info",
      message: "OPENAI_API_KEY is set for Codex authentication.",
      detail: `Detected in ${source}.`,
    });
  } else if (!targetIsRemote) {
    // Local-only auth file check. On remote targets, the probe will surface
    // any missing-auth errors directly from the remote `codex` invocation.
    const codexHome = isNonEmpty(env.CODEX_HOME) ? env.CODEX_HOME : undefined;
    const codexAuth = await readCodexAuthInfo(codexHome).catch(() => null);
    if (codexAuth) {
      checks.push({
        code: "codex_native_auth_present",
        level: "info",
        message: "Codex is authenticated via its own auth configuration.",
        detail: codexAuth.email ? `Logged in as ${codexAuth.email}.` : `Credentials found in ${path.join(codexHome ?? codexHomeDir(), "auth.json")}.`,
      });
    } else {
      checks.push({
        code: "codex_openai_api_key_missing",
        level: "warn",
        message: "OPENAI_API_KEY is not set. Codex runs may fail until authentication is configured.",
        hint: "Set OPENAI_API_KEY in adapter env, shell environment, or run `codex auth` to log in.",
      });
    }
  }

  const canRunProbe =
    checks.every((check) => check.code !== "codex_cwd_invalid" && check.code !== "codex_command_unresolvable");
  // Models with a verified CLI floor are compared against the installed Codex
  // before the hello probe. A probe on an older CLI only produces the backend's
  // "not supported when using Codex with a ChatGPT account" rejection, which
  // hides the real gap: the CLI (often a stale sandbox image), not the account.
  let detectedCliVersion: string | null = null;
  let configuredModelIsCompatible = true;
  if (canRunProbe && commandLooksLike(command, "codex")) {
    const versionCheck = await checkCodexCliVersionForModel({
      runId,
      model: asString(config.model, ""),
      command,
      target,
      cwd,
      env,
    });
    if (versionCheck) {
      checks.push(versionCheck.check);
      configuredModelIsCompatible = versionCheck.compatible;
      detectedCliVersion = versionCheck.detectedVersion;
    }
  }
  if (canRunProbe && !configuredModelIsCompatible) {
    checks.push({
      code: "codex_hello_probe_skipped_cli_version",
      level: "info",
      message: "Skipped hello probe because the installed Codex CLI cannot use the configured model.",
    });
  } else if (canRunProbe) {
    if (!commandLooksLike(command, "codex")) {
      checks.push({
        code: "codex_hello_probe_skipped_custom_command",
        level: "info",
        message: "Skipped hello probe because command is not `codex`.",
        detail: command,
        hint: "Use the `codex` CLI command to run the automatic login and installation probe.",
      });
    } else {
      const execArgs = buildCodexExecArgs(
        { ...config, fastMode: false },
        { skipGitRepoCheck: targetIsSandbox || probeWorkspaceLocalDir !== null },
      );
      // A connection test needs one small response, not plugin catalog sync,
      // repository instructions, or a durable session. Keep provider/model
      // configuration intact while removing unrelated startup work.
      const args = [...execArgs.args];
      args.splice(args.length - 1, 0,
        "-c", "features.plugins=false",
        "-c", "features.remote_plugin=false",
        "-c", "project_doc_max_bytes=0",
        ...(args.includes("--ephemeral") ? [] : ["--ephemeral"]),
      );
      if (execArgs.fastModeIgnoredReason) {
        checks.push({
          code: "codex_fast_mode_unsupported_model",
          level: "warn",
          message: execArgs.fastModeIgnoredReason,
          hint: "Switch the agent model to GPT-5.4 or enter a manual model ID to enable Codex Fast mode.",
        });
      }
      if (targetIsSandbox) {
        checks.push({
          code: "codex_git_repo_check_skipped",
          level: "info",
          message: "Added --skip-git-repo-check for sandbox hello probes.",
          hint: "Codex requires an explicit trust bypass in headless remote sandbox workspaces.",
        });
      } else if (probeWorkspaceLocalDir) {
        checks.push({
          code: "codex_git_repo_check_skipped",
          level: "info",
          message: "Added --skip-git-repo-check for the temporary probe workspace.",
          hint: "The throwaway probe directory is not a Git repository; task runs still use the resolved project workspace.",
        });
      }

      // Codex CLI (>= 0.122) ignores the OPENAI_API_KEY env var and only reads
      // credentials from $CODEX_HOME/auth.json. When we have a key available,
      // wrap the probe with a shell that materializes a per-run auth.json so
      // the CLI can authenticate. The key content is passed via env (not on
      // the command line) to avoid leaking it into process listings.
      // Managed connections already contain their exact auth and provider config.
      // Replacing that home with a native-key probe would test another provider.
      const probeApiKey = config.managedAiConnection ? null : isNonEmpty(configOpenAiKey)
        ? configOpenAiKey
        : isNonEmpty(hostOpenAiKey)
          ? hostOpenAiKey
          : null;
      let preparedProbe: Awaited<ReturnType<typeof prepareCodexHelloProbe>>;
      try {
        preparedProbe = await prepareCodexHelloProbe({
          managedAiConnection: Boolean(config.managedAiConnection),
          runId,
          companyId: ctx.companyId,
          target,
          targetIsRemote,
          cwd,
          command,
          args,
          env,
          probeApiKey,
        });
      } catch (error) {
        if (!(error instanceof CodexProbeRuntimeUnavailableError)) throw error;
        // The raw transport text can name hosts and ports; keep a fixed message.
        checks.push({
          code: "codex_environment_unprepared",
          level: "error",
          message: "Could not prepare the Codex probe inside the environment.",
          hint: "Check that the environment is reachable and has free disk space, then retry the test.",
        });
        return {
          adapterType: ctx.adapterType,
          status: summarizeStatus(checks),
          checks,
          testedAt: new Date().toISOString(),
        };
      }
      try {
        const probe = await runAdapterExecutionTargetProcess(
          runId,
          target,
          preparedProbe.command,
          preparedProbe.args,
          {
            cwd,
            env: preparedProbe.env,
            timeoutSec: 45,
            graceSec: 5,
            stdin: "Respond with hello.",
            onLog: async () => {},
          },
        );
        const parsed = parseCodexJsonl(probe.stdout);
        // Plugin-catalog login is separate from model authentication. Its
        // warnings must not explain an unrelated provider/process failure.
        const providerStderr = probe.stderr.split(/\r?\n/)
          .filter((line) => !/\bcodex_core_plugins(?:::|:)/.test(line) && !line.includes(PROBE_CLEANUP_WARNING))
          .join("\n");
        const detail = summarizeProbeDetail(probe.stdout, providerStderr, parsed.errorMessage);
        const authEvidence = parsed.errorMessage?.trim() || providerStderr;
        if (probe.stderr.includes(PROBE_CLEANUP_WARNING)) {
          checks.push({
            code: "codex_probe_cleanup_incomplete",
            level: "info",
            message: "Temporary probe files could not be fully removed; this does not change the connection result.",
          });
        }

        if (probe.timedOut) {
          checks.push({
            code: "codex_hello_probe_timed_out",
            level: "warn",
            message: "Codex hello probe timed out.",
            hint: "Retry the probe. If this persists, verify Codex can run `Respond with hello` from this directory manually.",
          });
        } else if ((probe.exitCode ?? 1) === 0) {
          const summary = parsed.summary.trim();
          const hasHello = /\bhello\b/i.test(summary);
          checks.push({
            code: hasHello ? "codex_hello_probe_passed" : "codex_hello_probe_unexpected_output",
            level: hasHello ? "info" : "warn",
            message: hasHello
              ? "Codex hello probe succeeded."
              : "Codex probe ran but did not return `hello` as expected.",
            ...(summary ? { detail: summary.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
            ...(hasHello
              ? {}
              : {
                  hint: "Try the probe manually (`codex exec --json -` then prompt: Respond with hello) to inspect full output.",
                }),
          });
        } else if (CODEX_AUTH_REQUIRED_RE.test(authEvidence)) {
          checks.push({
            code: "codex_hello_probe_auth_required",
            level: "warn",
            message: "Codex CLI is installed, but authentication is not ready.",
            ...(detail ? { detail } : {}),
            hint: probeApiKey
              ? "OPENAI_API_KEY was provided but Codex still rejected the request. Verify the key is valid for the OpenAI Responses API (e.g. `curl -H \"Authorization: Bearer $OPENAI_API_KEY\" https://api.openai.com/v1/models`), or run `codex login` and seed `~/.codex/auth.json`."
              : "Codex CLI does not read OPENAI_API_KEY from the environment; set OPENAI_API_KEY in this adapter's config (so Paperclip writes it to `$CODEX_HOME/auth.json`) or run `codex login` on the host first.",
          });
          if (targetIsSandbox) {
            // Emit the neutral canonical check so the user interface can decide
            // login eligibility from a stable code. The user interface does not
            // read the message text or the top-level status.
            checks.push({
              code: ADAPTER_AUTH_MISSING_CHECK_CODE,
              level: "warn",
              message: "This environment has no ready authentication for this adapter.",
              ...(detail ? { detail } : {}),
              hint: "Provide credentials for this adapter, or start login in the environment.",
            });
          }
        } else {
          const modelRejection = codexHelloProbeModelRejectionCheck({
            evidence: `${parsed.errorMessage ?? ""}\n${providerStderr}\n${probe.stdout}`,
            detectedVersion: detectedCliVersion,
            targetIsSandbox,
          });
          checks.push(modelRejection ?? {
            code: "codex_hello_probe_failed",
            level: "error",
            message: "Codex hello probe failed.",
            ...(detail ? { detail } : {}),
            hint: "Run `codex exec --json -` manually in this working directory and prompt `Respond with hello` to debug.",
          });
        }
      } finally {
        await preparedProbe.cleanup();
      }
    }
  }

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
