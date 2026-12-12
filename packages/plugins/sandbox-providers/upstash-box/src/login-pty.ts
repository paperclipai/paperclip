import { randomUUID } from "node:crypto";
import type { Box, ExecSessionHandle } from "@upstash/box";
import type {
  PluginLoginPtyCloseParams,
  PluginLoginPtyCloseResult,
  PluginLoginPtyInputParams,
  PluginLoginPtyOpenParams,
  PluginLoginPtyOpenResult,
  PluginLoginPtyStopParams,
} from "@paperclipai/plugin-sdk";

type LoginCommandKey = PluginLoginPtyOpenParams["loginCommandKey"];

/**
 * The fixed command for each login command key. Only the closed key from the
 * host selects a command; nothing else on the request reaches the shell.
 */
const LOGIN_COMMAND_BY_KEY: Readonly<Record<LoginCommandKey, string>> = {
  claude: "claude setup-token",
  codex: "codex login --device-auth",
  grok: "grok login --device-auth",
};

/** The host's session home: the fixed root, one slash and one UUID. */
const SESSION_HOME_PATTERN =
  /^\/tmp\/paperclip-adapter-login\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const LOGIN_PTY_COLS = 120;
export const LOGIN_PTY_ROWS = 30;
/** Inputs remembered per terminal, so a retried write is not typed twice. */
const MAX_REMEMBERED_INPUTS = 256;

export interface LoginPtyNotifier {
  output(hostRouteId: string, workerSessionId: string, chunk: string): void;
  exit(hostRouteId: string, workerSessionId: string, exitCode: number | null): void;
}

interface LoginPtyEntry {
  hostRouteId: string;
  workerSessionId: string;
  boxId: string;
  session: ExecSessionHandle;
  inputs: Set<string>;
}

function isLoginCommandKey(value: unknown): value is LoginCommandKey {
  return value === "claude" || value === "codex" || value === "grok";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The launch line. `exec` makes the command's exit code the terminal's exit code. */
export function loginLaunchLine(key: LoginCommandKey, sessionHome: string): string {
  const command = LOGIN_COMMAND_BY_KEY[key];
  if (key === "codex") return `exec env CODEX_HOME=${shellQuote(sessionHome)} ${command}`;
  if (key === "grok") return `exec env GROK_HOME=${shellQuote(sessionHome)} ${command}`;
  return `exec ${command}`;
}

/**
 * Live login terminals (`claude setup-token` and friends), each one a TTY
 * `exec.session` in the lease's box. Output and the exit go to the host as
 * notifications. Open and Close are keyed by the host's route ID, Input and
 * Stop by the worker session ID this registry mints.
 */
export class LoginPtyRegistry {
  private readonly byRoute = new Map<string, LoginPtyEntry>();
  private readonly bySession = new Map<string, LoginPtyEntry>();
  private readonly opening = new Set<string>();
  /** Routes the host closed while their open was still in flight. */
  private readonly closedWhileOpening = new Set<string>();

  constructor(private readonly notifier: () => LoginPtyNotifier) {}

  async open(box: Box, params: PluginLoginPtyOpenParams): Promise<PluginLoginPtyOpenResult> {
    if (!isLoginCommandKey(params.loginCommandKey)) throw new Error("The login command is not supported.");
    if (!SESSION_HOME_PATTERN.test(params.sessionHome)) throw new Error("The login session home is not valid.");
    if (this.byRoute.has(params.hostRouteId) || this.opening.has(params.hostRouteId)) {
      throw new Error("A login terminal is already open for this route.");
    }
    this.opening.add(params.hostRouteId);
    try {
      const home = await box.exec.command(`mkdir -p ${shellQuote(params.sessionHome)}`);
      if (home.exitCode !== 0) throw new Error("The login session home could not be created.");

      const workerSessionId = randomUUID();
      const hostRouteId = params.hostRouteId;
      const decoder = new TextDecoder("utf-8");
      const notifier = this.notifier();
      const session = await box.exec.session({
        cmd: loginLaunchLine(params.loginCommandKey, params.sessionHome),
        tty: true,
        cols: LOGIN_PTY_COLS,
        rows: LOGIN_PTY_ROWS,
        onStdout: (bytes) => {
          const chunk = decoder.decode(bytes, { stream: true });
          if (chunk) notifier.output(hostRouteId, workerSessionId, chunk);
        },
      });
      if (this.closedWhileOpening.delete(hostRouteId)) {
        // The host already took this route as closed; the late terminal must not run.
        session.close();
        throw new Error("The login terminal was closed while it was opening.");
      }
      const entry: LoginPtyEntry = { hostRouteId, workerSessionId, boxId: box.id, session, inputs: new Set() };
      this.byRoute.set(hostRouteId, entry);
      this.bySession.set(workerSessionId, entry);
      // The exit is sent once, after any output still held by the decoder.
      void session.wait().then(
        (code) => code,
        () => -1,
      ).then((code) => {
        const tail = decoder.decode();
        if (tail) notifier.output(hostRouteId, workerSessionId, tail);
        // -1: the connection ended without an exit code.
        notifier.exit(hostRouteId, workerSessionId, code === -1 ? null : code);
      });
      return { workerSessionId };
    } finally {
      this.opening.delete(params.hostRouteId);
      this.closedWhileOpening.delete(params.hostRouteId);
    }
  }

  async input(params: PluginLoginPtyInputParams): Promise<void> {
    const entry = this.bySession.get(params.workerSessionId);
    if (!entry) return;
    if (params.inputId) {
      if (entry.inputs.has(params.inputId)) return;
      entry.inputs.add(params.inputId);
      if (entry.inputs.size > MAX_REMEMBERED_INPUTS) entry.inputs.delete(entry.inputs.values().next().value!);
    }
    entry.session.write(params.data);
  }

  /** Ends the child. The entry stays so the exit notification still flows. */
  async stop(params: PluginLoginPtyStopParams): Promise<void> {
    const entry = this.bySession.get(params.workerSessionId);
    if (!entry) return;
    entry.session.kill("TERM");
  }

  /** Forgets the terminal and hangs up its session, which ends the process. Idempotent. */
  async close(params: PluginLoginPtyCloseParams): Promise<PluginLoginPtyCloseResult> {
    const entry = this.byRoute.get(params.hostRouteId);
    if (entry) this.forget(entry);
    else if (this.opening.has(params.hostRouteId)) this.closedWhileOpening.add(params.hostRouteId);
    return { hostRouteId: params.hostRouteId };
  }

  /** Closes every terminal in a box that is about to be deleted or paused. */
  closeOnBox(boxId: string): void {
    for (const entry of [...this.byRoute.values()]) if (entry.boxId === boxId) this.forget(entry);
  }

  closeAll(): void {
    for (const entry of [...this.byRoute.values()]) this.forget(entry);
  }

  get size(): number {
    return this.byRoute.size;
  }

  private forget(entry: LoginPtyEntry): void {
    this.byRoute.delete(entry.hostRouteId);
    this.bySession.delete(entry.workerSessionId);
    try {
      entry.session.close();
    } catch {
      // Already closed.
    }
  }
}
