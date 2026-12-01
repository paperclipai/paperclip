/**
 * Reads the shorthand typed into the quick add's task name.
 *
 *   p1..p4 or !!1..!!4  priority (p1 is Critical, p4 is Low)
 *   #name               project
 *   +name               assignee agent
 *   @name               label (repeatable)
 *
 * Tokens are taken out of the title as they are read. Names match against the
 * agents, projects and labels the caller passes in, so nothing here invents an
 * id: a token that names nothing comes back in `unmatched` for the composer to
 * flag, and the text stays out of the title.
 */

export type QuickAddPriority = "critical" | "high" | "medium" | "low";

export interface QuickAddNamed {
  id: string;
  name: string;
}

export interface QuickAddContext {
  agents: QuickAddNamed[];
  projects: QuickAddNamed[];
  labels: QuickAddNamed[];
}

export interface QuickAddParsed {
  title: string;
  priority: QuickAddPriority | null;
  projectId: string | null;
  agentId: string | null;
  labelIds: string[];
  /** Tokens that named nothing, as typed: "#nope", "+nobody", "@missing". */
  unmatched: string[];
}

const PRIORITY_BY_DIGIT: Record<string, QuickAddPriority> = {
  "1": "critical",
  "2": "high",
  "3": "medium",
  "4": "low",
};

const END = "(?=[\\s,;:.!?)]|$)";
const PRIORITY_RE = /(?:^|\s)(?:p|!!)([1-4])(?=\s|$)/i;
const PROJECT_RE = new RegExp(`(?:^|\\s)#([\\p{L}\\p{N}][\\p{L}\\p{N}_.-]*)${END}`, "iu");
const AGENT_RE = new RegExp(`(?:^|\\s)\\+([\\p{L}\\p{N}][\\p{L}\\p{N}_.-]*)${END}`, "iu");
const LABEL_RE = new RegExp(`(?:^|\\s)@([\\p{L}\\p{N}][\\p{L}\\p{N}_.-]*)${END}`, "iu");

/** "Claude Code" and "claude-code" both read as "claudecode". */
export function quickAddSlug(text: string): string {
  return text.toLowerCase().replace(/[\s_.-]+/g, "");
}

/** Exact name first, then the shortest name that starts with the token. */
export function matchNamed<T extends QuickAddNamed>(token: string, items: readonly T[]): T | null {
  const needle = quickAddSlug(token);
  if (!needle) return null;
  let best: T | null = null;
  for (const item of items) {
    const slug = quickAddSlug(item.name);
    if (slug === needle) return item;
    if (slug.startsWith(needle) && (!best || item.name.length < best.name.length)) best = item;
  }
  return best;
}

export function parseQuickAdd(text: string, ctx: QuickAddContext): QuickAddParsed {
  let rest = text;
  const take = (re: RegExp): RegExpMatchArray | null => {
    const match = rest.match(re);
    if (match && match.index !== undefined) {
      rest = `${rest.slice(0, match.index)} ${rest.slice(match.index + match[0].length)}`;
    }
    return match;
  };

  const unmatched: string[] = [];
  const priority = take(PRIORITY_RE);

  let projectId: string | null = null;
  const project = take(PROJECT_RE);
  if (project) {
    const hit = matchNamed(project[1]!, ctx.projects);
    if (hit) projectId = hit.id;
    else unmatched.push(`#${project[1]}`);
  }

  let agentId: string | null = null;
  const agent = take(AGENT_RE);
  if (agent) {
    const hit = matchNamed(agent[1]!, ctx.agents);
    if (hit) agentId = hit.id;
    else unmatched.push(`+${agent[1]}`);
  }

  const labelIds: string[] = [];
  for (let label = take(LABEL_RE), guard = 0; label && guard < 20; label = take(LABEL_RE), guard += 1) {
    const hit = matchNamed(label[1]!, ctx.labels);
    if (hit) {
      if (!labelIds.includes(hit.id)) labelIds.push(hit.id);
    } else {
      unmatched.push(`@${label[1]}`);
    }
  }

  return {
    title: rest.replace(/\s+/g, " ").trim(),
    priority: priority ? PRIORITY_BY_DIGIT[priority[1]!]! : null,
    projectId,
    agentId,
    labelIds,
    unmatched,
  };
}

/** Removes the first token of a kind from the typed text, e.g. after a chip overrides it. */
export function stripQuickAddToken(text: string, kind: "priority" | "project" | "agent"): string {
  const re = kind === "priority" ? PRIORITY_RE : kind === "project" ? PROJECT_RE : AGENT_RE;
  return text.replace(re, " ").replace(/\s{2,}/g, " ").replace(/^\s+/, "");
}

/**
 * "Extract tasks": one task per line, with list markers ("- ", "1. ", "[ ] ")
 * taken off and blank lines dropped.
 */
export function splitQuickAddLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:(?:[-*•]|\d+[.)])(?:\s+|$)|\[[ xX]?\]\s*)+/, "").trim())
    .filter(Boolean);
}
