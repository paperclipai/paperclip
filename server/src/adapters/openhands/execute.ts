import fs from "node:fs/promises";
import path from "node:path";
import {
  createOpenHandsApi,
  isOpenHandsHttpError,
  type ConversationInfoLike,
  type FetchLike,
  type OpenHandsConversationApi,
  type RequestOptions,
  type StaticSecret,
} from "./api.js";
import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  AdapterInvocationMeta,
} from "@paperclipai/adapter-utils";
import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  asNumber,
  asString,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  hydrateFreshSessionHandoff,
  isForbiddenConfigEnvKey,
  isPaperclipRecoveryWakePayload,
  joinPromptSections,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  renderTemplate,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "@paperclipai/adapter-utils/server-utils";
import {
  ADAPTER_TYPE,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_SEC,
  EVENT_LOG_PREFIX,
  EVENT_PAGE_LIMIT,
  LLM_API_KEY_ENV,
  LLM_BASE_URL_ENV,
  LOG_PREFIX,
  MAX_EVENT_PAGES_PER_POLL,
  PROVIDER,
  SESSION_KEY_ENV,
  BUSY_RETRY_MS,
  IDLE_SETTLE_MS,
  MAX_BUSY_RETRY_MS,
  SKILLS_REMOTE_ROOT,
  START_GRACE_MS,
  STOP_GRACE_MS,
} from "./constants.js";
import {
  agentFinishMessage,
  agentMessageText,
  isHiddenEvent,
  projectEvent,
  type OpenHandsEvent,
} from "./events.js";
import { readSession, type OpenHandsSession } from "./session.js";
import { readRuntimeSkills } from "./skills.js";
import { diffUsage, readUsageSnapshot, type RunUsage, type UsageSnapshot } from "./usage.js";

export type { OpenHandsConversationApi } from "./api.js";

export type OpenHandsClientFactory = (options: { host: string; apiKey?: string; fetch?: FetchLike }) => OpenHandsConversationApi;

export type ExecuteDeps = {
  createClient?: OpenHandsClientFactory;
  fetch?: FetchLike;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
};

type RunOutcome =
  | { kind: "terminal"; status: string; conversation: ConversationInfoLike }
  | { kind: "cancelled" }
  | { kind: "timeout" }
  | { kind: "not_started" };

const ACTIVE_STATUSES = new Set(["running", "waiting_for_confirmation"]);
const TERMINAL_STATUSES = new Set(["finished", "error", "stuck", "paused"]);

function defaultClientFactory(options: { host: string; apiKey?: string; fetch?: FetchLike }): OpenHandsConversationApi {
  return createOpenHandsApi(options);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function trimNullable(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asStringEnvMap(value: unknown): Record<string, string> {
  const parsed = parseObject(value);
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (typeof entry === "string") {
      env[key] = entry;
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      if (record.type === "plain" && typeof record.value === "string") env[key] = record.value;
    }
  }
  return env;
}

export function normalizeServerUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function providerFromModel(model: string | null): string {
  if (!model) return PROVIDER;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : PROVIDER;
}

function formatError(err: unknown): string {
  if (isOpenHandsHttpError(err)) {
    return err.detail ? `HTTP ${err.status}: ${err.detail}` : err.message;
  }
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  return String(err);
}

function isNotFound(err: unknown): boolean {
  return isOpenHandsHttpError(err) && err.status === 404;
}

function isStatus(err: unknown, status: number): boolean {
  return isOpenHandsHttpError(err) && err.status === status;
}

function createRedactor(secrets: string[]): (text: string) => string {
  const values = [...new Set(secrets.filter((value) => value.length >= 8))].sort((a, b) => b.length - a.length);
  return (text: string) => values.reduce((result, value) => result.split(value).join("[redacted]"), text);
}

export function buildPaperclipRuntimeEnv(
  ctx: AdapterExecutionContext,
  paperclipApiUrl: string | null,
): Record<string, string> {
  const { runId, agent, context, authToken } = ctx;
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
    PAPERCLIP_RUN_ID: runId,
  };
  delete env.PAPERCLIP_API_KEY;
  if (paperclipApiUrl) env.PAPERCLIP_API_URL = paperclipApiUrl;
  const mappings: Array<[string, unknown]> = [
    ["PAPERCLIP_TASK_ID", trimNullable(context.taskId) ?? trimNullable(context.issueId)],
    ["PAPERCLIP_WAKE_REASON", context.wakeReason],
    ["PAPERCLIP_WAKE_COMMENT_ID", trimNullable(context.wakeCommentId) ?? trimNullable(context.commentId)],
    ["PAPERCLIP_APPROVAL_ID", context.approvalId],
    ["PAPERCLIP_APPROVAL_STATUS", context.approvalStatus],
    ["PAPERCLIP_ISSUE_WORK_MODE", readPaperclipIssueWorkModeFromContext(context)],
  ];
  const workspace = parseObject(context.paperclipWorkspace);
  mappings.push(
    ["PAPERCLIP_WORKSPACE_CWD", workspace.cwd],
    ["PAPERCLIP_WORKSPACE_SOURCE", workspace.source],
    ["PAPERCLIP_WORKSPACE_ID", workspace.workspaceId],
    ["PAPERCLIP_WORKSPACE_REPO_URL", workspace.repoUrl],
    ["PAPERCLIP_WORKSPACE_REPO_REF", workspace.repoRef],
    ["PAPERCLIP_WORKSPACE_BRANCH", workspace.branch],
    ["AGENT_HOME", workspace.agentHome],
  );
  for (const [key, value] of mappings) {
    const normalized = trimNullable(value);
    if (normalized) env[key] = normalized;
  }
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value.length > 0));
}

const SENSITIVE_ENV_KEY =
  /(^|_)(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PASS|PAT|AUTH|CREDENTIALS?|PRIVATE|COOKIE|DSN)(_|$)/i;
const SENSITIVE_ENV_VALUE = new RegExp(
  [
    "authorization:",
    "bearer\\s",
    "basic\\s",
    ":\\/\\/[^/\\s:@]+:[^/\\s@]+@",
    "-----BEGIN [A-Z ]*PRIVATE KEY-----",
    "\\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}",
    "\\bgithub_pat_[A-Za-z0-9_]{20,}",
    "\\bglpat-[A-Za-z0-9_-]{20,}",
    "\\bxox[abpors]-[A-Za-z0-9-]{10,}",
    "\\bsk-[A-Za-z0-9_-]{20,}",
    "\\bAKIA[0-9A-Z]{16}\\b",
    "\\bAIza[0-9A-Za-z_-]{30,}",
    "\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.",
  ].join("|"),
  "i",
);
const NON_SECRET_ENV_KEYS = new Set(["GIT_CONFIG_COUNT", "HOME", "LANG", "LC_ALL", "NODE_ENV", "PATH", "SHELL", "TERM", "TMPDIR", "TZ"]);
const NON_SECRET_ENV_KEY = /^GIT_CONFIG_KEY_\d+$/;
const TRIVIAL_ENV_VALUE = /^(true|false|yes|no|on|off|-?\d{1,9}(\.\d+)?)$/i;

export function isSensitiveEnv(key: string, value: string): boolean {
  if (SENSITIVE_ENV_VALUE.test(value)) return true;
  if (NON_SECRET_ENV_KEYS.has(key) || NON_SECRET_ENV_KEY.test(key)) return false;
  return SENSITIVE_ENV_KEY.test(key);
}

export function isOperatorEnvSecret(key: string, value: string): boolean {
  if (SENSITIVE_ENV_VALUE.test(value)) return true;
  if (NON_SECRET_ENV_KEYS.has(key) || NON_SECRET_ENV_KEY.test(key)) return false;
  if (SENSITIVE_ENV_KEY.test(key)) return true;
  return !TRIVIAL_ENV_VALUE.test(value.trim());
}

export function renderRuntimeNote(paperclipValues: Record<string, string>, secretNames: string[]): string {
  const values = Object.entries(paperclipValues)
    .sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    "Runtime values for this run:",
    ...values.map(([key, value]) => `- ${key}=${value}`),
  ];
  if (secretNames.length > 0) {
    lines.push(
      "",
      `These secrets are available as environment variables in your terminal: ${[...secretNames].sort().join(", ")}.`,
      "Refer to them by name, for example $PAPERCLIP_API_KEY. Never print their values.",
    );
  }
  lines.push(
    "",
    "The runtime values above are not set in your terminal. Use the values directly, or export them in your terminal before a command that needs them.",
  );
  return lines.join("\n");
}

async function buildInstructionsPrefix(
  ctx: AdapterExecutionContext,
): Promise<{ prefix: string; notes: string[] }> {
  const instructionsFilePath = asString(ctx.config.instructionsFilePath, "").trim();
  if (!instructionsFilePath) return { prefix: "", notes: [] };
  try {
    const contents = await readInstructionsFile(ctx, instructionsFilePath);
    const instructionsDir = `${path.dirname(instructionsFilePath)}/`;
    return {
      prefix: `${contents.trim()}\n\nThe above agent instructions were loaded from ${instructionsFilePath}. Resolve any relative file references from ${instructionsDir}.\n`,
      notes: [`Loaded agent instructions from ${instructionsFilePath}`],
    };
  } catch (err) {
    await ctx.onLog(
      "stderr",
      `${LOG_PREFIX} Warning: could not read agent instructions file "${instructionsFilePath}": ${formatError(err)}\n`,
    );
    return {
      prefix: "",
      notes: [`Configured instructionsFilePath ${instructionsFilePath}, but the file could not be read.`],
    };
  }
}

export function toStaticSecrets(secrets: Record<string, string>): Record<string, StaticSecret> {
  return Object.fromEntries(
    Object.entries(secrets).map(([name, value]) => [
      name,
      {
        kind: "StaticSecret" as const,
        value,
        ...(name === "PAPERCLIP_API_KEY"
          ? { description: "Paperclip API token for this run. Send it as a Bearer token to PAPERCLIP_API_URL." }
          : {}),
      },
    ]),
  );
}

function buildAgentSource(input: {
  agentProfileId: string | null;
  model: string | null;
  llmApiKey: string | null;
  llmBaseUrl: string | null;
}): Record<string, unknown> | null {
  if (input.agentProfileId) return { agent_profile_id: input.agentProfileId };
  if (!input.model) return null;
  return {
    agent_settings: {
      llm: {
        model: input.model,
        usage_id: "agent",
        ...(input.llmApiKey ? { api_key: input.llmApiKey } : {}),
        ...(input.llmBaseUrl ? { base_url: input.llmBaseUrl } : {}),
      },
    },
  };
}

function accountingFor(runUsage: RunUsage, configuredModel: string | null) {
  const reportedModel = runUsage.model ?? configuredModel;
  const provider = providerFromModel(reportedModel);
  return {
    provider,
    biller: provider,
    billingType: "api" as const,
    model: reportedModel,
    usage: runUsage.usage,
    usageBasis: "per_run" as const,
    ...(runUsage.usageByModel.length > 0 ? { usageByModel: runUsage.usageByModel } : {}),
    costUsd: runUsage.costUsd,
    costStatus: runUsage.costUsd > 0 ? ("estimated" as const) : ("unpriced" as const),
  };
}

function failure(
  errorCode: string,
  errorMessage: string,
  extra: Partial<AdapterExecutionResult> = {},
): AdapterExecutionResult {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorCode,
    errorMessage,
    provider: PROVIDER,
    clearSession: false,
    ...extra,
  };
}

class EventTail {
  private cursor: string | null = null;
  private seenAtCursor = new Set<string>();

  constructor(
    private readonly api: OpenHandsConversationApi,
    private readonly conversationId: string,
  ) {}

  async seedFromTail(options: RequestOptions = {}): Promise<void> {
    const page = await this.api.searchEvents(this.conversationId, { limit: 1, sort_order: "TIMESTAMP_DESC" }, options);
    const last = page.items[0];
    if (last && typeof last.timestamp === "string") {
      this.cursor = last.timestamp;
      if (typeof last.id === "string") this.seenAtCursor.add(last.id);
    }
  }

  async drain(options: RequestOptions = {}): Promise<OpenHandsEvent[]> {
    const fresh: OpenHandsEvent[] = [];
    let pageId: string | undefined;
    for (let pageCount = 0; pageCount < MAX_EVENT_PAGES_PER_POLL; pageCount += 1) {
      const page = await this.api.searchEvents(this.conversationId, {
        limit: EVENT_PAGE_LIMIT,
        sort_order: "TIMESTAMP",
        ...(this.cursor ? { timestamp__gte: this.cursor } : {}),
        ...(pageId ? { page_id: pageId } : {}),
      }, options);
      for (const event of page.items) {
        const id = typeof event.id === "string" ? event.id : null;
        const timestamp = typeof event.timestamp === "string" ? event.timestamp : null;
        if (id && timestamp === this.cursor && this.seenAtCursor.has(id)) continue;
        fresh.push(event);
        if (timestamp && timestamp !== this.cursor) {
          this.cursor = timestamp;
          this.seenAtCursor = new Set();
        }
        if (id) this.seenAtCursor.add(id);
      }
      if (!page.next_page_id) break;
      pageId = page.next_page_id;
    }
    return fresh;
  }
}

export async function execute(
  ctx: AdapterExecutionContext,
  deps: ExecuteDeps = {},
): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onDispatch } = ctx;
  const createClient = deps.createClient ?? defaultClientFactory;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const executeStartedAt = now();

  const serverUrlValue = asString(config.serverUrl ?? config.url, "").trim();
  if (!serverUrlValue) {
    return failure("openhands_server_url_missing", "The OpenHands adapter requires serverUrl.");
  }
  const serverUrl = normalizeServerUrl(serverUrlValue);
  if (!serverUrl) {
    return failure(
      "openhands_server_url_invalid",
      "serverUrl must be an http(s) URL without credentials, for example http://127.0.0.1:8000.",
    );
  }

  const configEnv = asStringEnvMap(config.env);
  const sessionApiKey = trimNullable(configEnv[SESSION_KEY_ENV]);
  const llmApiKey = trimNullable(configEnv[LLM_API_KEY_ENV]);
  const llmBaseUrl = trimNullable(configEnv[LLM_BASE_URL_ENV]);
  const model = trimNullable(config.model);
  const agentProfileId = trimNullable(config.agentProfileId);
  const agentSource = buildAgentSource({ agentProfileId, model, llmApiKey, llmBaseUrl });

  const workspace = parseObject(context.paperclipWorkspace);
  const workingDir =
    trimNullable(config.workingDir) ??
    trimNullable(workspace.cwd) ??
    trimNullable(config.cwd) ??
    process.cwd();
  const timeoutSec = Math.max(0, asNumber(config.timeoutSec, DEFAULT_TIMEOUT_SEC));
  const maxIterations = Math.max(1, Math.floor(asNumber(config.maxIterations, DEFAULT_MAX_ITERATIONS)));
  const maxBudgetUsd = asNumber(config.maxBudgetUsd, 0);
  const pollIntervalMs = Math.max(100, asNumber(config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS));

  const paperclipEnv = buildPaperclipRuntimeEnv(ctx, trimNullable(config.paperclipApiUrl));
  const passthroughEnv = Object.entries(configEnv).filter(
    ([key, value]) =>
      value.length > 0 &&
      key !== SESSION_KEY_ENV &&
      key !== LLM_API_KEY_ENV &&
      key !== LLM_BASE_URL_ENV &&
      !key.startsWith("PAPERCLIP_") &&
      !isForbiddenConfigEnvKey(key),
  );
  const passthroughSecrets = Object.fromEntries(passthroughEnv.filter(([key, value]) => isOperatorEnvSecret(key, value)));
  const passthroughValues = Object.fromEntries(passthroughEnv.filter(([key, value]) => !isOperatorEnvSecret(key, value)));
  const paperclipSecrets = Object.fromEntries(
    Object.entries(paperclipEnv).filter(([key, value]) => isSensitiveEnv(key, value)),
  );
  const paperclipValues = {
    ...passthroughValues,
    ...Object.fromEntries(Object.entries(paperclipEnv).filter(([key, value]) => !isSensitiveEnv(key, value))),
  };
  const secrets: Record<string, string> = { ...passthroughSecrets, ...paperclipSecrets };
  const redact = createRedactor([
    ...Object.values(secrets),
    ...(sessionApiKey ? [sessionApiKey] : []),
    ...(llmApiKey ? [llmApiKey] : []),
  ]);

  const storedSession = readSession(runtime.sessionParams) ??
    (runtime.sessionId ? { conversationId: runtime.sessionId, serverUrl: null, workingDir: null } : null);
  const canResume = Boolean(
    storedSession &&
    (!storedSession.serverUrl || storedSession.serverUrl === serverUrl) &&
    (!storedSession.workingDir || path.resolve(storedSession.workingDir) === path.resolve(workingDir)),
  );
  if (storedSession && !canResume) {
    await onLog(
      "stdout",
      `${LOG_PREFIX} Stored conversation ${storedSession.conversationId} belongs to another server or working directory; starting a new conversation.\n`,
    );
  }

  const runtimeSkills = await readRuntimeSkills(config, {
    remoteRoot: path.posix.join(SKILLS_REMOTE_ROOT, agent.id.toLowerCase().replace(/[^a-z0-9-]/g, "") || "agent"),
  });
  if (!runtimeSkills.ok) {
    await onLog("stderr", `${LOG_PREFIX} Cannot start without the selected Paperclip skills: ${runtimeSkills.reason}\n`);
    return failure("openhands_skills_unavailable", `OpenHands cannot start: ${runtimeSkills.reason}`, {
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
  }

  await ctx.onCancellationReady?.();
  if (ctx.signal?.aborted) {
    return failure("openhands_cancelled", "The run was cancelled before OpenHands started.", {
      signal: "SIGTERM",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
  }

  const api = createClient({
    host: serverUrl,
    ...(sessionApiKey ? { apiKey: sessionApiKey } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const deadline = timeoutSec > 0 ? executeStartedAt + timeoutSec * 1000 : null;
  const runRequest = (): RequestOptions => {
    const signals: AbortSignal[] = [];
    if (ctx.signal) signals.push(ctx.signal);
    if (deadline !== null) signals.push(AbortSignal.timeout(Math.max(1, deadline - now())));
    return signals.length > 0 ? { signal: AbortSignal.any(signals) } : {};
  };
  const stopRequest = (until: number): RequestOptions => ({
    signal: AbortSignal.timeout(Math.max(1000, until - now())),
  });
  let promptSent = false;
  let usageBefore: UsageSnapshot | null = null;

  const stopConversation = async (id: string): Promise<boolean> => {
    const stopDeadline = now() + STOP_GRACE_MS;
    try {
      await api.interruptConversation(id, stopRequest(stopDeadline));
    } catch (err) {
      if (!isNotFound(err)) {
        await onLog("stderr", `${LOG_PREFIX} Failed to interrupt conversation: ${redact(formatError(err))}\n`);
      }
      try {
        await api.pauseConversation(id, stopRequest(stopDeadline));
      } catch (pauseErr) {
        await onLog("stderr", `${LOG_PREFIX} Failed to pause conversation: ${redact(formatError(pauseErr))}\n`);
      }
    }
    while (now() < stopDeadline) {
      try {
        const conversation = await api.getConversation(id, stopRequest(stopDeadline));
        if (!ACTIVE_STATUSES.has(asString(conversation.execution_status, ""))) return true;
      } catch (err) {
        await onLog("stderr", `${LOG_PREFIX} Failed to confirm the stop: ${redact(formatError(err))}\n`);
      }
      await sleep(pollIntervalMs);
    }
    await onLog("stderr", `${LOG_PREFIX} OpenHands did not confirm the stop within ${STOP_GRACE_MS / 1000}s.\n`);
    return false;
  };

  const startRunWhenCapacityFrees = async (id: string): Promise<void> => {
    for (;;) {
      try {
        await api.runConversation(id, runRequest());
        return;
      } catch (err) {
        if (isStatus(err, 409)) return;
        if (!isStatus(err, 429)) throw err;
        const preferredWaitMs = Math.min(
          MAX_BUSY_RETRY_MS,
          Math.max(BUSY_RETRY_MS, isOpenHandsHttpError(err) ? err.retryAfterMs ?? 0 : 0),
        );
        const waitMs = deadline === null ? preferredWaitMs : Math.min(preferredWaitMs, Math.max(0, deadline - now()));
        await onLog("stdout", `${LOG_PREFIX} The Agent Server is at run capacity; the message is saved. Retrying the run in ${Math.round(waitMs / 1000)}s.\n`);
        await sleep(waitMs, ctx.signal);
        if (ctx.signal?.aborted) throw new Error("The run was cancelled.");
        if (deadline !== null && now() >= deadline) throw new Error(`OpenHands run timed out after ${timeoutSec}s.`);
      }
    }
  };

  let conversationId: string | null = null;
  let resumed = false;
  let clearedStaleSession = false;
  try {
    onDispatch?.();
    if (canResume && storedSession) {
      try {
        await api.getConversation(storedSession.conversationId, runRequest());
        conversationId = storedSession.conversationId;
        resumed = true;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        clearedStaleSession = true;
        await onLog(
          "stdout",
          `${LOG_PREFIX} Conversation ${storedSession.conversationId} no longer exists on the server; starting a new conversation.\n`,
        );
      }
    }

    if (!resumed && !agentSource) {
      return failure(
        "openhands_agent_config_missing",
        "Set model (with env.LLM_API_KEY) or agentProfileId so the Agent Server can start the OpenHands agent.",
        { clearSession: clearedStaleSession },
      );
    }

    const promptTemplate = asString(
      config.promptTemplate,
      context.conversationMode === true
        ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
        : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
    );
    const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const instructions = await buildInstructionsPrefix(ctx);
    await hydrateFreshSessionHandoff(ctx, { resumedSession: resumed });
    const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
      resumedSession: resumed,
      includeCommunicationGuidance: false,
    });
    const renderedBootstrapPrompt =
      !resumed && bootstrapPromptTemplate.trim().length > 0
        ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
        : "";
    const renderedPrompt =
      (resumed && wakePrompt.length > 0) || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData).trim();
    const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
    const prompt = joinPromptSections([
      selectInitialCommunicationGuidance(context, { resumedSession: resumed }),
      instructions.prefix,
      renderedBootstrapPrompt,
      wakePrompt,
      taskContextNote,
      renderRuntimeNote(paperclipValues, Object.keys(secrets)),
      renderedPrompt,
      sessionHandoffNote,
    ]);

    if (onMeta) {
      const meta: AdapterInvocationMeta = {
        adapterType: ADAPTER_TYPE,
        command: resumed ? "POST /api/conversations/{id}/events" : "POST /api/conversations",
        commandArgs: [serverUrl],
        commandNotes: [
          ...instructions.notes,
          resumed
            ? `Resuming OpenHands conversation ${conversationId}`
            : "Creating a new OpenHands conversation",
          `Working directory: ${workingDir}`,
        ],
        prompt,
        promptMetrics: {
          promptChars: prompt.length,
          instructionsChars: instructions.prefix.length,
          bootstrapPromptChars: renderedBootstrapPrompt.length,
          wakePromptChars: wakePrompt.length,
          taskContextChars: taskContextNote.length,
          heartbeatPromptChars: renderedPrompt.length,
          sessionHandoffChars: sessionHandoffNote.length,
        },
        context: {
          openhands: {
            serverUrl,
            workingDir,
            resumed,
            model,
            agentProfileId,
            secretNames: Object.keys(secrets).sort(),
          },
        },
      };
      await onMeta(meta);
    }

    for (const upload of runtimeSkills.uploads) {
      await api.uploadFile(upload.remotePath, await fs.readFile(upload.localPath), runRequest());
    }
    if (runtimeSkills.uploads.length > 0) {
      await onLog("stdout", `${LOG_PREFIX} Copied ${runtimeSkills.uploads.length} skill files to the Agent Server.\n`);
    }

    if (!resumed) {
      const created = await api.createConversation({
        ...agentSource,
        workspace: { working_dir: workingDir },
        max_iterations: maxIterations,
        ...(maxBudgetUsd > 0 ? { max_budget_per_run: maxBudgetUsd } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets: toStaticSecrets(secrets) } : {}),
        ...(runtimeSkills.skills.length > 0 ? { agent_launch_additions: { skills: runtimeSkills.skills } } : {}),
        tags: { paperclipagent: agent.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 64) || "agent" },
      }, runRequest());
      conversationId = trimNullable(created.id);
      if (!conversationId) {
        return failure("openhands_protocol_error", "The Agent Server did not return a conversation id.");
      }
    } else if (conversationId && Object.keys(secrets).length > 0) {
      await api.updateSecrets(conversationId, { secrets: toStaticSecrets(secrets) }, runRequest());
    }

    const activeConversationId = conversationId as string;
    const session: OpenHandsSession = { conversationId: activeConversationId, serverUrl, workingDir };
    const sessionResult = {
      sessionId: activeConversationId,
      sessionDisplayId: activeConversationId,
      sessionParams: { ...session },
    };
    await onLog(
      "stdout",
      `${EVENT_LOG_PREFIX} ${JSON.stringify({ kind: "PaperclipInit", conversationId: activeConversationId, model: model ?? agentProfileId ?? "", resumed })}\n`,
    );

    if (resumed && runtimeSkills.skills.length > 0) {
      await onLog(
        "stdout",
        `${LOG_PREFIX} Resumed conversations keep the skills they started with. Reset the session to load changed skills.\n`,
      );
    }

    const tail = new EventTail(api, activeConversationId);
    if (resumed) await tail.seedFromTail(runRequest());
    const before = readUsageSnapshot(await api.getConversation(activeConversationId, runRequest()));
    usageBefore = before;

    promptSent = true;
    try {
      await api.sendEvent(
        activeConversationId,
        { role: "user", content: [{ type: "text", text: prompt }] },
        { run: true },
        runRequest(),
      );
    } catch (err) {
      if (!isStatus(err, 429)) throw err;
      await startRunWhenCapacityFrees(activeConversationId);
    }

    let finalAnswer: string | null = null;
    let errorDetail: string | null = null;
    const emitEvents = async (events: OpenHandsEvent[]) => {
      for (const event of events) {
        const message = agentMessageText(event);
        if (message) finalAnswer = message;
        const finish = agentFinishMessage(event);
        if (finish) finalAnswer = finish;
        if (event.kind === "ConversationErrorEvent" && typeof event.detail === "string") {
          errorDetail = event.detail;
        }
        if (isHiddenEvent(event)) continue;
        await onLog("stdout", `${EVENT_LOG_PREFIX} ${redact(JSON.stringify(projectEvent(event)))}\n`);
      }
    };

    const startedAt = now();
    let sawRun = false;
    let runRequestedAt = startedAt;
    let runRetried = false;
    let idleSince: number | null = null;
    let outcome: RunOutcome | null = null;
    while (!outcome) {
      if (ctx.signal?.aborted) {
        outcome = { kind: "cancelled" };
        break;
      }
      if (deadline !== null && now() >= deadline) {
        outcome = { kind: "timeout" };
        break;
      }
      let fresh: OpenHandsEvent[];
      let conversation: ConversationInfoLike;
      try {
        fresh = await tail.drain(runRequest());
        conversation = await api.getConversation(activeConversationId, runRequest());
      } catch (err) {
        if (ctx.signal?.aborted) {
          outcome = { kind: "cancelled" };
          break;
        }
        if (deadline !== null && now() >= deadline) {
          outcome = { kind: "timeout" };
          break;
        }
        throw err;
      }
      if (fresh.some((event) => event.source === "agent")) sawRun = true;
      await emitEvents(fresh);
      const status = asString(conversation.execution_status, "");
      if (ACTIVE_STATUSES.has(status)) sawRun = true;
      const startGraceOver = now() - startedAt >= START_GRACE_MS;
      if (TERMINAL_STATUSES.has(status) && (sawRun || startGraceOver)) {
        outcome = { kind: "terminal", status, conversation };
        break;
      }
      if (status === "idle") {
        if (sawRun) {
          idleSince ??= now();
          if (now() - idleSince >= IDLE_SETTLE_MS) {
            outcome = { kind: "terminal", status, conversation };
            break;
          }
        } else if (now() - runRequestedAt >= START_GRACE_MS) {
          if (runRetried) {
            outcome = { kind: "not_started" };
            break;
          }
          runRetried = true;
          await onLog("stdout", `${LOG_PREFIX} The run did not start; starting it again.\n`);
          await startRunWhenCapacityFrees(activeConversationId);
          runRequestedAt = now();
        }
      } else {
        idleSince = null;
      }
      await sleep(pollIntervalMs, ctx.signal);
    }

    let stopConfirmed = true;
    if (outcome.kind === "cancelled" || outcome.kind === "timeout") {
      stopConfirmed = await stopConversation(activeConversationId);
    }

    const finishBy = now() + STOP_GRACE_MS;
    await emitEvents(await tail.drain(stopRequest(finishBy)));
    const finalConversation = await api.getConversation(activeConversationId, stopRequest(finishBy));
    const finalStatus = asString(finalConversation.execution_status, "unknown");
    const runUsage = diffUsage(before, readUsageSnapshot(finalConversation));
    const summary = finalAnswer;
    const accounting = accountingFor(runUsage, model);
    const resultJson = {
      conversationId: activeConversationId,
      serverUrl,
      status: finalStatus,
      ...(summary ? { output: redact(summary) } : {}),
    };

    await onLog(
      "stdout",
      `${EVENT_LOG_PREFIX} ${JSON.stringify({
        kind: "PaperclipResult",
        status: outcome.kind === "terminal" ? outcome.status : outcome.kind,
        text: redact(summary ?? ""),
        inputTokens: runUsage.usage.inputTokens,
        outputTokens: runUsage.usage.outputTokens,
        cachedTokens: runUsage.usage.cachedInputTokens ?? 0,
        costUsd: runUsage.costUsd,
      })}\n`,
    );

    if (outcome.kind === "timeout") {
      return {
        exitCode: 1,
        signal: null,
        timedOut: true,
        errorCode: "openhands_timeout",
        errorMessage: stopConfirmed
          ? `OpenHands run timed out after ${timeoutSec}s; the conversation was paused.`
          : `OpenHands run timed out after ${timeoutSec}s; the Agent Server did not confirm the stop.`,
        ...accounting,
        ...sessionResult,
        resultJson,
        clearSession: false,
      };
    }
    if (outcome.kind === "cancelled") {
      return {
        exitCode: 1,
        signal: "SIGTERM",
        timedOut: false,
        errorCode: "openhands_cancelled",
        errorMessage: stopConfirmed
          ? "The run was cancelled; the OpenHands conversation was paused."
          : "The run was cancelled; the Agent Server did not confirm the stop.",
        ...accounting,
        ...sessionResult,
        resultJson,
        clearSession: false,
      };
    }
    if (outcome.kind === "not_started") {
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "openhands_run_not_started",
        errorMessage: "The Agent Server saved the message but did not start the run.",
        ...accounting,
        ...sessionResult,
        resultJson,
        clearSession: false,
      };
    }
    if (outcome.status === "finished") {
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        ...accounting,
        ...sessionResult,
        ...(summary ? { summary: redact(summary).slice(0, 2000) } : {}),
        resultJson,
        clearSession: false,
      };
    }
    const message = outcome.status === "stuck"
      ? "OpenHands stopped because the agent was stuck in a loop."
      : outcome.status === "idle"
        ? "OpenHands stopped before the run finished. A newer message is waiting in the conversation."
      : outcome.status === "paused"
        ? "The OpenHands conversation was paused outside Paperclip."
        : `OpenHands run failed${errorDetail ? `: ${redact(errorDetail)}` : "."}`;
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: `openhands_${outcome.status}`,
      errorMessage: message,
      ...accounting,
      ...sessionResult,
      ...(summary ? { summary: redact(summary).slice(0, 2000) } : {}),
      resultJson,
      clearSession: false,
    };
  } catch (err) {
    const cancelled = Boolean(ctx.signal?.aborted);
    const timedOut = !cancelled && deadline !== null && now() >= deadline;
    const message = cancelled
      ? "The run was cancelled."
      : timedOut
        ? `OpenHands run timed out after ${timeoutSec}s.`
        : redact(formatError(err));
    if (!cancelled && !timedOut) await onLog("stderr", `${LOG_PREFIX} ${message}\n`);
    let stopConfirmed = true;
    if (promptSent && conversationId) {
      stopConfirmed = await stopConversation(conversationId);
    }
    let failedRunAccounting: ReturnType<typeof accountingFor> | null = null;
    if (promptSent && conversationId && usageBefore) {
      try {
        const latest = await api.getConversation(conversationId, stopRequest(now() + STOP_GRACE_MS));
        failedRunAccounting = accountingFor(diffUsage(usageBefore, readUsageSnapshot(latest)), model);
      } catch (usageErr) {
        await onLog("stderr", `${LOG_PREFIX} Could not read the run usage: ${redact(formatError(usageErr))}\n`);
      }
    }
    const stopNote = promptSent && conversationId
      ? stopConfirmed
        ? " The OpenHands conversation was stopped."
        : " The Agent Server did not confirm the stop."
      : "";
    return failure(
      cancelled
        ? "openhands_cancelled"
        : timedOut
          ? "openhands_timeout"
          : isOpenHandsHttpError(err) && (err.status === 401 || err.status === 403)
            ? "openhands_auth_failed"
            : isStatus(err, 429)
              ? "openhands_server_busy"
              : "openhands_request_failed",
      `${message}${stopNote}`,
      {
        ...(failedRunAccounting ?? {}),
        ...(cancelled ? { signal: "SIGTERM" } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        ...(promptSent ? {} : { executionRecovery: { kind: "bootstrap" as const, providerWorkStarted: false as const } }),
        ...(conversationId
          ? {
              sessionId: conversationId,
              sessionDisplayId: conversationId,
              sessionParams: { conversationId, serverUrl, workingDir },
            }
          : {}),
        clearSession: clearedStaleSession && !conversationId,
      },
    );
  }
}
