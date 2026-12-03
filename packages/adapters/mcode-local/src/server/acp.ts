import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import { readAdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import {
  DEFAULT_ACP_ENGINE_MODE,
  DEFAULT_ACP_ENGINE_NON_INTERACTIVE_PERMISSIONS,
  DEFAULT_ACP_ENGINE_PERMISSION_MODE,
  DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
} from "@paperclipai/adapter-utils/acpx-engine/constants";
import type { AcpxEngineExecutorOptions } from "@paperclipai/adapter-utils/acpx-engine/execute";
import {
  asString,
  asStringArray,
  buildRuntimeToolsEnv,
  ensureCommandResolvable,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import { DEFAULT_MCODE_LOCAL_MODEL } from "../index.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const packageRootDir = path.resolve(moduleDir, "../..");

type McodeAcpExecutorOptions = Omit<
  AcpxEngineExecutorOptions,
  "adapterType" | "moduleDir" | "packageRootDir"
>;

type McodeAcpExecutor = (ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>;

type McodeAvailabilityInput =
  Pick<AdapterExecutionContext, "config"> &
  Partial<Pick<AdapterExecutionContext, "executionTarget" | "executionTransport">>;

const EFFORT_CAPABLE_MODEL = /MiniMax-M3\.1/;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

export function resolveMcodeAcpCommand(config: Record<string, unknown>): string {
  const configured = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  if (configured) return configured;
  const command = firstNonEmptyString(config.command) ?? "mcode";
  const base = [`${/^[\w./@:+-]+$/.test(command) ? command : shellQuote(command)} acp`];
  for (const arg of asStringArray(config.extraArgs)) base.push(shellQuote(arg));
  return base.join(" ");
}

export function firstShellWord(command: string): string {
  let word = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "\\" && i + 1 < command.length) word += command[++i];
    else if (/\s/.test(char)) {
      if (word) break;
    } else word += char;
  }
  return word;
}

export function buildMcodeAcpConfig(
  config: Record<string, unknown>,
  runtimeTools?: AdapterExecutionContext["runtimeTools"],
): Record<string, unknown> {
  const stateDir = firstNonEmptyString(config.stateDir, config.acpStateDir);
  const next: Record<string, unknown> = {
    ...config,
    agent: "mcode",
    mode: firstNonEmptyString(config.mode, config.acpMode) ?? DEFAULT_ACP_ENGINE_MODE,
    permissionMode:
      firstNonEmptyString(config.permissionMode, config.acpPermissionMode) ??
      DEFAULT_ACP_ENGINE_PERMISSION_MODE,
    nonInteractivePermissions:
      firstNonEmptyString(config.nonInteractivePermissions, config.acpNonInteractivePermissions) ??
      DEFAULT_ACP_ENGINE_NON_INTERACTIVE_PERMISSIONS,
    warmHandleIdleMs:
      config.warmHandleIdleMs ??
      config.acpWarmHandleIdleMs ??
      DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
    agentCommand: resolveMcodeAcpCommand(config),
    env: { ...buildRuntimeToolsEnv(runtimeTools), ...parseObject(config.env) },
    ...(stateDir ? { stateDir } : {}),
  };
  const model = asString(next.model, "").trim();
  if (!model || model === DEFAULT_MCODE_LOCAL_MODEL) delete next.model;
  if (!EFFORT_CAPABLE_MODEL.test(model || DEFAULT_MCODE_LOCAL_MODEL)) {
    delete next.effort;
    delete next.thinkingEffort;
  }
  return next;
}

export function createMcodeAcpExecutor(options: McodeAcpExecutorOptions = {}): McodeAcpExecutor {
  let executor: McodeAcpExecutor | null = null;
  return async (ctx) => {
    if (!executor) {
      const { createAcpxEngineExecutor } = await import("@paperclipai/adapter-utils/acpx-engine/execute");
      executor = createAcpxEngineExecutor({ ...options, adapterType: "mcode_local", moduleDir, packageRootDir });
    }
    return executor({ ...ctx, config: buildMcodeAcpConfig(ctx.config, ctx.runtimeTools) });
  };
}

function resolveConfigPath(config: Record<string, unknown>): string {
  const { PATH } = parseObject(config.env);
  return typeof PATH === "string" && PATH.trim().length > 0 ? PATH : process.env.PATH ?? "";
}

export async function mcodeAcpUnavailableReason(input: McodeAvailabilityInput): Promise<string | null> {
  const target = readAdapterExecutionTarget({
    executionTarget: input.executionTarget,
    legacyRemoteExecution: input.executionTransport?.remoteExecution,
  });
  if (target?.kind === "remote") {
    return "MiniMax Code runs on the local environment only.";
  }
  const command = resolveMcodeAcpCommand(input.config);
  const token = firstShellWord(command);
  try {
    await ensureCommandResolvable(token, asString(input.config.cwd, process.cwd()), {
      PATH: resolveConfigPath(input.config),
    });
  } catch {
    return `MiniMax Code ACP command is not available: ${command}.`;
  }
  return null;
}

export async function testMcodeAcpEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);

  const cwd = asString(config.cwd, process.cwd());
  try {
    await fs.mkdir(cwd, { recursive: true });
    checks.push({
      code: "mcode_cwd_valid",
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: "mcode_cwd_invalid",
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  const unavailable = await mcodeAcpUnavailableReason({ config, executionTarget: ctx.executionTarget });
  checks.push(
    unavailable
      ? {
          code: "mcode_command_missing",
          level: "error",
          message: unavailable,
          hint: "Install MiniMax Code with `npm install -g @minimax-ai/code`, or set command to its absolute path.",
        }
      : {
          code: "mcode_command_resolvable",
          level: "info",
          message: `MiniMax Code ACP command is executable: ${resolveMcodeAcpCommand(config)}`,
          hint: "Sign in on this host with `mcode login --region cn` or `mcode login --region global` before the first run.",
        },
  );

  return {
    adapterType: ctx.adapterType,
    status: checks.some((check) => check.level === "error") ? "fail" : "pass",
    checks,
    testedAt: new Date().toISOString(),
  };
}
