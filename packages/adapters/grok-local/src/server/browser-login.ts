import {
  raceLoginRunnerExit,
  type LoginRunnerDisposable,
  type LoginRunnerLifecycleOptions,
  type LoginRunnerResult,
} from "@paperclipai/adapter-utils";
import { parseGrokDeviceLoginPrompt } from "./device-login-parse.js";

// Grok CLI 2.x opens a sign-in method menu before it prints a link, and it signs
// in through a Cursor-hosted page that the CLI polls until the user finishes.
// The page needs no code, so the prompt is a link alone. Older CLI releases
// print the x.ai device URL and code instead; the runner accepts both. Every
// byte of the stream is treated as secret-bearing and never logged.

export const GROK_BROWSER_LOGIN_COMMAND = "grok login --device-auth";

export interface GrokBrowserLoginPrompt {
  url: string;
  code?: string;
}

export interface GrokBrowserLoginDriver extends LoginRunnerDisposable {
  start(command: string, onData: (chunk: string) => void): Promise<{ exitCode: number | null }>;
  write(input: string): void;
}

export interface RunGrokBrowserLoginOptions extends LoginRunnerLifecycleOptions {
  onPrompt: (prompt: GrokBrowserLoginPrompt) => void;
}

// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const URL_TOKEN_RE = /https:\/\/\S+(?=\s)/g;
const CURSOR_HOST = "cursor.com";
const DEEP_CONTROL_PATH = "/loginDeepControl";
const CURSOR_LOGIN_PATH = "/api/auth/login";
const MENU_TITLE = "Choose a sign-in method";
const GROK_OPTION = "Sign in with Grok";
const ARROW_DOWN = "\x1b[B";
const ENTER = "\r";
const MAX_PARSE_BUFFER_CHARS = 64 * 1024;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDeepControlQuery(params: URLSearchParams): boolean {
  const challenge = params.get("challenge");
  const uuid = params.get("uuid");
  return params.getAll("challenge").length === 1 && params.getAll("uuid").length === 1 &&
    challenge !== null && CHALLENGE_RE.test(challenge) && uuid !== null && UUID_RE.test(uuid);
}

function parseCursorLoginUrl(token: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(token);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.host !== CURSOR_HOST || parsed.hash !== "" ||
      parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.pathname === DEEP_CONTROL_PATH) {
    return isDeepControlQuery(parsed.searchParams) ? parsed.toString() : null;
  }
  if (parsed.pathname !== CURSOR_LOGIN_PATH) return null;
  const redirects = parsed.searchParams.getAll("redirect_uri");
  if (redirects.length !== 1) return null;
  let redirect: URL;
  try {
    redirect = new URL(redirects[0]!, `https://${CURSOR_HOST}`);
  } catch {
    return null;
  }
  if (!redirects[0]!.startsWith(`${DEEP_CONTROL_PATH}?`) || redirect.host !== CURSOR_HOST ||
      redirect.pathname !== DEEP_CONTROL_PATH || !isDeepControlQuery(redirect.searchParams)) return null;
  return parsed.toString();
}

/**
 * Parses Grok sign-in output. Returns the Cursor-hosted sign-in link that Grok
 * CLI 2.x prints, or the x.ai device URL and code that older releases print.
 * Returns null for anything else. Never throws and never logs its input.
 */
export function parseGrokBrowserLoginPrompt(text: string): GrokBrowserLoginPrompt | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const device = parseGrokDeviceLoginPrompt(text);
  if (device) return device;
  const clean = text.replace(ANSI_CSI_RE, "");
  for (const match of clean.matchAll(URL_TOKEN_RE)) {
    const url = parseCursorLoginUrl(match[0]);
    if (url) return { url };
  }
  return null;
}

/** True when `text` shows the sign-in method menu with the Grok option. */
export function isGrokSignInMenu(text: string): boolean {
  const clean = text.replace(ANSI_CSI_RE, "");
  return clean.includes(MENU_TITLE) && clean.includes(GROK_OPTION);
}

/**
 * Runs `grok login` through `driver`. Chooses "Sign in with Grok" when the CLI
 * shows its sign-in method menu, surfaces the link once through `onPrompt`, and
 * waits for the CLI to finish. Always disposes the driver and returns only a
 * fixed, non-secret status.
 */
export async function runGrokBrowserLogin(
  driver: GrokBrowserLoginDriver,
  options: RunGrokBrowserLoginOptions,
): Promise<LoginRunnerResult> {
  const { onPrompt, timeoutMs, signal } = options;
  const log = options.log ?? (() => {});
  let promptSurfaced = false;
  let menuAnswered = false;
  let buffer = "";
  const onData = (chunk: string): void => {
    if (promptSurfaced) return;
    buffer += chunk;
    if (!menuAnswered && isGrokSignInMenu(buffer)) {
      menuAnswered = true;
      buffer = "";
      driver.write(ARROW_DOWN);
      driver.write(ENTER);
      return;
    }
    const prompt = parseGrokBrowserLoginPrompt(buffer);
    if (prompt) {
      promptSurfaced = true;
      buffer = "";
      onPrompt(prompt);
      return;
    }
    if (buffer.length > MAX_PARSE_BUFFER_CHARS) buffer = buffer.slice(buffer.length - MAX_PARSE_BUFFER_CHARS);
  };
  try {
    if (signal?.aborted) return { outcome: "cancelled", exitCode: null, promptSurfaced };
    const started = Promise.resolve().then(() => driver.start(GROK_BROWSER_LOGIN_COMMAND, onData));
    const raced = await raceLoginRunnerExit(started, timeoutMs, signal);
    if (raced.kind === "timeout") return { outcome: "timeout", exitCode: null, promptSurfaced };
    if (raced.kind === "cancelled") return { outcome: "cancelled", exitCode: null, promptSurfaced };
    if (raced.exitCode !== 0) {
      log("[paperclip] Grok sign-in ended with a non-zero exit code.");
      return { outcome: "failure", exitCode: raced.exitCode, promptSurfaced };
    }
    return { outcome: "success", exitCode: 0, promptSurfaced };
  } catch {
    throw new Error("Grok sign-in failed: the login command errored.");
  } finally {
    try {
      await driver.dispose();
    } catch {
      log("[paperclip] Grok sign-in: the dispose step errored.");
    }
  }
}
