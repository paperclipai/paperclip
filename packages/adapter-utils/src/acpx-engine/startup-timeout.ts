/**
 * acpx reports a Gemini ACP startup timeout with a hint that mentions
 * "interactive OAuth". That text must not turn a runtime timeout into a
 * person-owned auth failure when non-interactive credentials were supplied:
 * acpx appends a "No GEMINI_API_KEY or GOOGLE_API_KEY" note only when they
 * were missing.
 */
export function isAcpxStartupTimeoutWithCredentials(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("startup timed out before initialize")
    && !lower.includes("no gemini_api_key or google_api_key was set");
}
