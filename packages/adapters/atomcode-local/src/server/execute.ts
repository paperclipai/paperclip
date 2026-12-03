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
  ensurePathInEnv,
  isForbiddenConfigEnvKey,
  isPaperclipRuntimeEnvKey,
  joinPromptSections,
  parseObject,
  renderTemplate,
  resolveCommandForLogs,
  runChildProcess,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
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

  const prompt = joinPromptSections([
    renderTemplate(promptTemplate, {
      agent: { id: agent.id, name: agent.name, companyId: agent.companyId },
      ...context,
    }),
    asString(context.connectionInstructions, ""),
  ]);

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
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

  const cwd = asString(config.cwd, process.cwd());
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 15);
  const previousSessionId = sessionIdFromParams(runtime.sessionParams);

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
      cwd,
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

  const proc = await runChildProcess(runId, command, args, {
    cwd,
    env,
    timeoutSec,
    graceSec,
    onLog,
    onSpawn,
  });

  // Parsed once from the complete buffer: the server already records raw stdout
  // for the transcript, so incremental parsing here would only duplicate it.
  const parsed = parseAtomCodeJsonl(proc.stdout);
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
        ? { sessionId: parsed.sessionId, cwd }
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
      ? { sessionId: parsed.sessionId, cwd }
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
