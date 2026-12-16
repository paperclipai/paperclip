import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { withWorkspaceRestore } from "@paperclipai/adapter-utils/workspace-restore-result";
import { cancellableSandboxStartup } from "@paperclipai/adapter-utils/acpx-engine/startup-cancellation";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import os from "node:os";
import { prepareGrokRemoteProjectAssets } from "./remote-project-assets.js";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  type AdapterManagedRuntimeAsset,
  managedRemoteHomeEnvironment,
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  describeAdapterExecutionTarget,
  adapterExecutionTargetSetupEnv,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  overrideAdapterExecutionTargetRemoteCwd,
  prepareAdapterExecutionTargetRuntime,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCommandForLogs,
  resolveAdapterExecutionTargetTimeoutSec,
  runAdapterExecutionTargetProcess,
  type AdapterExecutionTarget,
  type AdapterSandboxExecutionTarget,
  type AdapterSshExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  buildInvocationEnvForLogs,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  ensurePathInEnv,
  joinPromptSections,
  materializePaperclipSkillCopy,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  readPaperclipRuntimeSkillEntries,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectPaperclipPromptSections,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  resolveLegacyPaperclipDesiredSkillNames,
  refreshPaperclipWorkspaceEnvForExecution,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import { runSshCommand, shellQuote } from "@paperclipai/adapter-utils/ssh";
import { DEFAULT_GROK_LOCAL_MODEL } from "../index.js";
import { copyBackGrokAuth } from "./grok-auth-copyback.js";
import { grokHomeHasSession, grokHomeHasUsableAuth, resolveManagedGrokHomeDir, stageGrokHomeForSync } from "./grok-home.js";
import { isGrokUnknownSessionError, parseGrokJsonl } from "./parse.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function hasNonEmptyEnvValue(env: Record<string, string | undefined>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

interface GrokPromptFile {
  path: string;
  cleanup: () => Promise<void>;
}

function localPromptTempRoot(): string {
  for (const candidate of [process.env.PAPERCLIP_TMPDIR, process.env.TMPDIR]) {
    if (typeof candidate === "string" && path.isAbsolute(candidate)) return candidate;
  }
  return os.tmpdir();
}

async function writeLocalGrokPromptFile(prompt: string): Promise<GrokPromptFile> {
  const dir = await fs.mkdtemp(path.join(localPromptTempRoot(), "paperclip-grok-prompt-"));
  const filePath = path.join(dir, "prompt.txt");
  const cleanup = async () => {
    await fs.rm(dir, { recursive: true, force: true });
  };
  try {
    await fs.writeFile(filePath, prompt, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(filePath, 0o600);
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  return { path: filePath, cleanup };
}

function remotePromptLocation(cwd: string): { dir: string; filePath: string } {
  const dir = path.posix.join(cwd, ".paperclip-runtime", "grok");
  return { dir, filePath: path.posix.join(dir, `prompt-${randomUUID()}.txt`) };
}

function remotePromptWriteScript(dir: string, filePath: string): string {
  return `umask 077 && mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(filePath)}`;
}

async function writeSandboxGrokPromptFile(
  target: AdapterSandboxExecutionTarget,
  cwd: string,
  prompt: string,
): Promise<GrokPromptFile> {
  const runner = target.runner;
  if (!runner) throw new Error("Remote Grok execution has no sandbox runner to place the prompt file.");
  const shell = target.shellCommand === "bash" ? "bash" : "sh";
  const { dir, filePath } = remotePromptLocation(cwd);
  const remove = () => runner.execute({
    command: shell,
    args: ["-c", `rm -f ${shellQuote(filePath)}`],
    cwd: target.remoteCwd,
    timeoutMs: 15_000,
  }).catch(() => undefined);
  const written = await runner.execute({
    command: shell,
    args: ["-c", remotePromptWriteScript(dir, filePath)],
    cwd: target.remoteCwd,
    stdin: prompt,
    timeoutMs: 60_000,
  }).catch(async (error: unknown) => {
    await remove();
    throw error;
  });
  if (written.timedOut || (written.exitCode ?? 1) !== 0) {
    await remove();
    throw new Error("Failed to write the Grok prompt file in the remote workspace.");
  }
  return { path: filePath, cleanup: async () => { await remove(); } };
}

function sshPromptWriteStatus(result: { stdout: string; stderr: string }): {
  exitCode: number | null;
  timedOut: boolean;
} {
  const status = result as { exitCode?: number | null; timedOut?: boolean };
  const reportedExit = Object.prototype.hasOwnProperty.call(result, "exitCode");
  return {
    exitCode: reportedExit ? status.exitCode ?? null : 0,
    timedOut: status.timedOut === true,
  };
}

function sshPromptWriteFailure(error: unknown): { exitCode: number | null; timedOut: boolean } {
  const failure = error as { code?: unknown; killed?: unknown };
  return {
    exitCode: typeof failure.code === "number" ? failure.code : null,
    timedOut: failure.killed === true || failure.code === "ETIMEDOUT",
  };
}

async function writeSshGrokPromptFile(
  target: AdapterSshExecutionTarget,
  cwd: string,
  prompt: string,
): Promise<GrokPromptFile> {
  const { dir, filePath } = remotePromptLocation(cwd);
  const remove = () => runSshCommand(target.spec, `rm -f ${shellQuote(filePath)}`, {
    timeoutMs: 15_000,
    maxBuffer: 64 * 1024,
  }).catch(() => undefined);
  let written: { exitCode: number | null; timedOut: boolean };
  try {
    written = sshPromptWriteStatus(await runSshCommand(target.spec, remotePromptWriteScript(dir, filePath), {
      stdin: prompt,
      timeoutMs: 60_000,
      maxBuffer: 1024 * 1024,
    }));
  } catch (error) {
    written = sshPromptWriteFailure(error);
  }
  if (written.timedOut || (written.exitCode ?? 1) !== 0) {
    await remove();
    throw new Error("Failed to write the Grok prompt file on the SSH host.");
  }
  return { path: filePath, cleanup: async () => { await remove(); } };
}

async function placeGrokPromptFile(
  executionTarget: AdapterExecutionTarget | null | undefined,
  executionTargetIsRemote: boolean,
  cwd: string,
  prompt: string,
): Promise<GrokPromptFile> {
  if (
    executionTargetIsRemote &&
    executionTarget?.kind === "remote" &&
    executionTarget.transport === "sandbox" &&
    executionTarget.runner
  ) {
    return writeSandboxGrokPromptFile(executionTarget, cwd, prompt);
  }
  if (
    executionTargetIsRemote &&
    executionTarget?.kind === "remote" &&
    executionTarget.transport === "ssh" &&
    executionTarget.spec
  ) {
    return writeSshGrokPromptFile(executionTarget, cwd, prompt);
  }
  return writeLocalGrokPromptFile(prompt);
}

function renderPaperclipEnvNote(env: Record<string, string>): string {
  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (paperclipKeys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
    "",
    "",
  ].join("\n");
}

function renderApiAccessNote(env: Record<string, string>): string {
  if (!hasNonEmptyEnvValue(env, "PAPERCLIP_API_URL") || !hasNonEmptyEnvValue(env, "PAPERCLIP_API_KEY")) return "";
  return [
    "Paperclip API access note:",
    "Use shell commands with curl to make Paperclip API requests when needed.",
    "Include X-Paperclip-Run-Id on mutating requests.",
    "",
    "",
  ].join("\n");
}

type StageCleanup = {
  kind: "file" | "dir";
  path: string;
};

type StagedGrokAssets = {
  cleanup: () => Promise<void>;
  stagedSkillsCount: number;
  stagedInstructionsPath: string | null;
  rulesFilePath: string | null;
};

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true).catch(() => false);
}

async function stageGrokProjectAssets(input: {
  cwd: string;
  instructionsFilePath: string;
  skillEntries: Array<{ key: string; runtimeName: string; source: string }>;
  desiredSkillNames: string[];
  onLog: AdapterExecutionContext["onLog"];
}): Promise<StagedGrokAssets> {
  const cleanup: StageCleanup[] = [];
  const ensureCleanupDir = (candidate: string) => {
    cleanup.push({ kind: "dir", path: candidate });
  };
  const ensureCleanupFile = (candidate: string) => {
    cleanup.push({ kind: "file", path: candidate });
  };

  let stagedInstructionsPath: string | null = null;
  let rulesFilePath: string | null = null;
  let stagedSkillsCount = 0;

  const instructionsTarget = path.join(input.cwd, "Agents.md");
  if (input.instructionsFilePath) {
    if (!await pathExists(instructionsTarget)) {
      await fs.copyFile(input.instructionsFilePath, instructionsTarget);
      ensureCleanupFile(instructionsTarget);
      stagedInstructionsPath = instructionsTarget;
    } else if (path.resolve(instructionsTarget) !== path.resolve(input.instructionsFilePath)) {
      rulesFilePath = input.instructionsFilePath;
      await input.onLog(
        "stdout",
        `[paperclip] Grok workspace already contains ${instructionsTarget}; using --rules @${input.instructionsFilePath} instead of overwriting it.\n`,
      );
    }
  } else {
    const canonicalAgents = path.join(input.cwd, "AGENTS.md");
    if (!await pathExists(instructionsTarget) && await pathExists(canonicalAgents)) {
      await fs.copyFile(canonicalAgents, instructionsTarget);
      ensureCleanupFile(instructionsTarget);
      stagedInstructionsPath = instructionsTarget;
    }
  }

  const desiredSet = new Set(input.desiredSkillNames);
  const selectedSkills = input.skillEntries.filter((entry) => desiredSet.has(entry.key));
  if (selectedSkills.length > 0) {
    const claudeDir = path.join(input.cwd, ".claude");
    const skillsRoot = path.join(claudeDir, "skills");
    if (!await pathExists(claudeDir)) {
      await fs.mkdir(claudeDir, { recursive: true });
      ensureCleanupDir(claudeDir);
    }
    if (!await pathExists(skillsRoot)) {
      await fs.mkdir(skillsRoot, { recursive: true });
      ensureCleanupDir(skillsRoot);
    }

    for (const skill of selectedSkills) {
      const target = path.join(skillsRoot, skill.runtimeName);
      if (await pathExists(target)) {
        await input.onLog(
          "stdout",
          `[paperclip] Grok skill target already exists at ${target}; leaving it unchanged.\n`,
        );
        continue;
      }
      await materializePaperclipSkillCopy(skill.source, target);
      ensureCleanupDir(target);
      stagedSkillsCount += 1;
    }
  }

  return {
    stagedSkillsCount,
    stagedInstructionsPath,
    rulesFilePath,
    cleanup: async () => {
      for (const entry of [...cleanup].reverse()) {
        if (entry.kind === "file") {
          await fs.rm(entry.path, { force: true }).catch(() => undefined);
          continue;
        }
        await fs.rm(entry.path, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

function resolveBillingType(env: Record<string, string>): "api" | "subscription" {
  return hasNonEmptyEnvValue(env, "XAI_API_KEY") ? "api" : "subscription";
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const target = ctx.executionTarget;
  if (!ctx.signal || !ctx.stopRemoteStartup || target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner) {
    return executeTurn(ctx);
  }

  // Direct remote commands have no host child process to kill. Register before
  // setup and retain ownership until the host verifies this sandbox has stopped.
  await ctx.onCancellationReady?.();
  const cancelled = (result?: AdapterExecutionResult): AdapterExecutionResult => ({
    exitCode: null,
    signal: null,
    timedOut: false,
    ...result,
    errorCode: "cancelled",
    errorMessage: "Grok execution was cancelled",
    resultJson: {
      ...result?.resultJson,
      executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString() },
    },
  });
  if (ctx.signal.aborted) {
    // The host may already have acquired a lease before adapter registration.
    await ctx.stopRemoteStartup();
    return { ...cancelled(), executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };
  }
  // Keep the existing setup boundary armed for the whole direct CLI invocation:
  // unlike ACP adapters, Grok has no turn-level cancellation protocol.
  const cancellation = cancellableSandboxStartup(ctx);
  let result: AdapterExecutionResult | undefined;
  let failure: unknown;
  let failed = false;
  try {
    result = await executeTurn(cancellation.context);
  } catch (error) {
    failure = error;
    failed = true;
  }
  try {
    await cancellation.finish();
  } catch (error) {
    failure = error;
    failed = true;
  }
  if (cancellation.stopAcknowledged()) return cancelled(result);
  if (failed) throw failure;
  return result!;
}

async function executeTurn(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);
  const useSshHostAuth = executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === true;

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const command = asString(config.command, "grok");
  const model = asString(config.model, DEFAULT_GROK_LOCAL_MODEL).trim();
  // No default permission mode: Grok >= 1.0 enforces `dontAsk` as
  // deny-by-default and it overrides --always-approve, so passing it broke
  // every unattended run (the first tool call died with "User cancelled the
  // execution for tool ..."). --always-approve alone is the unattended policy.
  const permissionMode = asString(config.permissionMode, "").trim();
  const reasoningEffort = asString(config.reasoningEffort, "").trim();
  const maxTurns = asNumber(config.maxTurns, 0);
  const alwaysApprove = asBoolean(config.alwaysApprove, true);
  const disableWebSearch = asBoolean(config.disableWebSearch, true);

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  await ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd);

  const grokSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredGrokSkillNames = resolveLegacyPaperclipDesiredSkillNames(config, grokSkillEntries);
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const projectAssetsDir = executionTargetIsRemote && executionTarget?.workspaceRealization?.mode === "in_place"
    ? await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-grok-assets-")) : null;
  const stagedAssets = await stageGrokProjectAssets({
    cwd: projectAssetsDir ?? cwd,
    instructionsFilePath,
    skillEntries: grokSkillEntries,
    desiredSkillNames: desiredGrokSkillNames,
    onLog,
  }).catch(async error => { if (projectAssetsDir) await fs.rm(projectAssetsDir, { recursive: true, force: true }); throw error; });
  let remoteProjectAssets: Awaited<ReturnType<typeof prepareGrokRemoteProjectAssets>> | null = null;
  let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
  // Declared here (not inside the try) so the outer `finally` can remove it on
  // every exit path (teardown and setup failure alike), mirroring the Codex
  // adapter's `stagedCodexHomeDir` handling.
  let stagedGrokHomeDir: string | null = null;

  const executeTurn = async (): Promise<AdapterExecutionResult> => {
    const envConfig = parseObject(config.env);
    const env: Record<string, string> = {
      ...buildPaperclipEnv(agent, ctx.agentIdentity),
      ...buildRuntimeToolsEnv(ctx.runtimeTools),
    };
    env.PAPERCLIP_RUN_ID = runId;
    const wakeTaskId =
      (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
      (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
      null;
    const wakeReason =
      typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
        ? context.wakeReason.trim()
        : null;
    const wakeCommentId =
      (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
      (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
      null;
    const approvalId =
      typeof context.approvalId === "string" && context.approvalId.trim().length > 0
        ? context.approvalId.trim()
        : null;
    const approvalStatus =
      typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
        ? context.approvalStatus.trim()
        : null;
    const linkedIssueIds = Array.isArray(context.issueIds)
      ? context.issueIds.filter((value: unknown): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
    if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
    if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
    if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
    if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
    if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
    if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
    if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
    refreshPaperclipWorkspaceEnvForExecution({
      env,
      envConfig,
      workspaceCwd: effectiveWorkspaceCwd,
      workspaceSource,
      workspaceId,
      workspaceRepoUrl,
      workspaceRepoRef,
      workspaceHints,
      agentHome,
      executionTargetIsRemote,
      executionCwd: effectiveExecutionCwd,
    });
    if (authToken) {
      env.PAPERCLIP_API_KEY = authToken;
    }
    // Held before the remote block below, so the remote lane can stage this
    // same host home into the sandbox without re-resolving it.
    const hostGrokHome = config.managedAiConnection ? asString(env.GROK_HOME, "") : resolveManagedGrokHomeDir(process.env, agent.companyId);
    // Subscription mode (no XAI_API_KEY): pin GROK_HOME to the company-scoped
    // home a completed device login wrote. Do not pin an empty local home —
    // that shadows the host `~/.grok` login and fails with "Not signed in"
    // (#13568). Remote/sandbox runs and managed AI connections still pin so
    // they cannot fall through to the host credential. The API-key path below
    // (`resolveBillingType`) stays unchanged when the key exists.
    // Explicit empty overrides clear inherited API keys in the child process.
    // Use the same precedence here when selecting its credential home.
    const isGrokSubscriptionMode = !hasNonEmptyEnvValue(
      config.managedAiConnection ? env : { ...process.env, ...env },
      "XAI_API_KEY",
    );
    if (isGrokSubscriptionMode && !useSshHostAuth) {
      const pinManagedHome =
        executionTargetIsRemote ||
        Boolean(config.managedAiConnection) ||
        (hostGrokHome.length > 0 && await grokHomeHasUsableAuth(hostGrokHome));
      if (pinManagedHome) {
        env.GROK_HOME = hostGrokHome;
      }
    }

    const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const graceSec = asNumber(config.graceSec, 20);
    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId,
      target: executionTarget,
      installCommand: ctx.runtimeCommandSpec?.installCommand,
      detectCommand: ctx.runtimeCommandSpec?.detectCommand,
      cwd,
      env,
      timeoutSec,
      graceSec,
      onLog,
    });

    if (executionTargetIsRemote) {
      await onLog(
        "stdout",
        `[paperclip] Syncing Grok workspace to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
      );
      // Stage only the credential file the remote lane needs into a curated
      // temp dir and ship THAT as the `home` asset, the same curated-snapshot
      // approach the Codex adapter uses. Subscription mode only: an API-key
      // run authenticates from the environment variable and needs no home.
      if (isGrokSubscriptionMode && !useSshHostAuth) {
        stagedGrokHomeDir = await stageGrokHomeForSync(hostGrokHome, { runId });
      }
      const preparedExecutionTargetRuntime = await prepareAdapterExecutionTargetRuntime({
        privateRuntime: Boolean(config.managedAiConnection),
        runId,
        target: executionTarget,
        adapterKey: "grok",
        workspaceLocalDir: cwd,
        timeoutSec,
        installCommand: ctx.runtimeCommandSpec?.installCommand ?? null,
        detectCommand: ctx.runtimeCommandSpec?.detectCommand ?? command,
        onProgress: (line) => onLog("stdout", line),
        onRuntimeProgress: ctx.onRuntimeProgress,
        assets: projectAssetsDir || stagedGrokHomeDir ? [
          ...(projectAssetsDir ? [{ key: "project", localDir: projectAssetsDir, followSymlinks: false }] : []),
          ...(stagedGrokHomeDir
          ? [
              {
                key: "home",
                localDir: stagedGrokHomeDir,
                followSymlinks: true,
                // Outbound (sandbox to host) copy-out: at teardown, read the
                // sandbox's `auth.json` and — guarded by the direction-
                // agnostic decision predicate under a directory lock —
                // atomically install it onto the shared host credential when
                // it is a strictly-later same-identity copy. The destination
                // is always the server-derived managed Grok home, never a
                // value read from `env.GROK_HOME`. A copy-out failure never
                // fails the run: `copyBackGrokAuth` logs the errno code and
                // rethrows, and this callback swallows that rejection.
                restore: async ({ assetDir, readFile }: Parameters<NonNullable<AdapterManagedRuntimeAsset["restore"]>>[0]) =>
                  void (await copyBackGrokAuth({
                    readSandboxAuth: () => readFile(path.posix.join(assetDir, "auth.json")),
                    hostHomeDir: hostGrokHome,
                    log: (line) => onLog("stdout", `${line}\n`),
                    env: process.env,
                  }).catch(() => undefined)),
              },
            ]
          : []),
        ] : undefined,
      });
      restoreRemoteWorkspace = async () => {
        try { await remoteProjectAssets?.cleanup(); }
        finally { await preparedExecutionTargetRuntime.restoreWorkspace((line) => onLog("stdout", line)); }
      };
      if (projectAssetsDir) remoteProjectAssets = await prepareGrokRemoteProjectAssets({ runId, target: executionTarget!,
        cwd: preparedExecutionTargetRuntime.workspaceRemoteDir ?? effectiveExecutionCwd, assets: preparedExecutionTargetRuntime.assetDirs.project! });
      effectiveExecutionCwd = preparedExecutionTargetRuntime.workspaceRemoteDir ?? effectiveExecutionCwd;
      refreshPaperclipWorkspaceEnvForExecution({
        env,
        envConfig,
        workspaceCwd: effectiveWorkspaceCwd,
        workspaceSource,
        workspaceId,
        workspaceRepoUrl,
        workspaceRepoRef,
        workspaceHints,
        agentHome,
        executionTargetIsRemote,
        executionCwd: effectiveExecutionCwd,
      });
      // Set GROK_HOME after the refresh above, so the refresh cannot overwrite
      // it. The fixed fallback path mirrors `prepareAdapterExecutionTargetRuntime`'s
      // own `home` asset layout, in case `assetDirs.home` is absent.
      if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false && config.managedAiConnection && preparedExecutionTargetRuntime.runtimeRootDir) Object.assign(env, managedRemoteHomeEnvironment(preparedExecutionTargetRuntime.runtimeRootDir));
      if (isGrokSubscriptionMode && !useSshHostAuth) {
        env.GROK_HOME =
          preparedExecutionTargetRuntime.assetDirs.home ??
          path.posix.join(effectiveExecutionCwd, ".paperclip-runtime", "grok", "home");
      }
    }

    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    const effectiveEnv = Object.fromEntries(
      Object.entries({ ...process.env, ...env }).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const runtimeEnv = ensurePathInEnv(effectiveEnv);
    const setupEnv = await adapterExecutionTargetSetupEnv(executionTarget, env, runtimeEnv);
    await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, setupEnv, {
      installCommand: ctx.runtimeCommandSpec?.installCommand ?? null,
      timeoutSec,
    });
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
    const loggedEnv = buildInvocationEnvForLogs(env, {
      runtimeEnv,
      includeRuntimeKeys: ["HOME"],
      resolvedCommand,
    });
    const billingType = resolveBillingType(effectiveEnv);

    const runtimeSessionParams = parseObject(runtime.sessionParams);
    const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
    const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
    const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
    const missingManagedSession = !executionTargetIsRemote && Boolean(config.managedAiConnection) &&
      Boolean(runtimeSessionId) && !await grokHomeHasSession(asString(env.GROK_HOME, ""), runtimeSessionId);
    const canResumeSession =
      runtimeSessionId.length > 0 &&
      !missingManagedSession &&
      (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(effectiveExecutionCwd)) &&
      adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
    const sessionId = canResumeSession ? runtimeSessionId : null;
    if (missingManagedSession) {
      await onLog("stdout", "[paperclip] Selected Grok session history is unavailable. Starting a fresh session with the task handoff instead of remote subscription recovery.\n");
    } else if (executionTargetIsRemote && runtimeSessionId && !canResumeSession) {
      await onLog(
        "stdout",
        `[paperclip] Grok session "${runtimeSessionId}" does not match the current remote execution identity and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh remote session.\n`,
      );
    } else if (runtimeSessionId && !canResumeSession) {
      await onLog(
        "stdout",
        `[paperclip] Grok session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
      );
    }

    const commandNotes = (() => {
      const notes: string[] = ["Prompt is passed to Grok via --prompt-file in headless mode."];
      if (alwaysApprove) notes.push("Added --always-approve for unattended execution.");
      if (stagedAssets.stagedInstructionsPath) {
        notes.push(`Staged project instructions at ${stagedAssets.stagedInstructionsPath} for native Grok discovery.`);
      }
      if (stagedAssets.rulesFilePath) {
        notes.push(`Applied fallback instructions via --rules @${stagedAssets.rulesFilePath}.`);
      }
      if (stagedAssets.stagedSkillsCount > 0) {
        notes.push(`Staged ${stagedAssets.stagedSkillsCount} Paperclip skill(s) into .claude/skills for native Grok discovery.`);
      }
      return notes;
    })();

    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
    const paperclipEnvNote = renderPaperclipEnvNote(env);
    const apiAccessNote = renderApiAccessNote(env);

    const buildArgs = (resumeSessionId: string | null, promptFilePath: string) => {
      const args = ["--cwd", effectiveExecutionCwd, "--output-format", "streaming-json"];
      if (resumeSessionId) args.push("--resume", resumeSessionId);
      if (model && model !== DEFAULT_GROK_LOCAL_MODEL) args.push("--model", model);
      if (reasoningEffort) args.push("--reasoning-effort", reasoningEffort);
      if (maxTurns > 0) args.push("--max-turns", String(maxTurns));
      if (permissionMode) args.push("--permission-mode", permissionMode);
      if (alwaysApprove) args.push("--always-approve");
      if (disableWebSearch) args.push("--disable-web-search");
      const rulesFilePath = remoteProjectAssets?.rulesFilePath ?? stagedAssets.rulesFilePath;
      if (rulesFilePath) args.push("--rules", `@${rulesFilePath}`);
      const extraArgs = (() => {
        const fromExtraArgs = asStringArray(config.extraArgs);
        if (fromExtraArgs.length > 0) return fromExtraArgs;
        return asStringArray(config.args);
      })();
      if (extraArgs.length > 0) args.push(...extraArgs);
      args.push("--prompt-file", promptFilePath);
      return args;
    };

    const runAttempt = async (resumeSessionId: string | null) => {
      await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
      ctx.signal?.throwIfAborted();
      const attemptSections = selectPaperclipPromptSections(context, {
        resumedSession: Boolean(resumeSessionId),
        includeCommunicationGuidance: false,
      });
      const attemptWakePrompt = attemptSections.wakePrompt;
      const attemptRenderedPrompt = Boolean(resumeSessionId) && attemptWakePrompt.length > 0
        || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
      const attemptBasePrompt = joinPromptSections([
        attemptWakePrompt,
        attemptSections.taskContextNote,
        sessionHandoffNote,
        paperclipEnvNote,
        apiAccessNote,
        attemptRenderedPrompt,
      ]);
      const prompt = joinPromptSections([
        selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
        attemptBasePrompt,
      ]);
      const promptMetrics = {
        promptChars: prompt.length,
        wakePromptChars: attemptWakePrompt.length,
        taskContextChars: attemptSections.taskContextNote.length,
        sessionHandoffChars: sessionHandoffNote.length,
        runtimeNoteChars: paperclipEnvNote.length + apiAccessNote.length,
        heartbeatPromptChars: attemptRenderedPrompt.length,
      };
      const promptFile = await placeGrokPromptFile(
        runtimeExecutionTarget,
        executionTargetIsRemote,
        effectiveExecutionCwd,
        prompt,
      );
      try {
        const args = buildArgs(resumeSessionId, promptFile.path);
        if (onMeta) {
          await onMeta({
            adapterType: "grok_local",
            command: resolvedCommand,
            cwd: effectiveExecutionCwd,
            commandNotes,
            commandArgs: args.map((value) => (
              value === promptFile.path ? `<prompt-file ${prompt.length} chars>` : value
            )),
            env: loggedEnv,
            prompt,
            promptMetrics: { ...promptMetrics, promptChars: prompt.length },
            context,
          });
        }

        const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
          onProcessStopped: providerStop.beginInvocation(),
          cwd,
          env,
          timeoutSec,
          graceSec,
          onSpawn,
          onRuntimeProgress: ctx.onRuntimeProgress,
          onLog,
        });
        return {
          proc,
          parsed: parseGrokJsonl(proc.stdout),
        };
      } finally {
        await promptFile.cleanup();
      }
    };

    const toResult = (
      attempt: {
        proc: {
          exitCode: number | null;
          signal: string | null;
          timedOut: boolean;
          stdout: string;
          stderr: string;
        };
        parsed: ReturnType<typeof parseGrokJsonl>;
      },
      clearSessionOnMissingSession = false,
      isRetry = false,
    ): AdapterExecutionResult => {
      const failed = attempt.proc.timedOut || (attempt.proc.exitCode ?? 0) !== 0;
      const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
      const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
      const fallbackErrorMessage =
        parsedError ||
        stderrLine ||
        `Grok exited with code ${attempt.proc.exitCode ?? -1}`;

      const canFallbackToRuntimeSession = !isRetry && !missingManagedSession;
      const resolvedSessionId = attempt.parsed.sessionId
        ?? (canFallbackToRuntimeSession ? (runtimeSessionId ?? runtime.sessionId ?? null) : null);
      const resolvedSessionParams = resolvedSessionId
        ? ({
          sessionId: resolvedSessionId,
          cwd: effectiveExecutionCwd,
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
          ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          ...(executionTargetIsRemote
            ? {
                remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
              }
            : {}),
        } as Record<string, unknown>)
        : null;

      return {
        exitCode: attempt.proc.exitCode,
        signal: attempt.proc.signal,
        timedOut: attempt.proc.timedOut,
        errorMessage: attempt.proc.timedOut ? `Timed out after ${timeoutSec}s` : failed ? fallbackErrorMessage : null,
        usage: {
          inputTokens: attempt.parsed.inputTokens,
          outputTokens: attempt.parsed.outputTokens,
          cachedInputTokens: attempt.parsed.cachedInputTokens,
        },
        // Each `--single` invocation reports usage for just that process, not
        // a running total for the resumed session, so the server must not
        // delta it against the previous run's usage.
        usageBasis: "per_run",
        sessionId: resolvedSessionId,
        sessionParams: resolvedSessionParams,
        sessionDisplayId: resolvedSessionId,
        provider: "xai",
        biller: billingType === "api" ? "xai" : "grok",
        model,
        billingType,
        // Subscription billing (OAuth/SuperGrok) has no marginal dollar cost per run,
        // so we only surface costUsd for metered API-key billing.
        costUsd: billingType === "api" ? attempt.parsed.costUsd : null,
        resultJson: {
          stopReason: attempt.parsed.stopReason,
          finalResponseRecorded: attempt.parsed.stopReason === "EndTurn" && Boolean(attempt.parsed.summary?.trim()),
          requestId: attempt.parsed.requestId,
          ...(failed ? { stderr: attempt.proc.stderr } : {}),
        },
        summary: attempt.parsed.summary,
        clearSession: Boolean(clearSessionOnMissingSession && !resolvedSessionId),
      };
    };

    const initial = await runAttempt(sessionId);
    ctx.signal?.throwIfAborted();
    if (
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      isGrokUnknownSessionError(initial.proc.stdout, initial.proc.stderr)
    ) {
      await onLog(
        "stdout",
        `[paperclip] Grok resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
      );
      const retry = await runAttempt(null);
      return toResult(retry, true, true);
    }

    return toResult(initial, missingManagedSession);
  };

  try {
    return await withWorkspaceRestore(
      async () => {
        let result: AdapterExecutionResult;
        let collectionFailed = false;
        const collectionFailureMessage = "Instruction collection failed after provider stop. No instruction save is claimed.";
        try {
          result = await executeTurn();
        } finally {
          try {
            await providerStop.collectBeforeRestore();
          } catch {
            collectionFailed = true;
            await onLog("stderr", `[paperclip] ${collectionFailureMessage}\n`).catch(() => undefined);
          }
        }
        if (!collectionFailed) return result;
        const providerFailed = result.timedOut || result.signal || result.errorCode
          || (result.exitCode !== null && result.exitCode !== 0);
        return {
          ...result,
          ...(!providerFailed ? { errorCode: "instruction_collection_failed" } : {}),
          errorMessage: [result.errorMessage, collectionFailureMessage].filter(Boolean).join(" "),
          resultJson: { ...result.resultJson, instructionCollectionFailure: "collection_failed" },
        };
      },
      async () => { await restoreRemoteWorkspace?.(); },
    );
  } finally {
    // Cleanup runs after settlement on both success and failure.
    if (stagedGrokHomeDir) {
      await fs.rm(stagedGrokHomeDir, { recursive: true, force: true }).catch(async (error) => {
        await onLog(
          "stderr",
          `[paperclip] Failed to remove staged Grok home "${stagedGrokHomeDir}": ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
    }
    await stagedAssets.cleanup();
    if (projectAssetsDir) await fs.rm(projectAssetsDir, { recursive: true, force: true });
  }
}
