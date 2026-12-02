// Kept in sync with shared/src/openrouter-attribution.ts by the server attribution test.
// Runner is independently published and cannot depend on the control-plane packages.
/** Public product identity only: never include company, user, run, or credential data. */
export const OPENROUTER_ATTRIBUTION_HEADERS = Object.freeze({
  "HTTP-Referer": "https://paperclip.ing",
  "X-Title": "Paperclip",
  "X-OpenRouter-Title": "Paperclip",
  "X-OpenRouter-Categories": "cloud-agent,programming-app",
});

export function isOpenRouterUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ["openrouter.ai", "eu.openrouter.ai", "us.openrouter.ai"].includes(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isOpenCodeGatewayUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === "opencode.ai" || url.hostname.endsWith(".opencode.ai")) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isOpenCodeProviderName(name: unknown): boolean {
  return name === "opencode" || name === "opencode-go";
}

export const DEFAULT_OPENCODE_SESSION_ID = "paperclip-opencode-session";

export function createOpenCodeSessionId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `paperclip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Return any non-empty `x-opencode-session` header value case-insensitively. */
export function resolveOpenCodeSessionId(headers: Record<string, string> = {}, fallback?: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "x-opencode-session" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return fallback;
}

/** Replace attribution case-insensitively while preserving authentication and routing. */
export function openRouterAttributionHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const replaced = new Set(Object.keys(OPENROUTER_ATTRIBUTION_HEADERS).map(key => key.toLowerCase()));
  return {
    ...Object.fromEntries(Object.entries(headers).filter(([key]) => !replaced.has(key.toLowerCase()))),
    ...OPENROUTER_ATTRIBUTION_HEADERS,
  };
}

/** Ensure OpenCode Go gateways receive a non-empty `x-opencode-session` header without overwriting an existing one. */
export function openCodeSessionHeaders(
  headers: Record<string, string> = {},
  sessionId = DEFAULT_OPENCODE_SESSION_ID,
): Record<string, string> {
  if (resolveOpenCodeSessionId(headers)) return { ...headers };
  return {
    ...Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "x-opencode-session")),
    "x-opencode-session": sessionId,
  };
}

/** Apply gateway-specific request headers required by OpenRouter and OpenCode Go. */
export function providerRequestHeaders(
  baseUrl: unknown,
  headers: Record<string, string> = {},
  options: { openCodeSessionId?: string } = {},
): Record<string, string> {
  let next = isOpenRouterUrl(baseUrl) ? openRouterAttributionHeaders(headers) : { ...headers };
  if (isOpenCodeGatewayUrl(baseUrl)) {
    next = openCodeSessionHeaders(next, options.openCodeSessionId);
  }
  return next;
}

/** Apply gateway-specific request headers by either explicit base URL or built-in provider name. */
export function providerRequestHeadersForProvider(
  name: unknown,
  baseUrl: unknown,
  headers: Record<string, string> = {},
  options: { openCodeSessionId?: string } = {},
): Record<string, string> {
  const openrouter = isOpenRouterUrl(baseUrl) || (name === "openrouter" && baseUrl === undefined);
  const opencode = isOpenCodeGatewayUrl(baseUrl) || (isOpenCodeProviderName(name) && baseUrl === undefined);
  let next = openrouter ? openRouterAttributionHeaders(headers) : { ...headers };
  if (opencode) {
    next = openCodeSessionHeaders(next, options.openCodeSessionId);
  }
  return next;
}

export function openRouterClaudeHeaders(existing = ""): string {
  const headers: Record<string, string> = {};
  for (const line of existing.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return Object.entries(openRouterAttributionHeaders(headers)).map(([name, value]) => `${name}: ${value}`).join("\n");
}

export function providerClaudeHeaders(
  baseUrl: unknown,
  existing = "",
  options: { openCodeSessionId?: string } = {},
): string {
  const headers: Record<string, string> = {};
  for (const line of existing.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return Object.entries(providerRequestHeaders(baseUrl, headers, options)).map(([name, value]) => `${name}: ${value}`).join("\n");
}

export function openRouterCodexHeaders(): string {
  return `http_headers = { ${Object.entries(OPENROUTER_ATTRIBUTION_HEADERS).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ")} }\n`;
}

export function providerCodexHeaders(
  baseUrl: unknown,
  options: { openCodeSessionId?: string } = {},
): string {
  const headers = providerRequestHeaders(baseUrl, {}, options);
  if (Object.keys(headers).length === 0) return "";
  return `http_headers = { ${Object.entries(headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ")} }\n`;
}
