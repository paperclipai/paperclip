export const OPENCODE_PERMISSION_RULE_KEYS = [
  "bash", "edit", "read", "glob", "grep", "task", "skill", "lsp", "webfetch", "websearch",
] as const;
export const OPENCODE_PERMISSION_RULE_PATTERN_LIMIT = 256;
export const OPENCODE_PERMISSION_RULES_ENV = "PAPERCLIP_OPENCODE_PERMISSION_RULES";

export type OpenCodePermissionRuleKey = typeof OPENCODE_PERMISSION_RULE_KEYS[number];
export type OpenCodePermissionAction = "allow" | "ask" | "deny";
export type OpenCodePermissionRule = OpenCodePermissionAction | Readonly<Record<string, OpenCodePermissionAction>>;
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

function patterns(value: Record<string, unknown>, path: string): Record<string, OpenCodePermissionAction> {
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > OPENCODE_PERMISSION_RULE_PATTERN_LIMIT) {
    throw new OpenCodePermissionRulesError(`${path} must contain 1 to ${OPENCODE_PERMISSION_RULE_PATTERN_LIMIT} patterns`);
  }
  const result: Record<string, OpenCodePermissionAction> = {};
  for (const [pattern, rule] of entries) {
    if (!pattern || pattern.length > 512 || /[\x00-\x1f\x7f]/.test(pattern)) {
      throw new OpenCodePermissionRulesError(`${path} patterns must be 1 to 512 printable characters`);
    }
    if (/^\d+$/.test(pattern)) {
      throw new OpenCodePermissionRulesError(`${path} pattern ${JSON.stringify(pattern)} must not be only digits, because JSON objects reorder numeric keys`);
    }
    result[pattern] = action(rule, `${path}.${pattern}`);
  }
  return result;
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
    result[key as OpenCodePermissionRuleKey] = plainObject(rule)
      ? patterns(rule, `${path}.${key}`)
      : action(rule, `${path}.${key}`);
  }
  return result;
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
