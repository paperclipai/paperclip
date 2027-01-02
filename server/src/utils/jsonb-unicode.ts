const unsafeJsonbEscapeRe = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;
const unsafeJsonbEscapeReplaceRe = /(?<!\\)((?:\\\\)*)\\u(0000|d[89a-f][0-9a-f]{2})/gi;

/**
 * Removes NUL characters and replaces unpaired UTF-16 surrogates with U+FFFD
 * so arbitrary JSON values can be persisted in PostgreSQL `jsonb` and parsed by
 * strict UTF-8 JSON decoders without failing. Clean values return unchanged.
 */
export function sanitizePostgresJsonbValue<T>(value: T): T {
  const json = JSON.stringify(value);
  if (json === undefined || !unsafeJsonbEscapeRe.test(json)) return value;
  return JSON.parse(
    json.replace(
      unsafeJsonbEscapeReplaceRe,
      (_match, backslashes: string, code: string) =>
        `${backslashes}${code === "0000" ? "" : "\\ufffd"}`,
    ),
  ) as T;
}
