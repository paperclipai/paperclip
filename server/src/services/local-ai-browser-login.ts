import { withoutServerEnvironmentMarker } from "@paperclipai/adapter-utils/remote-command-environment";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { runSetupTokenLogin } from "@paperclipai/adapter-claude-local/server";
import { resolveWindowsDeviceLoginExecutable, runDeviceLogin } from "@paperclipai/adapter-codex-local/server";
import { runGrokBrowserLogin } from "@paperclipai/adapter-grok-local/server";
import { ensureCommandResolvable, resolveCommandForLogs } from "@paperclipai/adapter-utils/server-utils";
import { resolveCodexCommand, startAntigravityBrowserLogin } from "../vendor/paperclip-runner/index.js";
import { logger } from "../middleware/logger.js";

export type LocalBrowserLoginState = {
  authorizationUrl?: string;
  code?: string;
  outcome?: "success" | "failure";
  error?: string;
  failureCode?: string;
  onFailure?: (errorCode: string) => void;
  submitCode?: (code: string) => void;
  submitRedirect?: (rawRedirectUrl: string) => Promise<void>;
  abort: () => void | Promise<void>;
};

// Python's pty module supplies a terminal on Unix. Windows Codex can
// use ordinary pipes for device login. Never log provider output.
const PYTHON_PTY_BRIDGE = String.raw`
import errno, os, pty, select, signal, sys
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
pid, master = pty.fork()
if pid == 0:
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
def stop(_signal, _frame):
    for kill in (os.killpg, os.kill):
        try: kill(pid, signal.SIGKILL)
        except ProcessLookupError: pass
    try: os.waitpid(pid, 0)
    except ChildProcessError: pass
    sys.exit(1)
signal.signal(signal.SIGTERM, stop)
signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
while True:
    readable, _, _ = select.select([master, 0], [], [])
    if 0 in readable:
        data = os.read(0, 4096)
        if data: os.write(master, data)
        else: stop(None, None)
    if master in readable:
        try: data = os.read(master, 4096)
        except OSError as error:
            if error.errno == errno.EIO: break
            raise
        if not data: break
        os.write(1, data)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

/** Run the same browser-code login used by sandbox connections on the local host. */
export function startLocalBrowserLogin(
  provider: "anthropic" | "openai" | "google" | "xai",
  home: string,
): LocalBrowserLoginState {
  if (provider === "google") {
    let googleState: LocalBrowserLoginState | undefined;
    googleState = startAntigravityBrowserLogin(home, {
      onFailure: (reason) => {
        if (reason !== "aborted") {
          const code = `antigravity_sign_in_${reason}`;
          logger.warn({ code: code.toUpperCase() }, "Google Antigravity sign-in failed");
          if (googleState) {
            googleState.failureCode = code;
            googleState.onFailure?.(code);
          }
        }
      },
    });
    return googleState;
  }
  const windows = process.platform === "win32";
  if (windows && provider !== "openai") {
    return {
      outcome: "failure",
      failureCode: "unsupported_platform",
      error: "Subscription browser sign-in is not supported on native Windows because it requires a Unix terminal. Run Paperclip in WSL, Docker, or on a Linux or macOS host, then start sign-in again.",
      abort: () => {},
    };
  }
  const controller = new AbortController();
  let exited: Promise<void> | undefined;
  const state: LocalBrowserLoginState = { abort: () => {
    controller.abort();
    const refused = new Promise<never>((_resolve, reject) => { child?.once("error", (error) => { if (child?.pid) reject(error); }); });
    child?.kill("SIGTERM");
    return exited && Promise.race([exited, refused]);
  } };
  const args = provider === "anthropic" ? ["setup-token"] : ["login", "--device-auth"];
  let child: ChildProcessWithoutNullStreams | null = null;
  const driver = {
    async start(_command: string, onData: (chunk: string) => void): Promise<{ exitCode: number | null }> {
      let executable = provider === "xai" ? "grok" : "claude";
      if (provider === "xai") {
        try {
          await ensureCommandResolvable("grok", home, process.env);
          executable = path.resolve(home, await resolveCommandForLogs("grok", home, process.env));
        } catch {
          state.error = "Grok browser sign-in requires the Grok CLI. Install Grok on this execution host and ensure grok is on Paperclip's PATH, then start sign-in again.";
          throw new Error("Browser login runtime unavailable");
        }
      }
      if (provider === "openai") {
        const legacyPlatform = !windows && !((process.platform === "linux" || process.platform === "darwin")
          && (process.arch === "x64" || process.arch === "arm64"));
        try {
          if (legacyPlatform) {
            await ensureCommandResolvable("codex", home, process.env);
            executable = path.resolve(home, await resolveCommandForLogs("codex", home, process.env));
          } else {
            executable = resolveCodexCommand();
            if (windows) executable = resolveWindowsDeviceLoginExecutable(executable);
          }
        } catch {
          if (windows) {
            state.error = "Codex browser sign-in requires codex.exe. Restore Paperclip's Codex package or install the native Codex CLI on PATH, then start sign-in again.";
          } else {
            state.error = legacyPlatform
              ? "Codex browser sign-in requires the Codex CLI on this platform. Install Codex on this execution host and ensure codex is on Paperclip's PATH, then start sign-in again."
              : "Codex browser sign-in requires an installed Codex CLI. Install Codex on this execution host or restore Paperclip's runtime dependencies, then start sign-in again.";
          }
          throw new Error("Browser login runtime unavailable");
        }
      }
      if (controller.signal.aborted) throw new Error("Local sign-in cancelled before launch");
      const env = { ...withoutServerEnvironmentMarker(process.env),
        ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
        OPENAI_API_KEY: "", CODEX_API_KEY: "", XAI_API_KEY: "",
        CLAUDE_CONFIG_DIR: provider === "anthropic" ? home : process.env.CLAUDE_CONFIG_DIR,
        CODEX_HOME: provider === "openai" ? home : process.env.CODEX_HOME,
        GROK_HOME: provider === "xai" ? home : process.env.GROK_HOME,
        BROWSER: "true",
      };
      return new Promise((resolve, reject) => {
        child = windows
          ? spawn(executable, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
          : spawn("python3", ["-u", "-c", PYTHON_PTY_BRIDGE, executable, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
        const running = child;
        exited = new Promise<void>((settled) => { running.once("close", () => settled()); });
        const forward = (bytes: Buffer) => onData(bytes.toString("utf8"));
        child.stdout.on("data", forward);
        // A PTY combines both streams. Codex can print the prompt to stderr.
        if (windows) child.stderr.on("data", forward);
        else child.stderr.resume();
        child.once("error", () => {
          state.error = windows
            ? "Could not start Codex on Windows. Check the Codex installation, then start sign-in again."
            : "Browser sign-in requires Python 3 and a working local terminal. Install Python 3 on this execution host, then start sign-in again.";
          reject(new Error("Browser login terminal unavailable"));
        });
        child.once("close", (exitCode) => resolve({ exitCode }));
      });
    },
    write(input: string) { child?.stdin.write(input); },
    stop() { child?.kill("SIGTERM"); },
    async dispose() { child?.kill("SIGTERM"); },
    async readFile(file: string) { const { readLocalAiCredentialFile } = await import("./local-ai-credential-file.js"); return Buffer.from(await readLocalAiCredentialFile(file)); },
  };
  if (provider === "anthropic") {
    let deliverCode: ((code: string) => void) | undefined;
    const codeReady = new Promise<string>((resolve) => { deliverCode = resolve; });
    state.submitCode = (code) => { deliverCode?.(code); deliverCode = undefined; };
    void runSetupTokenLogin(driver, {
      timeoutMs: 15 * 60_000, signal: controller.signal,
      onPrompt: (prompt) => { state.authorizationUrl = prompt.url; },
      provideCode: (signal) => new Promise<string>((resolve, reject) => {
        const abort = () => reject(new Error("Local sign-in cancelled"));
        if (signal.aborted) { abort(); return; }
        signal.addEventListener("abort", abort, { once: true });
        codeReady.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      }),
      onCredential: async (bytes) => {
        const file = await open(path.join(home, ".credentials.json"),
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try {
          await file.writeFile(JSON.stringify({ claudeAiOauth: { accessToken: bytes.toString("utf8") } }));
        } finally {
          await file.close();
        }
      },
    }).then((result) => {
      state.outcome = result.outcome === "success" ? "success" : "failure";
      if (result.failureReason === "code_state_mismatch") {
        state.error = "That code belongs to a different sign-in. Start sign-in again and paste the code from the new tab.";
      } else if (result.failureReason === "oauth_error") {
        state.error = "Claude could not finish sign-in. Start sign-in again and use the code from the new sign-in tab.";
      } else if (result.outcome === "timeout" && result.codeSubmitted) {
        state.error = "Claude did not confirm the code in time. Start sign-in again to get a new code.";
      }
      if (result.outcome !== "success" && result.outcome !== "cancelled" && !controller.signal.aborted) {
        const code = result.failureReason ?? (result.outcome === "timeout" ? "timeout" : "setup_token_failed");
        state.failureCode = code;
        state.onFailure?.(code);
      }
    })
      .catch(() => {
        state.outcome = "failure";
        if (!controller.signal.aborted) {
          state.failureCode = "setup_token_failed";
          state.onFailure?.("setup_token_failed");
        }
      });
  } else if (provider === "xai") {
    void runGrokBrowserLogin(driver, {
      timeoutMs: 15 * 60_000, signal: controller.signal,
      onPrompt: (prompt) => { state.authorizationUrl = prompt.url; state.code = prompt.code; },
    }).then((result) => {
      state.outcome = result.outcome === "success" ? "success" : "failure";
      if (result.outcome !== "success" && result.outcome !== "cancelled" && !controller.signal.aborted) {
        const code = result.outcome === "timeout" ? "timeout" : "local_login_failed";
        state.failureCode = code;
        state.onFailure?.(code);
      }
    })
      .catch(() => {
        state.outcome = "failure";
        if (!controller.signal.aborted) {
          state.failureCode = "local_login_failed";
          state.onFailure?.("local_login_failed");
        }
      });
  } else {
    void runDeviceLogin(driver, {
      timeoutMs: 15 * 60_000, signal: controller.signal,
      onPrompt: (prompt) => { state.authorizationUrl = prompt.url; state.code = prompt.code; },
    }).then((result) => {
      state.outcome = result.outcome === "success" ? "success" : "failure";
      if (result.outcome !== "success" && result.outcome !== "cancelled" && !controller.signal.aborted) {
        const code = result.outcome === "timeout" ? "timeout" : "device_login_failed";
        state.failureCode = code;
        state.onFailure?.(code);
      }
    })
      .catch(() => {
        state.outcome = "failure";
        if (!controller.signal.aborted) {
          state.failureCode = "device_login_failed";
          state.onFailure?.("device_login_failed");
        }
      });
  }
  return state;
}
