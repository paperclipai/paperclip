import { looksLikeCredentialToken } from "@paperclipai/shared";
import {
  containsSigV4PresignedUrl,
  protectSigV4PresignedUrlParameters,
} from "./sigv4-presigned-url.js";

export { containsSigV4PresignedUrl };
export const REDACTED_COMMAND_TEXT_VALUE = "***REDACTED***";

// Public Executor helper addresses retained for callers of this predicate.
// Dotted addresses alone do not meet the JWT credential heuristic.
const PUBLIC_EXECUTOR_TOOL_SELECTORS = new Set([
  "executor.coreTools.integrations.list",
  "executor.coreTools.connections.list",
  "executor.coreTools.policies.list",
]);
export function isPublicExecutorToolSelector(value: string): boolean {
  return PUBLIC_EXECUTOR_TOOL_SELECTORS.has(value);
}

const SECRET_NAME_WORDS = String.raw`(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|token|authorization(?:[-_]?code)?|bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*`;
const SECRET_NAME_PATTERN = String.raw`[A-Za-z0-9_-]*${SECRET_NAME_WORDS}`;
const SECRET_NAME_START = String.raw`(?<![A-Za-z0-9_-])`;
const SECRET_OPTION_NAME_PATTERN = String.raw`(?:[A-Za-z0-9_]|-(?!-))*${SECRET_NAME_WORDS}`;

const COMMAND_CLI_SECRET_OPTION_RE = new RegExp(
  String.raw`(\B-{1,2}${SECRET_OPTION_NAME_PATTERN}(?:\s+|=)(["']?))[^\s"'` +
    "`" +
    String.raw`]+(\2)`,
  "gi",
);
const COMMAND_ENV_SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`(${SECRET_NAME_START}${SECRET_NAME_PATTERN}\s*=\s*)(?:(\\["'])([\s\S]*?)\2|(["'])([^"'` +
    "`" +
    String.raw`\r\n]*)\4|([^\s"'` +
    "`" +
    String.raw`]+))`,
  "gi",
);
const COMMAND_AUTHORIZATION_BEARER_RE =
  /(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`]+/gi;
const COMMAND_OPENAI_KEY_SOURCE = String.raw`\bsk-[A-Za-z0-9_-]{12,}\b`;
const COMMAND_UNDERSCORE_SECRET_KEY_SOURCE = String.raw`\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b`;
const COMMAND_GITHUB_TOKEN_SOURCE = String.raw`\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b`;
const COMMAND_OPENAI_KEY_RE = new RegExp(COMMAND_OPENAI_KEY_SOURCE, "g");
const COMMAND_UNDERSCORE_SECRET_KEY_RE = new RegExp(COMMAND_UNDERSCORE_SECRET_KEY_SOURCE, "g");
const COMMAND_GITHUB_TOKEN_RE = new RegExp(COMMAND_GITHUB_TOKEN_SOURCE, "g");
const COMMAND_SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const COMMAND_AWS_KEY_ID_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const COMMAND_GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z\-_]{20,}\b/g;
const COMMAND_GITLAB_PAT_RE = /\bglpat-[A-Za-z0-9_-]{16,}\b/g;
const STANDALONE_SECRET_TOKEN_RE = new RegExp(
  `${COMMAND_OPENAI_KEY_SOURCE}|${COMMAND_GITHUB_TOKEN_SOURCE}|${COMMAND_UNDERSCORE_SECRET_KEY_SOURCE}`,
);
const COMMAND_JWT_RE =
  /\b(?<![A-Za-z0-9_]-*)[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){2}(?:\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})?\b/g;
const POSTGRES_URL_WITH_USERINFO_RE =
  /(postgres(?:ql)?:\/\/)[^@/\s"`\\?#]+@/gi;
const POSTGRES_URL_TOKEN_RE = /[^\s"`<>\\]+/g;
const POSTGRES_URL_SCHEME_RE = /postgres(?:ql)?:\/\//gi;
const POSTGRES_URL_SCHEMES = ["postgres://", "postgresql://"];
const MAX_PENDING_POSTGRES_USERINFO_CHARS = 8192;

function trailingPostgresSchemePrefixLength(text: string): number {
  let prefixLength = 0;
  for (const scheme of POSTGRES_URL_SCHEMES) {
    for (let length = 1; length < Math.min(text.length + 1, scheme.length); length += 1) {
      if (text.slice(-length).toLowerCase() === scheme.slice(0, length)) {
        prefixLength = Math.max(prefixLength, length);
      }
    }
  }
  return prefixLength;
}

function isConfirmedPostgresHost(value: string): boolean {
  // A path ends the authority. A dotted hostname (or localhost) followed by
  // whitespace is also a complete credential-free URL. Keep ambiguous
  // `user:password` prefixes hidden if a stream ends before its final @.
  return value.includes("/") ||
    (!value.includes(":") && (value.includes(".") || value === "localhost"));
}

/** Keep the URI scheme and host useful in diagnostics, but never expose userinfo. */
export function redactPostgresUrlUserinfo(
  text: string,
  redactedValue = REDACTED_COMMAND_TEXT_VALUE,
): string {
  return text.replace(
    POSTGRES_URL_WITH_USERINFO_RE,
    (_match, scheme: string) => `${scheme}${redactedValue}@`,
  );
}

/** Query values may contain credentials under arbitrary parameter names. */
export function redactPostgresUrlQuery(
  text: string,
  redactedValue = REDACTED_COMMAND_TEXT_VALUE,
): string {
  // A regex anchored at each scheme would scan the rest of an unspaced token
  // again for every URL that has no query. Visit each token once instead.
  return text.replace(POSTGRES_URL_TOKEN_RE, (token) => {
    let nextQuery = token.indexOf("?");
    let nextFragment = token.indexOf("#");
    POSTGRES_URL_SCHEME_RE.lastIndex = 0;
    for (const match of token.matchAll(POSTGRES_URL_SCHEME_RE)) {
      const authorityStart = match.index + match[0].length;
      while (nextQuery >= 0 && nextQuery <= authorityStart)
        nextQuery = token.indexOf("?", nextQuery + 1);
      while (nextFragment >= 0 && nextFragment < authorityStart)
        nextFragment = token.indexOf("#", nextFragment + 1);
      if (nextQuery >= 0 && (nextFragment < 0 || nextQuery < nextFragment))
        return token.slice(0, nextQuery + 1) + redactedValue;
    }
    return token;
  });
}

/** Hold possible URI userinfo until its final `@`, even when output is split. */
export function createPostgresUrlStreamRedactor(
  redactedValue = REDACTED_COMMAND_TEXT_VALUE,
) {
  type State = { prefix: string; userinfo: string | null; overflow: boolean; urlTail: boolean; query: boolean };
  const streams = new Map<string, State>();
  const getState = (stream: string) => {
    let state = streams.get(stream);
    if (!state) {
      state = { prefix: "", userinfo: null, overflow: false, urlTail: false, query: false };
      streams.set(stream, state);
    }
    return state;
  };

  return {
    chunk(stream: string, chunk: string): string {
      const state = getState(stream);
      const input = state.prefix + chunk;
      state.prefix = "";
      let output = "";
      let index = 0;
      let urlTailBoundary = -1;
      let nextQuery = -1;
      let nextUrl = -1;
      while (index < input.length) {
        if (state.query) {
          let boundary = index;
          while (boundary < input.length && !/[\s"`<>\\]/.test(input[boundary])) boundary += 1;
          if (boundary === input.length) break;
          output += input[boundary];
          state.query = false;
          index = boundary + 1;
          continue;
        }
        if (state.urlTail) {
          // These cursors only advance through the current chunk. Repeated
          // adjacent URLs cannot rescan the same remaining suffix.
          if (urlTailBoundary < index) {
            urlTailBoundary = index;
            while (urlTailBoundary < input.length &&
              !/[\s"`<>\\]/.test(input[urlTailBoundary])) urlTailBoundary += 1;
          }
          if (nextQuery < index) {
            const found = input.indexOf("?", index);
            nextQuery = found < 0 ? Number.POSITIVE_INFINITY : found;
          }
          if (nextUrl < index) {
            POSTGRES_URL_SCHEME_RE.lastIndex = index;
            nextUrl = POSTGRES_URL_SCHEME_RE.exec(input)?.index ?? Number.POSITIVE_INFINITY;
          }
          const boundary = urlTailBoundary;
          const queryStart = nextQuery;
          // A second URL can follow the first without whitespace. Resume the
          // userinfo scanner before any part of its authority is emitted.
          if (nextUrl < boundary && nextUrl < queryStart) {
            output += input.slice(index, nextUrl);
            state.urlTail = false;
            index = nextUrl;
            continue;
          }
          if (queryStart >= 0 && queryStart < boundary) {
            output += input.slice(index, queryStart) + "?" + redactedValue;
            state.urlTail = false;
            state.query = true;
            index = queryStart + 1;
            continue;
          }
          if (boundary === input.length) {
            const tail = input.slice(index, boundary);
            const prefixLength = trailingPostgresSchemePrefixLength(tail);
            output += tail.slice(0, tail.length - prefixLength);
            state.prefix = tail.slice(tail.length - prefixLength);
            break;
          }
          output += input.slice(index, boundary);
          output += input[boundary];
          state.urlTail = false;
          index = boundary + 1;
          continue;
        }
        if (state.userinfo !== null) {
          let boundary = index;
          while (boundary < input.length && !/[@?\s"`<>\\]/.test(input[boundary])) boundary += 1;
          if (!state.overflow) {
            state.userinfo += input.slice(index, boundary);
            if (state.userinfo.length > MAX_PENDING_POSTGRES_USERINFO_CHARS) {
              state.userinfo = "";
              state.overflow = true;
            }
          }
          if (boundary === input.length) break;
          // A path before @ proves that this authority had no userinfo.
          // Keep ordinary host/database URLs useful in diagnostics.
          output += !state.overflow && input[boundary] !== "@" && isConfirmedPostgresHost(state.userinfo)
            ? state.userinfo
            : redactedValue;
          if (input[boundary] === "@") {
            output += "@";
            state.urlTail = true;
          } else if (input[boundary] === "?") {
            output += "?" + redactedValue;
            state.query = true;
          } else output += input[boundary];
          state.userinfo = null;
          state.overflow = false;
          index = boundary + 1;
          continue;
        }

        POSTGRES_URL_SCHEME_RE.lastIndex = index;
        const match = POSTGRES_URL_SCHEME_RE.exec(input);
        if (match) {
          output += input.slice(index, match.index) + match[0];
          index = POSTGRES_URL_SCHEME_RE.lastIndex;
          state.userinfo = "";
          continue;
        }
        const rest = input.slice(index);
        const prefixLength = trailingPostgresSchemePrefixLength(rest);
        output += rest.slice(0, rest.length - prefixLength);
        state.prefix = rest.slice(rest.length - prefixLength);
        break;
      }
      return output;
    },
    finish(stream: string): string {
      const state = streams.get(stream);
      streams.delete(stream);
      if (!state) return "";
      return state.prefix + (state.userinfo === null ? "" :
        !state.overflow && isConfirmedPostgresHost(state.userinfo) && state.userinfo.includes("/")
          ? state.userinfo
          : redactedValue);
    },
  };
}
/** Recognize encoded JSON headers, without treating dotted identifiers as tokens. */
export function looksLikeCredentialJwt(value: string): boolean {
  const segments = value.split(".");
  if (![3, 5].includes(segments.length)) return false;
  if (segments.some((part, index) => {
    // Compact JWE direct encryption has no encrypted-key value.
    if (segments.length === 5 && index === 1 && part === "") return false;
    return !/^[A-Za-z0-9_-]+$/.test(part);
  })) return false;
  if (segments[0].startsWith("eyJ")) return true;
  try {
    const header = JSON.parse(atob(segments[0].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof header === "object" && header !== null && typeof header.alg === "string";
  } catch {
    return false;
  }
}

const COMMAND_SECRET_HINTS = [
  "api",
  "key",
  "token",
  "auth",
  "bearer",
  "secret",
  "pass",
  "credential",
  "jwt",
  "private",
  "cookie",
  "connectionstring",
  "sk-",
  "sk_live_",
  "sk_test_",
  "rk_live_",
  "rk_test_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "akia",
  "asia",
  "aiza",
  "glpat-",
] as const;

function maybeContainsSecretText(command: string) {
  const lower = command.toLowerCase();
  return (
    COMMAND_SECRET_HINTS.some((hint) => lower.includes(hint)) ||
    lower.includes("postgres://") ||
    lower.includes("postgresql://") ||
    command.includes(".")
  );
}

function containsStandaloneSecretToken(value: string): boolean {
  if (STANDALONE_SECRET_TOKEN_RE.test(value)) return true;
  const jwtMatches = value.match(COMMAND_JWT_RE);
  return jwtMatches !== null && jwtMatches.some(looksLikeCredentialJwt);
}

export function redactCommandText(
  command: string,
  redactedValue = REDACTED_COMMAND_TEXT_VALUE,
): string {
  if (!maybeContainsSecretText(command)) return command;
  const { text, restore } = protectSigV4PresignedUrlParameters(
    command,
    containsStandaloneSecretToken,
  );
  // Restore protected S3 query parameters first; PostgreSQL URLs must still
  // lose every query value even when it looks like a presigned URL.
  return redactPostgresUrlQuery(redactPostgresUrlUserinfo(
    restore(redactSetAsideCommandText(text, redactedValue)), redactedValue), redactedValue);
}

function redactSetAsideCommandText(command: string, redactedValue: string): string {
  return command
    .replace(COMMAND_AUTHORIZATION_BEARER_RE, `$1${redactedValue}`)
    .replace(COMMAND_CLI_SECRET_OPTION_RE, `$1${redactedValue}$3`)
    .replace(
      COMMAND_ENV_SECRET_ASSIGNMENT_RE,
      (
        _match,
        prefix: string,
        escapedQuote: string | undefined,
        _escapedValue: string | undefined,
        rawQuote: string | undefined,
      ) => {
        const quote = escapedQuote ?? rawQuote;
        return quote
          ? `${prefix}${quote}${redactedValue}${quote}`
          : `${prefix}${redactedValue}`;
      },
    )
    .replace(COMMAND_OPENAI_KEY_RE, redactedValue)
    .replace(COMMAND_UNDERSCORE_SECRET_KEY_RE, redactedValue)
    .replace(COMMAND_GITHUB_TOKEN_RE, redactedValue)
    .replace(COMMAND_SLACK_TOKEN_RE, redactedValue)
    .replace(COMMAND_AWS_KEY_ID_RE, redactedValue)
    .replace(COMMAND_GOOGLE_API_KEY_RE, redactedValue)
    .replace(COMMAND_GITLAB_PAT_RE, redactedValue)
    .replace(COMMAND_JWT_RE, (match) => looksLikeCredentialJwt(match) ? redactedValue : match);
}

// A JSON secret field is a key/value pair such as `"token":"opaque-value"`. The
// command redaction handles shell `KEY=value` syntax only. A sandbox diagnostic
// can also carry a serialized JSON error, so the sanitizer must redact the JSON
// form too. The value body consumes JSON escape sequences. An escaped quote
// (`\"`) inside the value does not end the match early.
const JSON_SECRET_FIELD_RE = new RegExp(
  String.raw`("(?:${SECRET_NAME_PATTERN})"\s*:\s*")(?:\\[\s\S]|[^"\\])*(")`,
  "gi",
);
// An escaped JSON secret field is the same pair inside a JSON string. The double
// quote appears as `\"` and a backslash appears as `\\`. The value body
// consumes the doubled escape sequences. An escaped quote inside the value does
// not end the match early. The value ends at the next unescaped `\"`.
const JSON_ESCAPED_SECRET_FIELD_RE = new RegExp(
  String.raw`(\\"(?:${SECRET_NAME_PATTERN})\\"\s*:\s*\\")(?:\\\\\\\\|\\\\\\"|\\\\[\s\S]|[^\\"])*(\\")`,
  "gi",
);

/**
 * Redact secrets from an untrusted diagnostic string.
 *
 * The function first runs the command redaction. The command redaction handles
 * shell `KEY=value` assignments, CLI secret options, bearer headers, and common
 * token shapes. The function then redacts JSON and escaped-JSON secret fields,
 * because a sandbox diagnostic can carry a serialized JSON error such as
 * `{"token":"opaque-value"}`. The caller must still bound the length after this
 * step.
 */
export function redactDiagnosticText(
  text: string,
  redactedValue = REDACTED_COMMAND_TEXT_VALUE,
): string {
  return redactCommandText(text, redactedValue)
    .replace(JSON_ESCAPED_SECRET_FIELD_RE, `$1${redactedValue}$2`)
    .replace(JSON_SECRET_FIELD_RE, `$1${redactedValue}$2`);
}

const PUBLIC_ENV_KEYS = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "HOME", "USERPROFILE",
  "HOMEDRIVE", "HOMEPATH", "USER", "USERNAME", "LOGNAME", "SHELL", "LANG",
  "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "NODE_ENV",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "PWD", "OLDPWD", "INIT_CWD", "SHLVL", "_", "TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "COLORTERM",
  "NPM_LIFECYCLE_EVENT", "NPM_COMMAND", "NPM_EXEC_PATH", "NPM_EXECPATH", "NPM_NODE_EXECPATH",
  "NPM_PACKAGE_NAME", "NPM_PACKAGE_VERSION", "NPM_PACKAGE_JSON", "NPM_CONFIG_USER_AGENT",
  "XPC_SERVICE_NAME", "VITEST_POOL_ID", "VITEST_WORKER_ID",
  "REGION", "AWS_REGION", "AWS_DEFAULT_REGION", "KEYBOARD_LAYOUT", "PUBLIC_KEY_PATH", "PUBLIC_KEY",
  "SORT_KEY", "CACHE_KEY", "ROUTING_KEY", "PARTITION_KEY", "IDEMPOTENCY_KEY",
  "PAPERCLIP_AGENT_ID", "PAPERCLIP_COMPANY_ID", "PAPERCLIP_RUN_ID", "PAPERCLIP_TASK_ID",
]);
const PUBLIC_BOOLEAN_ENV_KEYS = new Set([
  "OPENCODE_ALLOW_ALL_MODELS", "CLAUDE_CODE_USE_BEDROCK", "GOOGLE_GENAI_USE_GCA",
  "CI", "NO_COLOR", "FORCE_COLOR",
  "VITEST", "MALLOCNANOZONE", "CODEX_CI", "CODEX_SHELL", "CODEX_SAGE_BACKFILL_TRACKER_TAB_REUSE",
  "DEV", "PROD", "SSR", "PAPERCLIP_REQUIRE_SENTRY_TEST_SDK",
  "PAPERCLIP_DB_BACKUP_ENABLED", "PAPERCLIP_WORKSPACE_COMPACTION_ENABLED", "PAPERCLIP_AUTH_DISABLE_SIGN_UP", "PAPERCLIP_ENABLE_COMPANY_DELETION",
  "PAPERCLIP_STORAGE_S3_FORCE_PATH_STYLE", "PAPERCLIP_SECRETS_STRICT_MODE",
  "SERVE_UI", "PAPERCLIP_UI_DEV_MIDDLEWARE", "HEARTBEAT_SCHEDULER_ENABLED", "PAPERCLIP_ANNOUNCEMENTS_ENABLED",
  "GITHUB_ACTIONS", "GITHUB_REF_PROTECTED", "RUNNER_DEBUG", "ACTIONS_RUNNER_DEBUG", "ACTIONS_STEP_DEBUG",
]);
const PUBLIC_NUMBER_ENV_KEYS = new Set([
  "PORT", "PAPERCLIP_DB_BACKUP_INTERVAL_MINUTES", "PAPERCLIP_DB_BACKUP_RETENTION_DAYS",
  "PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS", "PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS",
  "HEARTBEAT_SCHEDULER_INTERVAL_MS",
  "GITHUB_RUN_ATTEMPT", "GITHUB_RUN_NUMBER", "GITHUB_RUN_ID", "GITHUB_RETENTION_DAYS",
]);

// A setting name and a bounded value must agree before it is public. Unknown
// opaque values remain private; declared bindings always override these rules.
function isOrdinaryDiagnosticEnvSetting(key: string, value: string): boolean {
  const name = key.toUpperCase();
  if (PUBLIC_ENV_KEYS.has(name)) return true;
  if ((PUBLIC_BOOLEAN_ENV_KEYS.has(name) || /(?:^|_)(?:FLAG|ENABLED|DISABLED|DEBUG)$/.test(name)) &&
    /^(?:0|1|true|false)$/i.test(value)) return true;
  if ((PUBLIC_NUMBER_ENV_KEYS.has(name) || /(?:^|_)(?:COUNT|WORKERS|PORT|MAX_TOKENS)$/.test(name)) &&
    /^\d+$/.test(value)) return true;
  return (name === "BASE_URL" && value === "/") ||
    (/(?:^|_)MODE$/.test(name) && /^(?:test|development|production|safe)$/.test(value)) ||
    (name === "PAPERCLIP_SENTRY_RUN_FAILURES" && /^(?:off|unexpected|all)$/.test(value));
}

/** In the host process environment, an undeclared value under an
 * unrecognized name is redacted as a substring only if it could be a
 * credential: at least 8 characters, and not a bare number, hex number or
 * boolean-like word. Shorter values ("vi", "RUN") are redacted only as whole
 * tokens (`collectHostEnvironmentTokenSecrets`): as substrings they corrupted
 * unrelated report text ("service" became "ser***REDACTED***ce"). Declared,
 * secret-named and credential-shaped values are always substring-private. An
 * agent's configured environment keeps the fail-closed substring rule. */
function plausibleUndeclaredCredential(key: string, value: string): boolean {
  if (credentialNameSegments(key)) return true;
  return value.length >= 8 && !/^(?:\d+|0x[0-9a-f]+|true|false|on|off|yes|no)$/i.test(value);
}

const CREDENTIAL_SEGMENTS = new Set(["TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "PASSPHRASE",
  "CREDENTIAL", "CREDENTIALS", "PRIVATE", "BEARER", "AUTHORIZATION", "APIKEY"]);

/** A name with a credential segment (AWS_SECRET_ACCESS_KEY, AWS_BEARER_TOKEN_BEDROCK),
 * or a KEY segment that is last or followed only by ID (KEY, AWS_ACCESS_KEY_ID).
 * Such a value stays private whatever its length. */
function credentialNameSegments(key: string): boolean {
  const segments = key.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  return segments.some((segment, index) => CREDENTIAL_SEGMENTS.has(segment) ||
    (segment === "KEY" && (index === segments.length - 1 || (index === segments.length - 2 && segments[index + 1] === "ID"))));
}

const BOOLEAN_WORD = /^(?:true|false|on|off|yes|no)$/i;

/**
 * Host process values under unknown names that are too short or too plain to
 * redact as substrings (see `plausibleUndeclaredCredential`). They are still
 * private: callers redact them where they appear as a whole token, numbers
 * included. Only flag values are exempt (boolean words, and `0` or `1`): they
 * cannot hold a credential, and as tokens they would erase ordinary words
 * ("on", "no") and exit codes from every report.
 */
export function collectHostEnvironmentTokenSecrets(env: unknown): string[] {
  if (!env || typeof env !== "object") return [];
  const substringValues = new Set(collectDiagnosticEnvironmentSecrets(env, [], { hostProcess: true }));
  const values = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || !value.trim() || substringValues.has(value)) continue;
    if (isOrdinaryDiagnosticEnvSetting(key, value) || BOOLEAN_WORD.test(value) || /^[01]$/.test(value)) continue;
    values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Select private values while preserving explicit ordinary process settings. */
export function collectDiagnosticEnvironmentSecrets(
  env: unknown,
  secretKeys: Iterable<string> = [],
  options: { hostProcess?: boolean } = {},
): string[] {
  if (!env || typeof env !== "object") return [];
  const declared = new Set(secretKeys);
  const secretName = new RegExp(`^(?:${SECRET_NAME_PATTERN})$`, "i");
  const values = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (looksLikeCredentialToken(key)) values.add(key);
    if (typeof value !== "string" || !value) continue;
    if (declared.has(key) || secretName.test(key) ||
      containsSigV4PresignedUrl(value) ||
      redactDiagnosticText(value) !== value || looksLikeCredentialJwt(value) ||
      /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/.test(value) ||
      (!isOrdinaryDiagnosticEnvSetting(key, value) && (!options.hostProcess || plausibleUndeclaredCredential(key, value)))) {
      values.add(value);
    }
    try {
      const url = new URL(value);
      if (url.password) {
        values.add(value);
        values.add(url.password);
        values.add(decodeURIComponent(url.password));
      }
    } catch { /* ordinary settings and malformed URLs need no URL projection */ }
  }
  return [...values].sort((a, b) => b.length - a.length);
}
