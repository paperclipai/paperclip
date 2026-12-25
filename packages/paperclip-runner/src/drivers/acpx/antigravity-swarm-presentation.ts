import { realpathSync } from "node:fs";
import type { AcpRuntimeEvent } from "acpx/runtime";
import { acpRuntimeEventFromValidatedSessionUpdate } from "./acp-session-update-event.js";
import type { AntigravitySwarmDelegationMember, AntigravitySwarmDelegationMeta } from "./antigravity-subagent-lineage.js";
import {
  ANTIGRAVITY_SWARM_UPDATE_TOOL,
  antigravityPlanEventFromUpdateSteps,
  antigravityToolDetail,
  isAntigravityInternalToolCall,
  isAntigravityUpdateStepsCall,
} from "./antigravity-tool-identity.js";

/**
 * The Antigravity CLI coordinator reports its swarm through its own tools
 * (`swarm`, `read_board`, `post_message`, `swarm_wait`). Helper conversations
 * never reach the client. Turn those calls into short readable steps, and keep
 * provider ids, tool names and terminal hints out of what users see.
 */
type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

const SWARM_TOOLS = new Set(["swarm", "read_board", "post_message", "swarm_wait"]);
const TERMINAL_HINT = /\n?Run \/swarm board \(default shortcut [^)]*\) to open the live board\.?/g;

export function stripAntigravityTerminalHints(text: string): string {
  return text.replace(TERMINAL_HINT, "");
}

const HINT_PREFIX = "Run /swarm board (default shortcut ";
const HINT_SUFFIX = ") to open the live board.";
const HINT_SHORTCUT_MAX = 40;
const HINT_MAX = 1 + HINT_PREFIX.length + HINT_SHORTCUT_MAX + HINT_SUFFIX.length;

/** Whether `tail` (after one optional line break) is the start of a terminal hint that more text could complete. */
function unfinishedHint(tail: string): boolean {
  const body = tail.startsWith("\n") ? tail.slice(1) : tail;
  if (body.length <= HINT_PREFIX.length) return HINT_PREFIX.startsWith(body);
  if (!body.startsWith(HINT_PREFIX)) return false;
  const rest = body.slice(HINT_PREFIX.length);
  const close = rest.indexOf(")");
  if (close < 0) return rest.length <= HINT_SHORTCUT_MAX && !rest.includes("\n");
  // A complete hint is held too, until the next text shows whether its closing period follows.
  return close <= HINT_SHORTCUT_MAX && HINT_SUFFIX.startsWith(rest.slice(close));
}

/**
 * The CLI streams its terminal hint in pieces (live: `Run /swarm board (`, then
 * `default shortcut alt+s) to open the live board`, then `.`), so stripping each
 * chunk alone misses it and leaves a stray period. Text that could still become
 * a hint is held back until the hint completes or is ruled out.
 */
export function createAntigravityTerminalHintFilter(): { push(text: string): string; flush(): string } {
  let held = "";
  return {
    push(text) {
      const value = held + text;
      let start = -1;
      for (let index = Math.max(0, value.length - HINT_MAX); index < value.length; index++) {
        if ((value[index] === "\n" || value[index] === "R") && unfinishedHint(value.slice(index))) { start = index; break; }
      }
      held = start < 0 ? "" : value.slice(start);
      return stripAntigravityTerminalHints(start < 0 ? value : value.slice(0, start));
    },
    flush() {
      const value = stripAntigravityTerminalHints(held);
      held = "";
      return value;
    },
  };
}

const MAX_SWARM_ADD_EXPANSION = 64;

/**
 * Resolve the workspace path and its realpath once (longest-first) so callers
 * can reuse them across every update in a turn without repeating `realpathSync`
 * inside notification handlers.
 */
export function resolveWorkspaceVariants(workspace: string): readonly string[] {
  const normalized = workspace.replace(/\/+$/, "");
  if (!normalized) return [];
  const variants: string[] = [];
  try {
    const resolved = realpathSync(normalized).replace(/\/+$/, "");
    if (resolved && resolved !== normalized) variants.push(resolved);
  } catch {
    // Workspace may not exist on disk in tests or after cleanup.
  }
  variants.push(normalized);
  // Longer path first so macOS `/private/tmp/...` is replaced before `/tmp/...`.
  return variants.sort((a, b) => b.length - a.length);
}

function replaceWorkspace(text: string, variants: readonly string[], replacement: string): string {
  let value = text;
  for (const variant of variants) {
    value = value.split(variant).join(replacement);
  }
  return value;
}

function plain(text: string, variants: readonly string[], limit = 120): string {
  let value = replaceWorkspace(text, variants, "the task folder")
    .replace(/@[a-z0-9_-]+\s*/gi, "").replace(/\[(?:done|blocked|update)\]\s*/gi, "").replace(/\s+/g, " ").trim();
  // First sentence only: briefs carry board protocol after it.
  const sentence = /^(.+?[.!?])(\s|$)/.exec(value)?.[1];
  if (sentence) value = sentence.replace(/[.!?]$/, "");
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function swarmAddTasks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_SWARM_ADD_EXPANSION)
    .map(item => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

function swarmAddCount(args: Json): { count: number; tasks: string[] } {
  const tasks = swarmAddTasks(args.tasks);
  if (tasks.length > 0) return { count: tasks.length, tasks };
  const rawN = args.n;
  if (typeof rawN === "number" && Number.isInteger(rawN) && rawN > 1) {
    return { count: Math.min(rawN, MAX_SWARM_ADD_EXPANSION), tasks: [] };
  }
  return { count: 1, tasks: [] };
}

function swarmTitle(name: string, args: Json, variants: readonly string[]): string | null {
  if (name === "read_board") return "Checked on the helpers";
  if (name === "swarm_wait") return "Waiting for the helpers";
  if (name === "post_message") return typeof args.text === "string" && args.text.trim() ? `Coordinator: ${plain(args.text, variants)}` : "Coordinator posted an update";
  if (name !== "swarm") return null;
  const helper = typeof args.name === "string" ? args.name.replace(/[^a-zA-Z0-9 _.-]/g, "").slice(0, 40) : "";
  switch (args.action) {
    case "add": {
      const { count, tasks } = swarmAddCount(args);
      if (count > 1 || tasks.length > 0) {
        const label = helper ? `${count} helpers (${helper}-1..${helper}-${count})` : `${count} helpers`;
        return typeof args.brief === "string" && args.brief.trim()
          ? `Started ${label}: ${plain(args.brief, variants)}`
          : `Started ${label}`;
      }
      if (/^monitor$/i.test(helper)) return "Started a helper that watches for stalls";
      return typeof args.brief === "string" && args.brief.trim()
        ? `Started helper ${helper || "(unnamed)"}: ${plain(args.brief, variants)}`
        : `Started helper ${helper || "(unnamed)"}`;
    }
    case "title": return typeof args.title === "string" ? `Goal: ${plain(args.title, variants)}` : "Named the swarm";
    case "remove": case "kill": case "stop": return helper ? `Stopped helper ${helper}` : "Stopped a helper";
    case "status": return "Checked on the helpers";
    default: return "Coordinated the helpers";
  }
}

function swarmDelegationMeta(args: Json, variants: readonly string[]): AntigravitySwarmDelegationMeta | null {
  const helper = typeof args.name === "string" ? args.name.replace(/[^a-zA-Z0-9 _.-]/g, "").trim().slice(0, 160) : "";
  if (args.action === "add") {
    const baseName = helper || "helper";
    const brief = typeof args.brief === "string" ? args.brief.trim() : "";
    const summary = /^monitor$/i.test(baseName)
      ? "Watches for stalls"
      : brief
        ? plain(brief, variants, 240)
        : helper ? `Helper ${helper}` : "Swarm helper";
    const prompt = brief ? replaceWorkspace(brief, variants, "the task folder").slice(0, 4_000) : null;
    const model = typeof args.model === "string" && args.model.trim() ? args.model.trim().slice(0, 240) : null;
    const { count, tasks } = swarmAddCount(args);
    let members: AntigravitySwarmDelegationMember[] | undefined;
    if (tasks.length > 0 || count > 1) {
      members = Array.from({ length: count }, (_, index) => {
        const memberName = `${baseName}-${index + 1}`.slice(0, 160);
        const taskSlice = tasks[index];
        const memberSummary = taskSlice
          ? plain(brief ? `${taskSlice}: ${brief}` : taskSlice, variants, 240)
          : summary;
        const memberPrompt = taskSlice
          ? replaceWorkspace(brief ? `${taskSlice}\n\n${brief}` : taskSlice, variants, "the task folder").slice(0, 4_000)
          : prompt;
        return { name: memberName, summary: memberSummary, prompt: memberPrompt };
      });
    }
    return { action: "add", name: baseName, summary, prompt, model, ...(members ? { members } : {}) };
  }
  if (args.action === "kill" || args.action === "remove" || args.action === "stop") {
    return helper ? { action: "stop", name: helper } : null;
  }
  return null;
}

/** A location inside the task folder as a task-relative path, the way the run record names files. */
function taskRelative(location: unknown, variants: readonly string[]): unknown {
  const value = record(location);
  if (typeof value.path !== "string") return location;
  for (const variant of variants) {
    const prefix = `${variant}/`;
    if (value.path.startsWith(prefix)) return { ...value, path: value.path.slice(prefix.length) };
  }
  return location;
}

/** One ACP `session/update` as a runtime event, or null when it carries nothing to show. */
export function antigravitySwarmEvent(update: unknown, workspace: string | readonly string[]): AcpRuntimeEvent | null {
  const value = record(update);
  const kind = value.sessionUpdate;
  if (kind === "usage_update") {
    return acpRuntimeEventFromValidatedSessionUpdate({ method: "session/update", params: { update: value } });
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const content = record(value.content);
    if (content.type !== "text" || typeof content.text !== "string") return null;
    // Raw: the hint can span chunks, so the runtime's streaming filter strips it (createAntigravityTerminalHintFilter).
    const text = content.text;
    if (!text) return null;
    return { type: "text_delta", text, stream: kind === "agent_thought_chunk" ? "thought" : "output", tag: kind };
  }
  if (kind !== "tool_call" && kind !== "tool_call_update") return null;
  if (typeof value.toolCallId !== "string" || !value.toolCallId) return null;
  const variants = typeof workspace === "string" ? resolveWorkspaceVariants(workspace) : workspace;
  const name = typeof value.name === "string" ? value.name : "";
  const args = { ...record(value.rawInput), ...record(value.args) };
  const status = typeof value.status === "string" ? value.status : undefined;
  if (SWARM_TOOLS.has(name)) {
    const title = swarmTitle(name, args, variants) ?? "Coordinated the helpers";
    const line = antigravitySwarmLine(value.toolCallId, title, kind, status);
    const swarmDelegation = name === "swarm" ? swarmDelegationMeta(args, variants) : null;
    return swarmDelegation ? ({ ...line, paperclipAntigravitySwarm: swarmDelegation } as unknown as AcpRuntimeEvent) : line;
  }
  if (isAntigravityInternalToolCall(value)) return null;
  if (isAntigravityUpdateStepsCall(value)) {
    return antigravityPlanEventFromUpdateSteps(value) as AcpRuntimeEvent | null;
  }
  const title = typeof value.title === "string" ? replaceWorkspace(value.title, variants, ".") : name || "Tool call";
  const detail = antigravityToolDetail({ ...value, title });
  return {
    // A named call's title is display text (`Run mcp_paperclip_…`); its progress is its subject.
    type: "tool_call", tag: kind, toolCallId: value.toolCallId, text: detail ? detail.subject ?? "" : title, title,
    ...(detail ? { paperclipToolDetail: detail } : {}),
    ...(typeof value.kind === "string" ? { kind: value.kind as never } : {}),
    ...(status ? { status } : {}),
    ...(value.rawInput !== undefined ? { rawInput: value.rawInput } : {}),
    ...(value.rawOutput !== undefined ? { rawOutput: value.rawOutput } : {}),
    ...(Array.isArray(value.content) ? { content: value.content as never } : {}),
    ...(Array.isArray(value.locations) ? { locations: value.locations.map(location => taskRelative(location, variants)) as never } : {}),
  };
}

/**
 * One swarm progress line as a tool call with a neutral identity: the sentence
 * is its subject, so it reads the same while the run is live and afterwards.
 */
export function antigravitySwarmLine(toolCallId: string, sentence: string, tag: "tool_call" | "tool_call_update" = "tool_call", status?: string): AcpRuntimeEvent {
  return {
    type: "tool_call", tag, toolCallId, text: sentence, title: sentence, kind: "other", ...(status ? { status } : {}),
    paperclipToolDetail: { toolName: ANTIGRAVITY_SWARM_UPDATE_TOOL, subject: sentence },
  } as AcpRuntimeEvent;
}
