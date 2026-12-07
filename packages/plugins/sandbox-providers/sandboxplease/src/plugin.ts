import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  NotFoundError,
  ProviderError,
  SandboxEndedError,
  SandboxPlease,
} from "sandboxplease";
import type { CreateSandboxParams, ProviderPreferences, Sandbox } from "sandboxplease";
import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentLease,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";

const SIZES = ["small", "standard", "large"] as const;
type SandboxSize = (typeof SIZES)[number];

const DEFAULT_TIMEOUT_MS = 3_600_000;
const MAX_TIMEOUT_MS = 86_400_000;
const PROBE_TIMEOUT_SECONDS = 300;

export interface SandboxPleaseDriverConfig {
  apiKey: string | null;
  sandbox: string;
  size: SandboxSize | null;
  template: string | null;
  providerOrder: string[];
  allowFallbacks: boolean;
  timeoutMs: number;
  reuseLease: boolean;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function parseDriverConfig(raw: Record<string, unknown>): SandboxPleaseDriverConfig {
  const size = readString(raw.size);
  const timeoutMs = Number(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const providerOrder = Array.isArray(raw.providerOrder)
    ? raw.providerOrder.map(readString).filter((entry): entry is string => entry !== null)
    : [];
  return {
    apiKey: readString(raw.apiKey),
    sandbox: readString(raw.sandbox) ?? "auto",
    size: SIZES.includes(size as SandboxSize) ? (size as SandboxSize) : null,
    template: readString(raw.template),
    providerOrder,
    allowFallbacks: raw.allowFallbacks !== false,
    timeoutMs: Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : DEFAULT_TIMEOUT_MS,
    reuseLease: raw.reuseLease === true,
  };
}

function resolveApiKey(config: SandboxPleaseDriverConfig): string {
  if (config.apiKey) return config.apiKey;
  const envApiKey = process.env.SANDBOXPLEASE_API_KEY?.trim() ?? "";
  if (!envApiKey) {
    throw new Error(
      "SandboxPlease sandbox environments require an API key in config or SANDBOXPLEASE_API_KEY.",
    );
  }
  return envApiKey;
}

function createClient(config: SandboxPleaseDriverConfig): SandboxPlease {
  return new SandboxPlease({ apiKey: resolveApiKey(config) });
}

export function buildCreateParams(
  config: SandboxPleaseDriverConfig,
  timeoutSeconds = Math.ceil(config.timeoutMs / 1000),
): CreateSandboxParams {
  const provider: ProviderPreferences = {};
  if (config.providerOrder.length > 0) provider.order = config.providerOrder;
  if (!config.allowFallbacks) provider.allow_fallbacks = false;
  if (config.reuseLease) provider.require = ["pause"];
  return {
    sandbox: config.sandbox,
    timeout: timeoutSeconds,
    ...(config.size ? { size: config.size } : {}),
    ...(config.template ? { template: config.template } : {}),
    ...(Object.keys(provider).length > 0 ? { provider } : {}),
  };
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isGone(error: unknown): boolean {
  return error instanceof NotFoundError || error instanceof SandboxEndedError;
}

function isCommandTimeout(error: unknown): error is ProviderError {
  return error instanceof ProviderError && error.message.includes("deadline_exceeded");
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function isValidShellEnvKey(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

export function buildLoginShellScript(input: {
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const env = input.env ?? {};
  for (const key of Object.keys(env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid sandbox environment variable key: ${key}`);
    }
  }
  const envArgs = Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${shellQuote(value)}`);
  const commandParts = [shellQuote(input.command), ...input.args.map(shellQuote)].join(" ");
  const execLine = envArgs.length > 0
    ? `exec env ${envArgs.join(" ")} ${commandParts}`
    : `exec ${commandParts}`;
  return [
    'if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
    execLine,
  ].join(" && ");
}

async function ensureSandboxWorkspace(sandbox: Sandbox, remoteCwd: string): Promise<void> {
  const result = await sandbox.exec(`mkdir -p ${shellQuote(remoteCwd)}`);
  if (result.exitCode !== 0) {
    throw new Error(`Failed to create ${remoteCwd} in the SandboxPlease sandbox: ${result.stderr.trim()}`);
  }
}

async function resolveSandboxWorkingDirectory(sandbox: Sandbox): Promise<string> {
  const result = await sandbox.exec("pwd");
  const cwd = result.stdout.trim();
  const remoteCwd = path.posix.join(cwd.startsWith("/") ? cwd : "/", "paperclip-workspace");
  await ensureSandboxWorkspace(sandbox, remoteCwd);
  return remoteCwd;
}

async function getSandbox(config: SandboxPleaseDriverConfig, providerLeaseId: string): Promise<Sandbox> {
  return await createClient(config).sandboxes.get(providerLeaseId);
}

async function getForCleanup(config: SandboxPleaseDriverConfig, providerLeaseId: string): Promise<Sandbox | null> {
  try {
    const sandbox = await getSandbox(config, providerLeaseId);
    return sandbox.status === "killed" ? null : sandbox;
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

async function getRunningSandbox(config: SandboxPleaseDriverConfig, providerLeaseId: string): Promise<Sandbox> {
  const sandbox = await getSandbox(config, providerLeaseId);
  if (sandbox.status === "paused") await sandbox.resume();
  return sandbox;
}

function leaseMetadata(input: {
  config: SandboxPleaseDriverConfig;
  sandbox: Sandbox;
  remoteCwd: string;
  resumedLease: boolean;
}) {
  return {
    provider: "sandboxplease",
    shellCommand: "sh",
    routedProvider: input.sandbox.provider,
    providerSandboxId: input.sandbox.providerSandboxId,
    sandbox: input.config.sandbox,
    timeoutMs: input.config.timeoutMs,
    reuseLease: input.config.reuseLease,
    sandboxId: input.sandbox.id,
    remoteCwd: input.remoteCwd,
    resumedLease: input.resumedLease,
  };
}

async function killSandboxBestEffort(sandbox: Sandbox, reason: string): Promise<void> {
  await sandbox.kill().catch((error) => {
    console.warn(`Failed to kill SandboxPlease sandbox during ${reason}: ${formatErrorMessage(error)}`);
  });
}

async function releaseSandboxBestEffort(sandbox: Sandbox, reuseLease: boolean): Promise<void> {
  if (!reuseLease) {
    await killSandboxBestEffort(sandbox, "lease release");
    return;
  }
  if (sandbox.status === "paused") return;
  try {
    await sandbox.pause();
  } catch (error) {
    console.warn(
      `Failed to pause SandboxPlease sandbox during lease release: ${formatErrorMessage(error)}. Attempting kill instead.`,
    );
    await killSandboxBestEffort(sandbox, "lease release fallback cleanup");
  }
}

function expiredLeaseResult(providerLeaseId: string): PluginEnvironmentExecuteResult {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "SandboxPlease sandbox lease is no longer available.\n",
    metadata: { provider: "sandboxplease", sandboxId: providerLeaseId, expired: true },
  };
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("SandboxPlease sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "SandboxPlease sandbox provider plugin healthy" };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseDriverConfig(params.config);
    const errors: string[] = [];

    if (readString(params.config.size) && !config.size) {
      errors.push(`size must be one of ${SIZES.join(", ")}.`);
    }
    if (config.timeoutMs < 1000 || config.timeoutMs > MAX_TIMEOUT_MS) {
      errors.push(`timeoutMs must be between 1000 and ${MAX_TIMEOUT_MS}.`);
    }
    if (params.config.providerOrder !== undefined && !Array.isArray(params.config.providerOrder)) {
      errors.push("providerOrder must be a list of provider names.");
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    return {
      ok: true,
      normalizedConfig: { ...config },
    };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const config = parseDriverConfig(params.config);
    const baseMetadata = {
      provider: "sandboxplease",
      sandbox: config.sandbox,
      timeoutMs: config.timeoutMs,
      reuseLease: config.reuseLease,
    };
    try {
      const sandbox = await createClient(config).sandboxes.create(
        buildCreateParams(config, Math.min(PROBE_TIMEOUT_SECONDS, Math.ceil(config.timeoutMs / 1000))),
      );
      try {
        const remoteCwd = await resolveSandboxWorkingDirectory(sandbox);
        return {
          ok: true,
          summary: `Connected to a SandboxPlease sandbox on ${sandbox.provider}.`,
          metadata: {
            ...baseMetadata,
            routedProvider: sandbox.provider,
            sandboxId: sandbox.id,
            remoteCwd,
          },
        };
      } finally {
        await sandbox.kill().catch(() => undefined);
      }
    } catch (error) {
      return {
        ok: false,
        summary: `SandboxPlease sandbox probe failed for ${config.sandbox}.`,
        metadata: { ...baseMetadata, error: formatErrorMessage(error) },
      };
    }
  },

  async onEnvironmentAcquireLease(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    const sandbox = await createClient(config).sandboxes.create(buildCreateParams(config));
    try {
      const remoteCwd = await resolveSandboxWorkingDirectory(sandbox);
      return {
        providerLeaseId: sandbox.id,
        expiresAt: sandbox.info.expires_at,
        metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: false }),
      };
    } catch (error) {
      await sandbox.kill().catch(() => undefined);
      throw error;
    }
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    try {
      const sandbox = await getSandbox(config, params.providerLeaseId);
      if (sandbox.status === "killed") {
        return { providerLeaseId: null, metadata: { expired: true } };
      }
      if (sandbox.status === "paused") await sandbox.resume();
      const remoteCwd = await resolveSandboxWorkingDirectory(sandbox);
      return {
        providerLeaseId: sandbox.id,
        expiresAt: sandbox.info.expires_at,
        metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: true }),
      };
    } catch (error) {
      if (isGone(error)) {
        return { providerLeaseId: null, metadata: { expired: true } };
      }
      throw error;
    }
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const sandbox = await getForCleanup(config, params.providerLeaseId);
    if (!sandbox) return;
    await releaseSandboxBestEffort(sandbox, config.reuseLease);
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const sandbox = await getForCleanup(config, params.providerLeaseId);
    if (!sandbox) return;
    await killSandboxBestEffort(sandbox, "lease destroy");
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const config = parseDriverConfig(params.config);
    const remoteCwd =
      typeof params.lease.metadata?.remoteCwd === "string" &&
      params.lease.metadata.remoteCwd.trim().length > 0
        ? params.lease.metadata.remoteCwd.trim()
        : params.workspace.remotePath ?? params.workspace.localPath ?? "/paperclip-workspace";

    if (params.lease.providerLeaseId) {
      const sandbox = await getRunningSandbox(config, params.lease.providerLeaseId);
      await ensureSandboxWorkspace(sandbox, remoteCwd);
    }

    return {
      cwd: remoteCwd,
      metadata: {
        provider: "sandboxplease",
        remoteCwd,
      },
    };
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    const providerLeaseId = params.lease.providerLeaseId;
    if (!providerLeaseId) {
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "No provider lease ID available for execution.",
      };
    }

    const config = parseDriverConfig(params.config);
    let sandbox: Sandbox;
    try {
      sandbox = await getRunningSandbox(config, providerLeaseId);
    } catch (error) {
      if (isGone(error)) return expiredLeaseResult(providerLeaseId);
      throw error;
    }
    if (sandbox.status === "killed") return expiredLeaseResult(providerLeaseId);

    const baseCommand = buildLoginShellScript({
      command: params.command,
      args: params.args ?? [],
      env: params.env,
    });
    const timeoutMs = params.timeoutMs ?? config.timeoutMs;

    let stagedStdinPath: string | null = null;
    if (params.stdin != null) {
      stagedStdinPath = `/tmp/paperclip-stdin-${randomUUID()}`;
      await sandbox.files.write(stagedStdinPath, params.stdin);
    }

    const command = stagedStdinPath
      ? `${baseCommand} < ${shellQuote(stagedStdinPath)}`
      : baseCommand;

    let stdout = "";
    let stderr = "";
    try {
      const result = await sandbox.exec(command, {
        cwd: params.cwd,
        timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
        onStdout: (data) => {
          stdout += data;
        },
        onStderr: (data) => {
          stderr += data;
        },
      });
      return {
        exitCode: result.exitCode,
        timedOut: false,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (error) {
      if (isGone(error)) return expiredLeaseResult(providerLeaseId);
      if (isCommandTimeout(error)) {
        const message = error.message.split("\n")[0] ?? "";
        const separator = stderr.length > 0 && !stderr.endsWith("\n") ? "\n" : "";
        return { exitCode: null, timedOut: true, stdout, stderr: `${stderr}${separator}${message}\n` };
      }
      throw error;
    } finally {
      if (stagedStdinPath) {
        await sandbox.exec(`rm -f ${shellQuote(stagedStdinPath)}`).catch(() => undefined);
      }
    }
  },
});

export default plugin;
