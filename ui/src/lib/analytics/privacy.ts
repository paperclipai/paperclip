// Shared privacy markers for browser product analytics (PostHog).
//
// Session replay shows text by default and masks ALL input values. Text is
// masked only inside customer content marked with `ANALYTICS_MASK_CLASS`,
// inside secrets marked with `ANALYTICS_NO_CAPTURE_CLASS` (blocked entirely),
// inside editable content, and inside work content marked with
// `ANALYTICS_WORK_CONTENT_CLASS` unless the company holds no Google or Slack
// data.
//
// Apply these markers instead of PostHog class names. They have no effect when
// analytics is off (self-hosted and local installs).

/**
 * Customer content: interaction cards, tool calls and results, run output,
 * messages from external chat channels, connected-account data and anything
 * else that is not work content (see
 * `ANALYTICS_WORK_CONTENT_CLASS`). Session replay always masks its text, and
 * autocapture records nothing from inside it.
 */
export const ANALYTICS_MASK_CLASS = "ph-mask ph-sensitive";

/**
 * Secrets and credentials: API keys, tokens, passwords, environment values.
 * Session replay records a blank placeholder instead of the element and its
 * children, and autocapture records nothing from inside it.
 */
export const ANALYTICS_NO_CAPTURE_CLASS = "ph-no-capture";

/**
 * Work content: task descriptions, document bodies, artifact contents, and
 * whole chat text (messages, comments and agent replies; see
 * `chatReplayContent`).
 * Secrets inside it stay masked (`redactReplaySecrets`). Session replay masks
 * all of it unless the page says the active company holds no Google or Slack
 * data (`REPLAY_WORK_CONTENT_ATTRIBUTE` on `<html>`, managed by the
 * analytics plugin). Agents copy connected-account content into
 * these surfaces, and our privacy policy and the Google API Limited Use rules
 * say no person may read that content in a replay.
 *
 * A strict marker inside work content still wins: `ANALYTICS_MASK_CLASS`,
 * `ANALYTICS_NO_CAPTURE_CLASS` and editors stay masked.
 */
export const ANALYTICS_WORK_CONTENT_CLASS = "ph-work-content";

/** `<html>` attribute that shows work content in replays when set to `"visible"`. */
export const REPLAY_WORK_CONTENT_ATTRIBUTE = "data-replay-work-content";

/**
 * The replay content of chat text: a message, a comment or an agent reply.
 * - Text that came in from an external channel (`sourceChannel`, for example
 *   iMessage) is customer content.
 * - Text that is not whole yet is customer content too: text that is still
 *   streaming or typing, and text that was cut to a length limit. A cut can
 *   drop the label or part of a token that `redactReplaySecrets` needs to find
 *   a secret.
 *
 * All other chat text is work content.
 */
export function chatReplayContent({ sourceChannel, partial = false }: {
  sourceChannel?: string | null;
  partial?: boolean;
}): "customer" | "work" {
  return sourceChannel || partial ? "customer" : "work";
}

/**
 * The marker for work content that is loaded by id and so may belong to
 * another company than the selected one (a task preview on a link). The
 * page's visible flag is the selected company's answer, so only that
 * company's content may use the work content marker. Content of another
 * company, or of an unknown one, is customer content and always masks.
 */
export function workContentClassForCompany(
  contentCompanyId: string | null | undefined,
  selectedCompanyId: string | null | undefined,
): string {
  return contentCompanyId && contentCompanyId === selectedCompanyId ? ANALYTICS_WORK_CONTENT_CLASS : ANALYTICS_MASK_CLASS;
}

/**
 * Shared replay marker for breadcrumb items across both BreadcrumbBar
 * implementations: masks task titles and Record database/record sub-crumbs as
 * work content while leaving top-level navigation chrome unmarked.
 */
export function breadcrumbWorkContentClass(
  breadcrumbs: ReadonlyArray<{ href?: string; identifier?: string }>,
  crumb: { href?: string; identifier?: string },
  options?: { isTask?: boolean },
): string | undefined {
  const rootHref = breadcrumbs[0]?.href;
  const isRecordsSubCrumb =
    (rootHref === "/databases" || rootHref === "/records") && crumb.href !== rootHref;
  return options?.isTask || Boolean(crumb.identifier) || isRecordsSubCrumb
    ? ANALYTICS_WORK_CONTENT_CLASS
    : undefined;
}

/** Markers that always mask, wherever they sit. */
const STRICT_MASK_SELECTOR = [
  ...ANALYTICS_MASK_CLASS.split(" "),
  ANALYTICS_NO_CAPTURE_CLASS,
].map((name) => `.${name}`).concat("[contenteditable]:not([contenteditable=\"false\"])").join(", ");

/**
 * Session replay masks text inside these markers. Work content is in the
 * selector too so it fails closed unless the active analytics plugin reveals it.
 */
export const ANALYTICS_MASK_TEXT_SELECTOR = `${STRICT_MASK_SELECTOR}, .${ANALYTICS_WORK_CONTENT_CLASS}`;

function maskCharacters(text: string): string {
  return text.replace(/\S/g, "*");
}

/**
 * Words that say a label names a secret, anywhere in the label (`API_KEY`,
 * `dbPassword`, `Client secret`).
 */
const SECRET_NAME_WORD = /api[-_ ]?key|access[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token|token|secret|passw(?:or)?d|passwd|passphrase|pwd|credentials?|private[-_ ]?key|client[-_ ]?secret|session[-_ ]?id|cookie|connection[-_ ]?string|dsn|jwt|bearer/i;

/**
 * Words that say secret only as the last word of a label: `ENCRYPTION_KEY`,
 * `signingKey`, `Key`, `DB_PASS`, `auth`, `PIN`. Elsewhere they are ordinary
 * words ("Key findings: ...", "Pass rate: 98%").
 */
const SECRET_NAME_END = /keys?$|(?:^|[^a-z])(?:pass|auth|pin|otp)$/i;

function labelNamesSecret(label: string): boolean {
  return SECRET_NAME_WORD.test(label) || SECRET_NAME_END.test(label);
}

/**
 * A label and its assignment operator: `NAME=`, `name: `, `"name": `,
 * `name := `, `name => `, `API key: `, `**Password**: `. The label is the
 * last one to four words before the operator. It starts only at the start of
 * a word and each word is one character class, so it stays linear on long
 * input.
 */
const ASSIGNMENT_START = /(?<![A-Za-z0-9_.-])((?:[A-Za-z0-9_.-]+[ \t]){0,3}[A-Za-z0-9_.-]+)["'`*]{0,3}[ \t]*(?::=|=>|[:=])[ \t]*/g;

const QUOTES = new Set(['"', "'", "`"]);

function isLineBreak(char: string | undefined): boolean {
  return char === "\n" || char === "\r";
}

/**
 * The value that starts at `index`, as the range to mask and the index after
 * it. A quoted value runs to its closing quote (escaped quotes included) or
 * the end of the line; an unquoted value runs to the end of the line, as in
 * YAML. There is no length limit, so a long secret leaves no readable tail.
 */
function secretValueRange(text: string, index: number): { from: number; to: number; end: number } {
  const quote = text[index];
  if (quote !== undefined && QUOTES.has(quote)) {
    let cursor = index + 1;
    while (cursor < text.length && !isLineBreak(text[cursor])) {
      if (text[cursor] === "\\") {
        cursor += 2;
        continue;
      }
      if (text[cursor] === quote) return { from: index + 1, to: cursor, end: cursor + 1 };
      cursor += 1;
    }
    const to = Math.min(cursor, text.length);
    return { from: index + 1, to, end: to };
  }
  let cursor = index;
  while (cursor < text.length && !isLineBreak(text[cursor])) cursor += 1;
  return { from: index, to: cursor, end: cursor };
}

/**
 * Masks the whole value of every `name: value` / `name=value` /
 * `"name": "value"` assignment whose label says secret, so
 * `password="correct horse battery staple"` masks in full while the next JSON
 * field and a preceding `user=bob` still show.
 */
function redactSecretAssignments(text: string): string {
  const pattern = new RegExp(ASSIGNMENT_START.source, "g");
  let result = "";
  let copied = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (!labelNamesSecret(match[1] ?? "")) continue;
    const valueStart = match.index + match[0].length;
    const range = secretValueRange(text, valueStart);
    if (range.to > range.from) {
      result += text.slice(copied, range.from) + maskCharacters(text.slice(range.from, range.to));
      copied = range.to;
    }
    pattern.lastIndex = Math.max(range.end, pattern.lastIndex);
  }
  return copied === 0 ? text : result + text.slice(copied);
}

/**
 * A command-line flag whose name says secret, with its value after a space:
 * `--password hunter2`, `--api-key "a b"`, `--db_password x`.
 * (`--password=hunter2` is an assignment.)
 */
function redactSecretFlags(text: string): string {
  const names = /--[A-Za-z0-9_-]*/g;
  const values = /"(?:\\[^\n\r]?|[^"\\\n\r])*"?|'(?:\\[^\n\r]?|[^'\\\n\r])*'?|\S+/y;
  let result = "";
  let copied = 0;
  let match: RegExpExecArray | null;
  while ((match = names.exec(text)) !== null) {
    if (!labelNamesSecret(match[0].slice(2))) continue;
    let valueStart = names.lastIndex;
    while (text[valueStart] === " " || text[valueStart] === "\t") valueStart += 1;
    if (valueStart === names.lastIndex) continue;
    values.lastIndex = valueStart;
    const value = values.exec(text);
    if (!value) continue;
    if (value[0].startsWith("--")) continue;
    result += text.slice(copied, valueStart) + maskCharacters(value[0]);
    copied = values.lastIndex;
    names.lastIndex = copied;
  }
  return copied === 0 ? text : result + text.slice(copied);
}

/** `Authorization: Bearer x`, `Basic x`, `Token x`: the credential is masked. */
const AUTH_SCHEME = /(\b(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{8,})/g;

/** Credentials inside a URL (`scheme://user:password@host`). */
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/@:]+:[^\s/@]+)(@)/gi;

/** Well-known credential formats, masked wherever they appear. */
const KNOWN_TOKEN = new RegExp(
  [
    String.raw`\b(?:sk|rk|pk)[-_](?:live|test|ant|proj|or)?[-_]?[A-Za-z0-9_-]{16,}`,
    String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}`,
    String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`,
    String.raw`\bglpat-[A-Za-z0-9_-]{16,}`,
    String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`,
    String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
    String.raw`\bAIza[0-9A-Za-z_-]{30,}`,
    String.raw`\bya29\.[0-9A-Za-z_-]{20,}`,
    String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
    String.raw`-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)`,
  ].join("|"),
  "g",
);

/**
 * A long run of mixed-case letters and digits, such as a pasted API key in an
 * unknown format. Hex hashes and UUIDs have no uppercase letters, so they show.
 */
const RANDOM_TOKEN = /[A-Za-z0-9+/_=-]{32,}/g;

function looksRandom(token: string): boolean {
  return /[a-z]/.test(token) && /[A-Z]/.test(token) && /[0-9]/.test(token);
}

/**
 * Masks secrets inside text so preview surfaces can detect whether truncating
 * work content could split a credential before it matches a format.
 */
export function redactReplaySecrets(text: string): string {
  return redactSecretFlags(redactSecretAssignments(text.replace(KNOWN_TOKEN, maskCharacters)))
    .replace(AUTH_SCHEME, (_match, scheme: string, value: string) => `${scheme}${maskCharacters(value)}`)
    .replace(URL_USERINFO, (_match, scheme: string, userinfo: string, at: string) => `${scheme}${maskCharacters(userinfo)}${at}`)
    .replace(RANDOM_TOKEN, (token) => (looksRandom(token) ? maskCharacters(token) : token));
}

/**
 * True when showing only the first `shown` characters of `text` leaves the
 * redaction of that part unchanged. A surface that cuts work content (a
 * preview of the first 4,000 characters) can cut a credential in two, and the
 * part left is too short to match its format. When the cut changes what is
 * masked before it, the surface must use `ANALYTICS_MASK_CLASS`.
 */
export function cutKeepsRedaction(text: string, shown: number): boolean {
  if (text.length <= shown) return true;
  return redactReplaySecrets(text).slice(0, shown) === redactReplaySecrets(text.slice(0, shown));
}
