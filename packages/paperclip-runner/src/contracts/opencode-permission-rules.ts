export const OPENCODE_PERMISSION_RULE_KEYS = [
  "bash", "edit", "read", "glob", "grep", "task", "skill", "lsp", "webfetch", "websearch",
] as const;
export const OPENCODE_PERMISSION_RULE_PATTERN_LIMIT = 256;
export const OPENCODE_PERMISSION_RULES_ENV = "PAPERCLIP_OPENCODE_PERMISSION_RULES";

export type OpenCodePermissionRuleKey = typeof OPENCODE_PERMISSION_RULE_KEYS[number];
export type OpenCodePermissionAction = "allow" | "ask" | "deny";
// Pattern rules are an ordered list because OpenCode applies the last matching pattern,
// and a JSON object's key order is not kept everywhere the rules travel (Postgres jsonb
// stores object keys sorted by length). The list becomes OpenCode's object only in the
// generated OpenCode config (openCodePermissionConfig).
export type OpenCodePermissionPatternRule = Readonly<{ pattern: string; action: OpenCodePermissionAction }>;
export type OpenCodePermissionRule = OpenCodePermissionAction | readonly OpenCodePermissionPatternRule[];
export type OpenCodePermissionRules = Readonly<Partial<Record<OpenCodePermissionRuleKey, OpenCodePermissionRule>>>;

export class OpenCodePermissionRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenCodePermissionRulesError";
  }
}

const RUNNER_OWNED_KEYS = new Set(["*", "question", "external_directory", "paperclip_*", "mcp__paperclip__*"]);

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function action(value: unknown, path: string): OpenCodePermissionAction {
  if (value === "allow" || value === "ask" || value === "deny") return value;
  throw new OpenCodePermissionRulesError(`${path} must be allow, ask, or deny`);
}

function patterns(value: readonly unknown[], path: string): OpenCodePermissionPatternRule[] {
  if (value.length === 0 || value.length > OPENCODE_PERMISSION_RULE_PATTERN_LIMIT) {
    throw new OpenCodePermissionRulesError(`${path} must contain 1 to ${OPENCODE_PERMISSION_RULE_PATTERN_LIMIT} patterns`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const at = `${path}[${index}]`;
    if (!plainObject(entry) || Object.keys(entry).sort().join() !== "action,pattern") {
      throw new OpenCodePermissionRulesError(`${at} must be { pattern, action }`);
    }
    const pattern = entry.pattern;
    if (typeof pattern !== "string" || !pattern || pattern.length > 512 || /[\x00-\x1f\x7f]/.test(pattern)) {
      throw new OpenCodePermissionRulesError(`${at}.pattern must be 1 to 512 printable characters`);
    }
    if (/^\d+$/.test(pattern)) {
      throw new OpenCodePermissionRulesError(`${at}.pattern ${JSON.stringify(pattern)} must not be only digits, because OpenCode's config object would reorder it`);
    }
    if (seen.has(pattern)) throw new OpenCodePermissionRulesError(`${at}.pattern ${JSON.stringify(pattern)} is listed twice`);
    seen.add(pattern);
    return { pattern, action: action(entry.action, `${at}.action`) };
  });
}

export function parseOpenCodePermissionRules(value: unknown, path = "opencodePermissionRules"): OpenCodePermissionRules {
  if (!plainObject(value)) throw new OpenCodePermissionRulesError(`${path} must be an object`);
  const result: Partial<Record<OpenCodePermissionRuleKey, OpenCodePermissionRule>> = {};
  for (const [key, rule] of Object.entries(value)) {
    if (RUNNER_OWNED_KEYS.has(key)) {
      throw new OpenCodePermissionRulesError(`${path}.${key} is set by Paperclip Runner and cannot be configured`);
    }
    if (!(OPENCODE_PERMISSION_RULE_KEYS as readonly string[]).includes(key)) {
      throw new OpenCodePermissionRulesError(`${path}.${key} is not a supported OpenCode permission; use ${OPENCODE_PERMISSION_RULE_KEYS.join(", ")}`);
    }
    if (plainObject(rule)) {
      throw new OpenCodePermissionRulesError(`${path}.${key} must be allow, ask, deny, or an ordered list of { pattern, action }; an object would lose its order`);
    }
    result[key as OpenCodePermissionRuleKey] = Array.isArray(rule)
      ? patterns(rule, `${path}.${key}`)
      : action(rule, `${path}.${key}`);
  }
  return result;
}

/** OpenCode's own `permission` entries, patterns in list order (OpenCode applies the last match). */
export function openCodePermissionConfig(rules: OpenCodePermissionRules): Record<string, OpenCodePermissionAction | Record<string, OpenCodePermissionAction>> {
  return Object.fromEntries(Object.entries(rules).map(([key, rule]) => [key, typeof rule === "string"
    ? rule : Object.fromEntries(rule.map(({ pattern, action: ruleAction }) => [pattern, ruleAction]))]));
}

export function hasOpenCodePermissionRules(value: OpenCodePermissionRules | undefined): value is OpenCodePermissionRules {
  return value !== undefined && Object.keys(value).length > 0;
}

export function parseOpenCodePermissionRulesEnvironment(value: string | undefined): OpenCodePermissionRules | undefined {
  const configured = value?.trim();
  if (!configured) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(configured);
  } catch {
    throw new OpenCodePermissionRulesError(`${OPENCODE_PERMISSION_RULES_ENV} is invalid`);
  }
  const rules = parseOpenCodePermissionRules(parsed, OPENCODE_PERMISSION_RULES_ENV);
  return hasOpenCodePermissionRules(rules) ? rules : undefined;
}
