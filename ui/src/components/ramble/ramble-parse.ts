/**
 * Turns what someone said (or typed) in Ramble into task cards.
 *
 * Each sentence is one of:
 * - a task: "Fix the login bug in widgets, high priority, give it to Codex."
 * - an amendment to the last card: "Actually make that urgent." / "Make it Claude."
 * - "scratch that": drops the last card
 * - "that's all" / "done": files the cards
 *
 * Matching is plain text against the names the caller passes in, so nothing
 * here guesses at agents or projects that don't exist.
 */

export type RamblePriority = "critical" | "high" | "medium" | "low";

export interface RambleNamed {
  id: string;
  name: string;
}

export interface RambleCard {
  key: string;
  title: string;
  priority: RamblePriority | null;
  agentId: string | null;
  projectId: string | null;
}

export type RambleCardFields = Omit<RambleCard, "key">;

export interface RambleContext {
  agents: RambleNamed[];
  projects: RambleNamed[];
}

export type RambleAction =
  | { kind: "add"; card: RambleCardFields }
  | { kind: "amend"; patch: Partial<RambleCardFields> }
  | { kind: "scratch" }
  | { kind: "file" };

const FILE_RE =
  /^(?:ok(?:ay)?[,\s]+)?(?:that'?s (?:all|it|everything)|that is (?:all|it)|i'?m done|done|file (?:them|those|it)|add (?:them|those))[\s.!]*$/i;
const SCRATCH_RE = /^(?:scratch that|never ?mind|delete that|remove that|forget that|undo that)\b/i;
const AMEND_RE =
  /^(?:actually[,\s]+|no[,\s]+|wait[,\s]+)?(?:make (?:that|it|this)|change (?:that|it|this) to|change the priority to)\s+/i;
const ACTUALLY_RE = /^actually[,\s]+/i;

const LEADING_FILLER_RE =
  /^(?:(?:ok(?:ay)?|so|um+|uh+|and|also|then|next|another (?:one|task)|new task|first|second|third|finally|oh)[,\s]+)*(?:(?:i|we) (?:need|want|have) to|(?:i|we)'?d like to|(?:can|could) you(?: please)?|please|let'?s|remind me to|make sure (?:to|we)|don'?t forget to|there'?s a task to)\s+/i;
const LEADING_WORD_RE = /^(?:ok(?:ay)?|so|um+|uh+|and|also|then|next|first|second|third|finally|oh)[,\s]+/i;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function namePattern(name: string): string {
  const base = name.trim();
  if (!base) return "";
  const variants = Array.from(new Set([base, base.replace(/[-_]+/g, " ")])).sort((a, b) => b.length - a.length);
  return variants.map((variant) => escapeRegExp(variant).replace(/\s+/g, "[\\s_-]+")).join("|");
}

/** Splits a transcript into sentences. */
export function splitRamble(text: string): string[] {
  return text
    .replace(/[ \t]+/g, " ")
    .split(/(?<=[.!?;])\s+|\n+|\s+(?:next task|new task|another task|and another one|next one)[,:]?\s+/i)
    .map((sentence) =>
      sentence
        .trim()
        .replace(/^(?:next task|new task|another task|next one|another one)\b[,:]?\s*/i, "")
        .replace(/^[,.;\s]+|[,.;!?\s]+$/g, ""),
    )
    .filter((sentence) => sentence.length > 0);
}

interface Extracted {
  rest: string;
  priority?: RamblePriority;
  agentId?: string;
  projectId?: string;
}

// Each rule needs a word that only ever means priority, so "high CPU" or "a low bar" stay in the title.
const PRIORITY_PREFIX = "(?:(?:it'?s|this is|that'?s|make it|mark (?:it|this) (?:as)?)\\s+)?";
const PRIORITY_RULES: Array<{ re: RegExp; value: RamblePriority }> = [
  { re: new RegExp(`\\b${PRIORITY_PREFIX}(?:urgent|asap|top priority|p0|critical priority)\\b`, "i"), value: "critical" },
  { re: new RegExp(`\\b${PRIORITY_PREFIX}(?:high[- ]priority|important|p1)\\b`, "i"), value: "high" },
  { re: new RegExp(`\\b${PRIORITY_PREFIX}(?:low[- ]priority|no rush|whenever|someday|p3)\\b`, "i"), value: "low" },
  { re: new RegExp(`\\b${PRIORITY_PREFIX}(?:medium|normal)[- ]priority\\b`, "i"), value: "medium" },
];

function extractPriority(text: string, out: Extracted): string {
  for (const rule of PRIORITY_RULES) {
    if (rule.re.test(text)) {
      out.priority = rule.value;
      return text.replace(rule.re, " ");
    }
  }
  return text;
}

function byLongestName<T extends RambleNamed>(items: T[]): T[] {
  return [...items].sort((a, b) => b.name.length - a.name.length);
}

function extractAgent(text: string, agents: RambleNamed[], out: Extracted, bare: boolean): string {
  for (const agent of byLongestName(agents)) {
    const name = namePattern(agent.name);
    if (!name) continue;
    const phrased = new RegExp(
      `\\b(?:assign(?:ed)?(?: it| this| that)? to|give (?:it|this|that) to|hand (?:it|this|that) (?:off )?to|send (?:it|this|that) to|have|let|for)\\s+@?(?:${name})\\b(?:\\s+(?:do it|do|handle it|handle|take it|look at it))?`,
      "i",
    );
    if (phrased.test(text)) {
      out.agentId = agent.id;
      return text.replace(phrased, " ");
    }
    const subject = new RegExp(
      `\\b(?:${name})\\s+(?:should|can|could|will|is going to|to)\\s+(?:do|handle|take|own|pick up)(?:\\s+(?:it|this|that))?\\b`,
      "i",
    );
    if (subject.test(text)) {
      out.agentId = agent.id;
      return text.replace(subject, " ");
    }
    const mention = new RegExp(`@(?:${name})\\b`, "i");
    if (mention.test(text)) {
      out.agentId = agent.id;
      return text.replace(mention, " ");
    }
    if (bare && new RegExp(`^\\s*(?:${name})\\s*$`, "i").test(text)) {
      out.agentId = agent.id;
      return "";
    }
  }
  return text;
}

function extractProject(text: string, projects: RambleNamed[], out: Extracted, bare: boolean): string {
  for (const project of byLongestName(projects)) {
    const name = namePattern(project.name);
    if (!name) continue;
    const phrased = new RegExp(
      `\\b(?:in|for|on|under|into)\\s+(?:the\\s+)?#?(?:${name})(?:\\s+(?:project|repo|repository))?\\b`,
      "i",
    );
    if (phrased.test(text)) {
      out.projectId = project.id;
      return text.replace(phrased, " ");
    }
    const tagged = new RegExp(`#(?:${name})\\b`, "i");
    if (tagged.test(text)) {
      out.projectId = project.id;
      return text.replace(tagged, " ");
    }
    if (bare && new RegExp(`^\\s*(?:the\\s+)?(?:${name})(?:\\s+(?:project|repo))?\\s*$`, "i").test(text)) {
      out.projectId = project.id;
      return "";
    }
  }
  return text;
}

function cleanTitle(text: string): string {
  let title = text
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/(?:,\s*){2,}/g, ", ")
    .trim()
    .replace(/^[,.;:\s-]+|[,.;:\s-]+$/g, "");
  for (let i = 0; i < 4; i += 1) {
    const next = title
      .replace(LEADING_FILLER_RE, "")
      .replace(LEADING_WORD_RE, "")
      .replace(/\s+(?:and|with|for|to|in|on|by|it'?s|priority)$/i, "")
      .replace(/^[,.;:\s-]+|[,.;:\s-]+$/g, "")
      .trim();
    if (next === title) break;
    title = next;
  }
  if (!title) return "";
  return title.charAt(0).toUpperCase() + title.slice(1);
}

/** Pulls priority, agent and project out of a sentence; what's left is the title. */
export function extractFields(sentence: string, ctx: RambleContext, opts: { bare?: boolean } = {}): Extracted {
  const bare = Boolean(opts.bare);
  const out: Extracted = { rest: "" };
  let text = ` ${sentence} `;
  text = extractAgent(text, ctx.agents, out, bare);
  text = extractProject(text, ctx.projects, out, bare);
  text = extractPriority(text, out);
  if (bare && out.priority === undefined) {
    const loose = /^\s*(urgent|critical|high|medium|normal|low)(?:\s+priority)?\s*$/i.exec(text);
    if (loose) {
      const word = loose[1].toLowerCase();
      out.priority = word === "urgent" ? "critical" : word === "normal" ? "medium" : (word as RamblePriority);
      text = "";
    }
  }
  out.rest = cleanTitle(text);
  return out;
}

function patchFrom(fields: Extracted): Partial<RambleCardFields> {
  const patch: Partial<RambleCardFields> = {};
  if (fields.priority) patch.priority = fields.priority;
  if (fields.agentId) patch.agentId = fields.agentId;
  if (fields.projectId) patch.projectId = fields.projectId;
  return patch;
}

/** What one sentence means for the card list. Returns null when there's nothing to act on. */
export function interpretSentence(sentence: string, ctx: RambleContext, hasCards: boolean): RambleAction | null {
  const trimmed = sentence.trim();
  if (!trimmed) return null;
  if (FILE_RE.test(trimmed)) return { kind: "file" };
  if (SCRATCH_RE.test(trimmed)) return hasCards ? { kind: "scratch" } : null;

  if (hasCards) {
    const lead = AMEND_RE.exec(trimmed) ?? ACTUALLY_RE.exec(trimmed);
    if (lead) {
      const fields = extractFields(trimmed.slice(lead[0].length), ctx, { bare: true });
      const patch = patchFrom(fields);
      if (fields.rest && Object.keys(patch).length === 0) patch.title = fields.rest;
      return Object.keys(patch).length > 0 ? { kind: "amend", patch } : null;
    }
  }

  const fields = extractFields(trimmed, ctx);
  if (!fields.rest) {
    // A sentence that only names a field ("high priority", "for Codex") belongs to the last card.
    const patch = patchFrom(fields);
    return hasCards && Object.keys(patch).length > 0 ? { kind: "amend", patch } : null;
  }
  return {
    kind: "add",
    card: {
      title: fields.rest,
      priority: fields.priority ?? null,
      agentId: fields.agentId ?? null,
      projectId: fields.projectId ?? null,
    },
  };
}

export interface RambleApplyResult {
  cards: RambleCard[];
  file: boolean;
  added: number;
  changed: Array<{ key: string; fields: Array<keyof RambleCardFields> }>;
  removed: RambleCard[];
}

/** Runs a whole transcript through the interpreter against the current cards. */
export function applyRamble(
  text: string,
  cards: RambleCard[],
  ctx: RambleContext,
  makeKey: () => string,
): RambleApplyResult {
  const result: RambleApplyResult = { cards: [...cards], file: false, added: 0, changed: [], removed: [] };
  for (const sentence of splitRamble(text)) {
    const action = interpretSentence(sentence, ctx, result.cards.length > 0);
    if (!action) continue;
    if (action.kind === "file") {
      result.file = true;
      break;
    }
    if (action.kind === "scratch") {
      const last = result.cards.pop();
      if (last) result.removed.push(last);
      continue;
    }
    if (action.kind === "amend") {
      const last = result.cards[result.cards.length - 1];
      if (!last) continue;
      result.cards[result.cards.length - 1] = { ...last, ...action.patch };
      result.changed.push({ key: last.key, fields: Object.keys(action.patch) as Array<keyof RambleCardFields> });
      continue;
    }
    result.cards.push({ key: makeKey(), ...action.card });
    result.added += 1;
  }
  return result;
}
