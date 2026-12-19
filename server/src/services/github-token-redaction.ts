const REDACTED_EVENT_VALUE = "***REDACTED***";

// Recognize before the minimum-length whole-string matcher can release any
// prefix. Once recognized, suppress the unbounded body without retaining it.
// Conservative prefix recognition also hides malformed/short token fragments.
const GITHUB_TOKEN_PREFIXES = ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"];
export function redactGitHubTokenValues<T>(value: T): T {
  if (typeof value === "string") return value.replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]*/g, REDACTED_EVENT_VALUE) as T;
  if (Array.isArray(value)) return value.map(entry => redactGitHubTokenValues(entry)) as T;
  if (value instanceof Date) return value;
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, redactGitHubTokenValues(entry)]),
  ) as T;
  return value;
}

export function createGitHubTokenStreamRedactor() {
  const states = new Map<string, { prefix: string; body: boolean }>();
  return {
    chunk(stream: string, chunk: string): string {
      const state = states.get(stream) ?? { prefix: "", body: false };
      let output = "";
      for (const char of chunk) {
        if (state.body) {
          if (/[A-Za-z0-9_]/.test(char)) continue;
          state.body = false;
        }
        state.prefix += char;
        while (state.prefix && !GITHUB_TOKEN_PREFIXES.some(prefix => prefix.startsWith(state.prefix))) {
          output += state.prefix[0];
          state.prefix = state.prefix.slice(1);
        }
        if (GITHUB_TOKEN_PREFIXES.includes(state.prefix)) {
          output += REDACTED_EVENT_VALUE;
          state.prefix = "";
          state.body = true;
        }
      }
      if (state.prefix || state.body) states.set(stream, state);
      else states.delete(stream);
      return output;
    },
    hasPending(stream: string): boolean { return states.has(stream); },
    finish(stream: string): string {
      const state = states.get(stream);
      states.delete(stream);
      // Do not disclose interrupted prefixes, even on cancellation/error.
      return state?.prefix ? REDACTED_EVENT_VALUE : "";
    },
  };
}
