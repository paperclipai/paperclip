import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  asNumber,
  asString,
  asStringArray,
  buildInvocationEnvForLogs,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  ensurePathInEnv,
  hydrateFreshSessionHandoff,
  isForbiddenConfigEnvKey,
  isPaperclipRecoveryWakePayload,
  isPaperclipRuntimeEnvKey,
  joinPromptSections,
  parseObject,
  renderTemplate,
  resolveCommandForLogs,
  sanitizeInheritedPaperclipEnv,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "@paperclipai/adapter-utils/server-utils";
import {
  adapterExecutionTargetRemoteCwd,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import {
  createAtomCodeJsonlParser,
  parseAtomCodeJsonl,
  describeAtomCodeFailure,
  isAtomCodeAuthRequired,
} from "./parse.js";

function sessionIdFromParams(params: Record<string, unknown> | null): string | null {
  if (!params) return null;
  const raw = params.sessionId ?? params.session_id;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

/**
 * Run one AtomCode turn.
 *
 * AtomCode is a single-binary CLI whose provider, model and credentials live in
 * ~/.atomcode/config.toml (or ATOMCODE_* env). Paperclip therefore does not
 * inject a provider key: it renders the prompt, runs the agent headless, and
 * carries the session id forward so the next heartbeat resumes the same
 * conversation.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const previousSessionId = sessionIdFromParams(runtime.sessionParams);
  const resumed = Boolean(previousSessionId);

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const command = asString(config.command, "atomcode");
  const model = asString(config.model, "").trim();
  const provider = asString(config.provider, "").trim();
  const extraArgs = asStringArray(config.extraArgs);

  // The assigned task, the wake message and the connection instructions all
  // arrive in server-owned context sections: the identity template alone does
  // not carry them, and `context.connectionInstructions` is a {text, digest}
  // snapshot that a bare asString would drop.
  await hydrateFreshSessionHandoff(ctx, { resumedSession: resumed });
  const promptSections = selectPaperclipPromptSections(context, {
    resumedSession: resumed,
    includeCommunicationGuidance: false,
  });
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  // A resumed session already carries the identity template; re-sending it
  // with every wake delta would only bloat the conversation.
  const renderedTemplate =
    (resumed && promptSections.wakePrompt.length > 0) ||
    isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(promptTemplate, {
          agent: { id: agent.id, name: agent.name, companyId: agent.companyId },
          ...context,
        });
  const prompt = joinPromptSections([
    selectInitialCommunicationGuidance(context, { resumedSession: resumed }),
    promptSections.wakePrompt,
    promptSections.taskContextNote,
    sessionHandoffNote,
    renderedTemplate,
  ]);

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    // This adapter declares runtimeToolDelivery: "environment", so the
    // runtime-tools URL and token must reach the child process — without
    // them, connection search and access requests are dead on arrival.
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value !== "string") continue;
    // Runtime PAPERCLIP_* always wins over config, and PAPERCLIP_API_KEY is
    // never accepted from config — the harness-minted run token is the only
    // source.
    if (isForbiddenConfigEnvKey(key)) continue;
    if (isPaperclipRuntimeEnvKey(key) && key in env) continue;
    env[key] = value;
  }
  env.PAPERCLIP_RUN_ID = runId;
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  // Unattended runs must not block on an update prompt or a colour query.
  env.CI = env.CI ?? "1";
  env.NO_COLOR = env.NO_COLOR ?? "1";

  // The task's workspace (project checkout or isolated worktree) wins over
  // the configured default, so a run never edits files outside its selected
  // workspace. A remote target runs in the target's own directory.
  const workspaceCwd = asString(parseObject(context.paperclipWorkspace).cwd, "");
  const configuredCwd = asString(config.cwd, "");
  const cwd = workspaceCwd || configuredCwd || process.cwd();
  const executionTarget = ctx.executionTarget ?? null;
  const effectiveCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 15);

  // The flags a run uses, minus the prompt. Kept separately because the
  // prompt is a bare argument: filtering the real argv by value would also
  // drop an unrelated arg that happens to equal it.
  const loggedArgs = ["-p", "--output-format", "jsonl"];
  if (model) loggedArgs.push("--model", model);
  if (provider) loggedArgs.push("--provider", provider);
  if (previousSessionId) loggedArgs.push("--resume", previousSessionId);
  loggedArgs.push(...extraArgs);

  const args = ["-p", prompt, "--output-format", "jsonl"];
  if (model) args.push("--model", model);
  if (provider) args.push("--provider", provider);
  if (previousSessionId) args.push("--resume", previousSessionId);
  args.push(...extraArgs);

  const runtimeEnv = ensurePathInEnv({
    ...sanitizeInheritedPaperclipEnv(process.env),
    ...env,
  });
  const resolvedCommand = await resolveCommandForLogs(command, cwd, runtimeEnv);

  if (onMeta) {
    await onMeta({
      adapterType: "atomcode_local",
      command: resolvedCommand,
      cwd: effectiveCwd,
      commandArgs: loggedArgs,
      // The prompt can be long and is already in the run log; keep the meta
      // short by reporting its size rather than its text.
      promptMetrics: { promptChars: prompt.length },
      env: buildInvocationEnvForLogs(env, {
        runtimeEnv,
        includeRuntimeKeys: ["HOME", "ATOMCODE_HOME"],
        resolvedCommand,
      }),
    });
  }

  // Parse while the run streams: the process buffer only retains the last
  // 4 MiB, so a long turn could push `run.started` — and the session id it
  // carries — out of the buffer before an end-of-run parse ever sees it.
  const parser = createAtomCodeJsonlParser();
  const proc = await runAdapterExecutionTargetProcess(
    runId,
    executionTarget,
    command,
    args,
    {
      cwd: effectiveCwd,
      env,
      timeoutSec,
      graceSec,
      onLog: async (stream, chunk) => {
        if (stream === "stdout") parser.feed(chunk);
        await onLog(stream, chunk);
      },
      onSpawn,
    },
  );

  let parsed = parser.finish();
  if (
    !parsed.sessionId &&
    !parsed.sawTurnCompleted &&
    parsed.messages.length === 0 &&
    proc.stdout
  ) {
    // Nothing reached the streaming parser (a transport that buffers instead
    // of chunking); fall back to the retained tail. State is empty, so this
    // cannot double-count records the stream already delivered.
    parsed = parseAtomCodeJsonl(proc.stdout);
  }
  const effectiveExitCode = parsed.exitCode ?? proc.exitCode;
  const failure = describeAtomCodeFailure(proc.stdout, proc.stderr);
  const authRequired = isAtomCodeAuthRequired(`${proc.stdout || ""}\n${proc.stderr || ""}`);
  const sawTerminalEvent = parsed.sawTurnCompleted;

  if (proc.timedOut) {
    return {
      exitCode: effectiveExitCode,
      signal: proc.signal,
      timedOut: true,
      usage: parsed.usage,
      usageBasis: "per_run",
      usageComplete: sawTerminalEvent,
      provider: parsed.provider,
      model: parsed.model ?? (model || null),
      errorMessage: `Timed out after ${timeoutSec}s`,
      // A timeout is not proof the session is unusable; keep it resumable.
      sessionId: parsed.sessionId ?? previousSessionId,
      sessionParams: parsed.sessionId
        ? { sessionId: parsed.sessionId, cwd: effectiveCwd }
        : runtime.sessionParams,
      sessionDisplayId: parsed.sessionId ?? previousSessionId,
    };
  }

  const failed = (effectiveExitCode ?? 0) !== 0;
  return {
    exitCode: effectiveExitCode,
    signal: proc.signal,
    timedOut: false,
    usage: parsed.usage,
    usageBasis: "per_run",
    usageComplete: sawTerminalEvent,
    errorMessage: failed ? failure ?? `AtomCode exited with code ${effectiveExitCode}` : null,
    errorCode: failed && authRequired ? "atomcode_auth_required" : proc.errorCode ?? null,
    provider: parsed.provider,
    model: parsed.model ?? (model || null),
    billingType: "unknown",
    sessionId: parsed.sessionId ?? previousSessionId,
    sessionParams: parsed.sessionId
      ? { sessionId: parsed.sessionId, cwd: effectiveCwd }
      : runtime.sessionParams,
    sessionDisplayId: parsed.sessionId ?? previousSessionId,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
      messages: parsed.messages,
      toolCalls: parsed.toolCalls,
      turnTotalTokens: parsed.turnTotalTokens,
    },
  };
}
