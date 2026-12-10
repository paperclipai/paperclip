import { describe, expect, it } from "vitest";
import {
  isGrokSignInMenu,
  parseGrokBrowserLoginPrompt,
  runGrokBrowserLogin,
  type GrokBrowserLoginDriver,
} from "./browser-login.js";

const CHALLENGE = "zVjLJYFDp0ecbKXgk1ZMf9KxTzW786v05j5ctEDvNTM";
const UUID = "f9c4f8ac-2db4-4736-b947-93f1ea6aa552";

const MENU =
  "\x1b[?25l\x1b[1G\x1b[J\x1b[38;5;8mChoose a sign-in method\x1b[39m\r\n" +
  "▶ \x1b[1mSign in with Cursor\x1b[0m\r\n  Sign in with Grok\r\n\r\n" +
  "\x1b[38;5;8mSelect ↑/↓ | Continue Enter | Cancel Esc\x1b[39m\r\n";

const GROK_ROUTE_URL =
  "https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3D" + CHALLENGE +
  "%26uuid%3D" + UUID + "%26mode%3Dlogin%26redirectTarget%3Dcli%26surface%3Dgrok-build%26unified_login%3D1%26signInStarted%3D1&force_login=true";

const LINK_OUTPUT =
  "\x1b[5F\x1b[J✓ Sign in with Grok\r\n\x1b[?25hOpen this URL in a browser to sign in:\r\n\r\n  " +
  GROK_ROUTE_URL +
  "\r\n\r\nThis sign-in goes through Cursor, so some pages may say Cursor.\r\n\r\nWaiting for the sign-in to finish...\r\n";

describe("parseGrokBrowserLoginPrompt", () => {
  it("reads the Cursor-hosted sign-in link that Grok CLI 2.x prints", () => {
    expect(parseGrokBrowserLoginPrompt(LINK_OUTPUT)).toEqual({ url: GROK_ROUTE_URL });
  });

  it("reads the direct deep-control link", () => {
    const url = `https://cursor.com/loginDeepControl?challenge=${CHALLENGE}&uuid=${UUID}&mode=login&redirectTarget=cli&surface=grok-build`;
    expect(parseGrokBrowserLoginPrompt(`Open this URL in a browser to sign in:\r\n\r\n  ${url}\r\n`)).toEqual({ url });
  });

  it("still reads the x.ai device URL and code from older releases", () => {
    const output = "\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n\nConfirm this code in your browser:\n\n  ABCD-1234\n";
    expect(parseGrokBrowserLoginPrompt(output)).toEqual({ url: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234", code: "ABCD-1234" });
  });

  it.each([
    ["another host", GROK_ROUTE_URL.replace("https://cursor.com", "https://cursor.com.evil.test")],
    ["plain http", GROK_ROUTE_URL.replace("https://", "http://")],
    ["a fragment", `${GROK_ROUTE_URL}#x`],
    ["credentials", GROK_ROUTE_URL.replace("https://", "https://user:pass@")],
    ["an absolute redirect", GROK_ROUTE_URL.replace("redirect_uri=%2F", "redirect_uri=https%3A%2F%2Fevil.test%2F")],
    ["a missing challenge", GROK_ROUTE_URL.replace(`challenge%3D${CHALLENGE}`, "challenge%3D")],
    ["a malformed uuid", GROK_ROUTE_URL.replace(UUID, "not-a-uuid")],
    ["another path", `https://cursor.com/settings?challenge=${CHALLENGE}&uuid=${UUID}`],
  ])("rejects a link with %s", (_label, url) => {
    expect(parseGrokBrowserLoginPrompt(`Open this URL in a browser to sign in:\r\n\r\n  ${url}\r\n`)).toBeNull();
  });

  it("returns null for the menu alone", () => {
    expect(parseGrokBrowserLoginPrompt(MENU)).toBeNull();
  });
});

function fakeDriver(chunks: string[], exitCode = 0) {
  const writes: string[] = [];
  let disposed = 0;
  let emit: ((chunk: string) => void) | undefined;
  let finish: ((value: { exitCode: number | null }) => void) | undefined;
  const driver: GrokBrowserLoginDriver = {
    start(_command, onData) {
      emit = onData;
      emit(chunks[0]!);
      return new Promise((resolve) => { finish = resolve; });
    },
    write(input) {
      writes.push(input);
      if (input === "\r") for (const chunk of chunks.slice(1)) emit?.(chunk);
    },
    async dispose() { disposed += 1; },
  };
  return { driver, writes, disposed: () => disposed, finish: () => finish?.({ exitCode }) };
}

describe("runGrokBrowserLogin", () => {
  it("chooses Sign in with Grok, surfaces the link, and succeeds when the CLI finishes", async () => {
    const fake = fakeDriver([MENU, LINK_OUTPUT]);
    const prompts: unknown[] = [];
    const run = runGrokBrowserLogin(fake.driver, { timeoutMs: 5_000, onPrompt: (prompt) => prompts.push(prompt) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.writes).toEqual(["\x1b[B", "\r"]);
    expect(prompts).toEqual([{ url: GROK_ROUTE_URL }]);
    fake.finish();
    await expect(run).resolves.toEqual({ outcome: "success", exitCode: 0, promptSurfaced: true });
    expect(fake.disposed()).toBe(1);
  });

  it("waits for the whole link when the output splits it across chunks", async () => {
    const splitAt = LINK_OUTPUT.indexOf("%26mode%3Dlog") + "%26mode%3Dlog".length;
    const fake = fakeDriver([MENU, LINK_OUTPUT.slice(0, splitAt), LINK_OUTPUT.slice(splitAt)]);
    const prompts: unknown[] = [];
    const run = runGrokBrowserLogin(fake.driver, { timeoutMs: 5_000, onPrompt: (prompt) => prompts.push(prompt) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prompts).toEqual([{ url: GROK_ROUTE_URL }]);
    fake.finish();
    await expect(run).resolves.toMatchObject({ outcome: "success", promptSurfaced: true });
  });

  it("reports failure when the CLI exits with an error", async () => {
    const fake = fakeDriver([MENU, LINK_OUTPUT], 1);
    const run = runGrokBrowserLogin(fake.driver, { timeoutMs: 5_000, onPrompt: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fake.finish();
    await expect(run).resolves.toMatchObject({ outcome: "failure", exitCode: 1 });
  });

  it("stops when cancelled", async () => {
    const fake = fakeDriver([MENU, LINK_OUTPUT]);
    const controller = new AbortController();
    const run = runGrokBrowserLogin(fake.driver, { timeoutMs: 5_000, signal: controller.signal, onPrompt: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(run).resolves.toMatchObject({ outcome: "cancelled" });
    expect(fake.disposed()).toBe(1);
  });
});

describe("isGrokSignInMenu", () => {
  it("detects the sign-in method menu", () => {
    expect(isGrokSignInMenu(MENU)).toBe(true);
    expect(isGrokSignInMenu(LINK_OUTPUT)).toBe(false);
  });
});
