export type PiProviderErrorCategory =
  | "quota" | "auth" | "rate_limit" | "provider_unavailable" | "timeout" | "network"
  | "context_length" | "invalid_request" | "abort" | "unknown";

// Match Pi's terminal provider diagnostics, not stderr, tool failures, or
// earlier turns. Explicit non-retryable reasons take precedence over HTTP status.
export function classifyPiProviderError(message: string, status: unknown): PiProviderErrorCategory {
  if (/\babort(?:ed|ing)?\b|\bcancell?ed\b|\bAbortError\b/i.test(message)) return "abort";
  if (/context[_ -]length|context[_ -](?:window|limit)|maximum context|prompt (?:is )?too long|too many (?:input )?tokens|context[_ -]overflow/i.test(message)) return "context_length";
  if (/invalid[_ -](?:request|argument|model)|bad[_ -]request|model[_ -]not[_ -]found|unprocessable[_ -]entity|unsupported (?:model|parameter)/i.test(message)) return "invalid_request";

  const explicitStatus = typeof status === "number" || (typeof status === "string" && /^\d{3}$/.test(status))
    ? Number(status)
    : Number(message.match(/(?:^|\bHTTP(?:\/\d(?:\.\d)?)?\s+|\b(?:status(?:[_ ]?code)?|API error)["']?\s*[:=]?\s*\(?)([45]\d{2})\b/i)?.[1]);
  if ([400, 404, 405, 413, 422].includes(explicitStatus)) return "invalid_request";

  if (/\bquota\b|insufficient[_ -](?:quota|credits|balance)|(?:usage|spending|billing|credit) limit|billing[_ -]hard[_ -]limit|payment required/i.test(message)) return "quota";
  if (/unauthori[sz]ed|authentication[_ -](?:failed|required|error)|invalid[_ -]api[_ -]key|no api key|missing api key|permission[_ -]denied|\bforbidden\b|not logged in/i.test(message)) return "auth";
  if (/rate[_ -]limit|too many requests|resource[_ -]exhausted|throttl/i.test(message)) return "rate_limit";
  if (/\b(?:timeout|timed out|deadline[_ -]exceeded|ETIMEDOUT)\b/i.test(message)) return "timeout";
  if (/service[_ -]unavailable|provider[_ -]unavailable|server[_ -]error|overloaded|bad gateway|server is busy/i.test(message)) return "provider_unavailable";
  if (/\b(?:ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN)\b|network (?:error|failure)|fetch failed|socket hang up|\bconnection (?:error|reset|refused|closed|lost|to model provider lost)\b/i.test(message)) return "network";

  switch (explicitStatus) {
    case 401: case 403: return "auth";
    case 402: return "quota";
    case 408: case 504: return "timeout";
    case 429: return "rate_limit";
    case 500: case 502: case 503: case 529: return "provider_unavailable";
    default: return "unknown";
  }
}

export function isRetryablePiProviderError(category: PiProviderErrorCategory) {
  return category === "quota" || category === "auth" || category === "rate_limit"
    || category === "provider_unavailable" || category === "timeout" || category === "network";
}
