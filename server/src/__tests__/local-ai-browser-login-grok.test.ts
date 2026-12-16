import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLocalBrowserLogin, type LocalBrowserLoginState } from "../services/local-ai-browser-login.js";

const SIGN_IN_URL = "https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3DAbCdEfGhIjKlMnOpQrStUv%26uuid%3D3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e%26mode%3Dlogin&force_login=true";

// A stand-in for Grok CLI 2.x: it shows the sign-in method menu, waits for the
// Grok choice, prints the Cursor-hosted link, then writes auth.json and exits.
const FAKE_GROK = `#!/usr/bin/env python3
import os, sys, tty
tty.setraw(0)
out = lambda text: (sys.stdout.write(text), sys.stdout.flush())
out("Choose a sign-in method\\r\\n> Sign in with Cursor\\r\\n  Sign in with Grok\\r\\n")
seen = b""
while not seen.endswith(b"\\x1b[B\\r"):
    seen += os.read(0, 1)
out("Open this URL in a browser to sign in:\\r\\n  ${SIGN_IN_URL}\\r\\nWaiting for the sign-in to finish...\\r\\n")
with open(os.path.join(os.environ["GROK_HOME"], "auth.json"), "w") as f:
    f.write('{"api-key-issuer::00000000-0000-0000-0000-000000000000": {"key": "k", "refresh_token": "r", "xai": "%s"}}' % os.environ.get("XAI_API_KEY", ""))
`;

async function settled(state: LocalBrowserLoginState) {
  await vi.waitFor(() => expect(state.outcome).toBeDefined(), { timeout: 10_000, interval: 50 });
}

describe.skipIf(process.platform === "win32")("server-host Grok browser sign-in", () => {
  let dir: string;
  let previousPath: string | undefined;
  let previousKey: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "grok-browser-login-"));
    await writeFile(path.join(dir, "grok"), FAKE_GROK);
    await chmod(path.join(dir, "grok"), 0o755);
    previousPath = process.env.PATH;
    previousKey = process.env.XAI_API_KEY;
    process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
    process.env.XAI_API_KEY = "ambient-server-key";
  });
  afterEach(async () => {
    process.env.PATH = previousPath;
    if (previousKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  });

  it("chooses Sign in with Grok, shows the browser link, and signs in to the attempt's own home", async () => {
    const home = path.join(dir, "attempt");
    await mkdir(home);
    const state = startLocalBrowserLogin("xai", home);
    await settled(state);
    expect(state.error).toBeUndefined();
    expect(state.outcome).toBe("success");
    expect(state.authorizationUrl).toBe(SIGN_IN_URL);
    expect(state.code).toBeUndefined();
    const auth = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8"));
    expect(Object.values(auth)[0]).toMatchObject({ key: "k", refresh_token: "r", xai: "" });
  }, 15_000);

  it("explains a missing Grok CLI instead of showing a terminal command", async () => {
    process.env.PATH = path.join(dir, "empty");
    const state = startLocalBrowserLogin("xai", dir);
    await settled(state);
    expect(state.outcome).toBe("failure");
    expect(state.error).toMatch(/requires the Grok CLI/);
  });
});
