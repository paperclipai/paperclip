export function isAcpxStartupTimeoutWithCredentials(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("startup timed out before initialize")
    && !lower.includes("no gemini_api_key or google_api_key was set");
}
