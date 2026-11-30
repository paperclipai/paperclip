import { describe, expect, it, vi } from "vitest";
import { SETUP_TOKEN_PROMPT } from "./setup-token-parse.js";
import {
  CLAUDE_SETUP_TOKEN_COMMAND,
  CLAUDE_SETUP_TOKEN_MAX_BUFFER_CHARS,
  CODE_SUBMISSION_TERMINATOR,
  runSetupTokenLogin,
  type SetupTokenPtyDriver,
} from "./setup-token-runner.js";

// A well-formed authorization URL. The query keys match the contract exactly.
// The values are synthetic; no real value is present.
const VALID_URL =
  "https://claude.com/cai/oauth/authorize?client_id=cid&code=abcdefgh&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&response_type=code&scope=user&state=0123456789abcdef";

// The rendered login output. The preamble line, the URL line, and the dedicated
// prompt line match the Phase 2 parser contract.
const PROMPT_OUTPUT = [
  "Welcome to Claude Code",
  "Opening browser to sign in…",
  "Browser didn't open? Use the url below to sign in (c to copy)",
  VALID_URL,
  "Paste code here if prompted >",
  "",
].join("\n");

// A synthetic browser code. No test log, result, error, or metadata field may
// contain this value.
const BROWSER_CODE = "SENTINEL-CODE-9182";

// A synthetic OAuth token, wrapped across two physical lines the way the
// terminal wraps a real token. No real token is present.
const TOKEN_FRAGMENT_A = "sk-ant-oat01-AAAABBBBCCCCDDDDEEEE1111";
const TOKEN_FRAGMENT_B = "2222FFFFGGGG_HHHH-IIII";
const FULL_TOKEN = `${TOKEN_FRAGMENT_A}${TOKEN_FRAGMENT_B}`;

// The rendered success screen. The anchor lines bracket the wrapped token, the
// same way the Phase 6a success record records them.
const SUCCESS_OUTPUT = [
  "✓ Long-lived authentication token created successfully!",
  "",
  "Your OAuth token (valid for 1 year):",
  "",
  TOKEN_FRAGMENT_A,
  TOKEN_FRAGMENT_B,
  "",
  "Store this token securely. You won't be able to see it again.",
  "",
].join("\n");

interface FakeDriverOptions {
  // The chunks the driver streams to the runner in order.
  chunks?: string[];
  // The exit code the driver returns at once. When absent, the driver waits for
  // the test to resolve the exit, or for the runner to time out or cancel.
  exitCode?: number;
  // An error the driver throws from start(), to model a stream failure.
  startError?: Error;
}

function createFakeDriver(options: FakeDriverOptions = {}) {
  const writes: string[] = [];
  let emit!: (chunk: string) => void;
  const stops = { count: 0 };
  const disposes = { count: 0 };
  let resolveExit: (exit: { exitCode: number | null }) => void = () => {};
  const exitPromise = new Promise<{ exitCode: number | null }>((resolve) => {
    resolveExit = resolve;
  });
  const driver: SetupTokenPtyDriver = {
    async start(_command, onData) {
      emit = onData;
      if (options.startError) throw options.startError;
      for (const chunk of options.chunks ?? []) {
        onData(chunk);
      }
      if (options.exitCode !== undefined) {
        return { exitCode: options.exitCode };
      }
      return exitPromise;
    },
    write(input) {
      writes.push(input);
    },
    stop() {
      stops.count += 1;
    },
    async dispose() {
      disposes.count += 1;
    },
  };
  return { driver, writes, stops, disposes, emit: (chunk: string) => emit(chunk), resolveExit: (code: number) => resolveExit({ exitCode: code }) };
}

// Lets the pending microtasks run, so the code-input routine writes to the PTY.
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("runSetupTokenLogin", () => {
  const browserCallbackChunks = [
    "Welcome to Claude Code\r\nFinishing sign-in…\r\n",
    "✔ Long-lived authentication token created\r\nYour OAuth token (valid for 1 year):\r\n",
    TOKEN_FRAGMENT_A, "\r\n", TOKEN_FRAGMENT_B,
    "\r\nStore this token securely. You won't be able to see it again.\r\n",
  ];

  it("accepts a local browser callback without a code only after a clean exit", async () => {
    const fake = createFakeDriver({ chunks: browserCallbackChunks });
    const onPrompt = vi.fn();
    const provideCode = vi.fn();
    const log = vi.fn();
    let matchesToken = false;
    const onCredential = vi.fn(async (bytes: Buffer) => { matchesToken = bytes.toString() === FULL_TOKEN; });
    const run = runSetupTokenLogin(fake.driver, {
      completionMode: "browser_callback" as const, onPrompt, provideCode, onCredential, log, timeoutMs: 1000,
    });
    expect(onCredential).not.toHaveBeenCalled();
    fake.resolveExit(0);
    const result = await run;
    expect(result).toMatchObject({ outcome: "success", promptSurfaced: false, codeSubmitted: false, credentialDelivered: true });
    expect(matchesToken).toBe(true);
    expect(onCredential).toHaveBeenCalledOnce();
    expect(onCredential.mock.calls[0][0].every(byte => byte === 0)).toBe(true);
    expect(onPrompt).not.toHaveBeenCalled();
    expect(provideCode).not.toHaveBeenCalled();
    expect(fake.writes).toEqual([]);
    expect(JSON.stringify([result, log.mock.calls])).not.toContain(TOKEN_FRAGMENT_A);
  });

  it.each([
    { name: "a redrawn success frame", trailing: SUCCESS_OUTPUT },
    { name: "more than one terminal buffer of trailing output", trailing: " ".repeat(CLAUDE_SETUP_TOKEN_MAX_BUFFER_CHARS + 1) },
  ])("preserves the manual local credential across $name", async ({ trailing }) => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT] });
    const onCredential = vi.fn(async (bytes: Buffer) => { expect(bytes.toString()).toBe(FULL_TOKEN); });
    const run = runSetupTokenLogin(fake.driver, {
      completionMode: "browser_callback", onPrompt: vi.fn(), provideCode: async () => BROWSER_CODE,
      onCredential, codeSubmitSettleMs: 0, timeoutMs: 1000,
    });
    await flush();
    expect(fake.writes).toEqual([BROWSER_CODE, CODE_SUBMISSION_TERMINATOR]);
    fake.emit(SUCCESS_OUTPUT);
    fake.emit(trailing);
    expect(onCredential).not.toHaveBeenCalled();
    fake.resolveExit(0);
    expect(await run).toMatchObject({ outcome: "success", codeSubmitted: true, credentialDelivered: true });
    expect(onCredential).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "default sandbox mode", completionMode: undefined, chunks: browserCallbackChunks, exitCode: 0 },
    { name: "code-required mode", completionMode: "submitted_code" as const, chunks: browserCallbackChunks, exitCode: 0 },
    { name: "incomplete record", completionMode: "browser_callback" as const, chunks: browserCallbackChunks.slice(0, -1), exitCode: 0 },
    { name: "duplicate records", completionMode: "browser_callback" as const, chunks: browserCallbackChunks.concat(browserCallbackChunks), exitCode: 0 },
    { name: "nonzero exit", completionMode: "browser_callback" as const, chunks: browserCallbackChunks, exitCode: 1 },
  ])("rejects promptless credentials for $name", async ({ completionMode, chunks, exitCode }) => {
    const fake = createFakeDriver({ chunks, exitCode });
    const onCredential = vi.fn();
    const result = await runSetupTokenLogin(fake.driver, {
      completionMode, onPrompt: vi.fn(), provideCode: vi.fn(), onCredential, timeoutMs: 1000,
    });
    expect(result.outcome).toBe("failure");
    expect(onCredential).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "browser_callback", chunks: [PROMPT_OUTPUT + SUCCESS_OUTPUT], outcome: "success" },
    { mode: "browser_callback", chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], outcome: "success" },
    { mode: "submitted_code", chunks: [PROMPT_OUTPUT + SUCCESS_OUTPUT], outcome: "failure" },
    { mode: "submitted_code", chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], outcome: "failure" },
  ] as const)("handles a displayed prompt without a submitted code ($mode, $outcome)", async ({ mode, chunks, outcome }) => {
    const fake = createFakeDriver({ chunks: [...chunks], exitCode: 0 });
    const onCredential = vi.fn();
    const result = await runSetupTokenLogin(fake.driver, {
      completionMode: mode, onPrompt: vi.fn(), onCredential, timeoutMs: 1000,
      provideCode: signal => new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true })),
    });
    expect(result).toMatchObject({ outcome, promptSurfaced: true, codeSubmitted: false });
    expect(onCredential).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(fake.writes).toEqual([]);
  });

  it.each([
    { name: "after submission", early: "", late: SUCCESS_OUTPUT, outcome: "success", submitted: true },
    { name: "before submission with a redraw", early: SUCCESS_OUTPUT, late: SUCCESS_OUTPUT, outcome: "failure", submitted: false },
    { name: "straddling submission", early: SUCCESS_OUTPUT.split(TOKEN_FRAGMENT_A)[0], late: SUCCESS_OUTPUT.slice(SUCCESS_OUTPUT.indexOf(TOKEN_FRAGMENT_A)), outcome: "failure", submitted: true },
  ])("binds a code-required credential by when its record arrived ($name)", async ({ early, late, outcome, submitted }) => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, early] });
    const onCredential = vi.fn();
    const run = runSetupTokenLogin(fake.driver, {
      completionMode: "submitted_code", onPrompt: vi.fn(), provideCode: async () => BROWSER_CODE,
      onCredential, codeSubmitSettleMs: 0, timeoutMs: 1000,
    });
    await flush();
    expect(fake.writes).toEqual(submitted ? [BROWSER_CODE, CODE_SUBMISSION_TERMINATOR] : []);
    fake.emit(late);
    fake.resolveExit(0);
    expect(await run).toMatchObject({ outcome, codeSubmitted: submitted });
    expect(onCredential).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
  });

  it.each([true, false])("requires the code terminator write to succeed (write succeeds = %s)", async writeSucceeds => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT] });
    fake.driver.write = input => {
      if (input !== CODE_SUBMISSION_TERMINATOR) return;
      fake.emit(SUCCESS_OUTPUT);
      if (!writeSucceeds) throw new Error("terminal unavailable");
    };
    const onCredential = vi.fn();
    const run = runSetupTokenLogin(fake.driver, {
      completionMode: "submitted_code", onPrompt: vi.fn(), provideCode: async () => BROWSER_CODE,
      onCredential, codeSubmitSettleMs: 0, timeoutMs: 1000,
    });
    await flush();
    fake.resolveExit(0);
    expect(await run).toMatchObject({ credentialDelivered: writeSucceeds, codeSubmitted: writeSucceeds });
    expect(onCredential).toHaveBeenCalledTimes(writeSucceeds ? 1 : 0);
  });

  it("drops a complete promptless record if the attempt is cancelled before exit", async () => {
    const fake = createFakeDriver({ chunks: browserCallbackChunks });
    const controller = new AbortController();
    const onCredential = vi.fn();
    const run = runSetupTokenLogin(fake.driver, {
      completionMode: "browser_callback" as const, onPrompt: vi.fn(), provideCode: vi.fn(),
      onCredential, signal: controller.signal, timeoutMs: 1000,
    });
    controller.abort();
    expect((await run).outcome).toBe("cancelled");
    expect(onCredential).not.toHaveBeenCalled();
  });

  it("reports a rejected OAuth code immediately even while the CLI waits for Enter to retry", async () => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT] });
    let stream!: (chunk: string) => void;
    const start = fake.driver.start.bind(fake.driver);
    fake.driver.start = (command, onData) => { stream = onData; return start(command, onData); };
    const write = fake.driver.write.bind(fake.driver);
    fake.driver.write = input => {
      write(input);
      if (input === CODE_SUBMISSION_TERMINATOR) {
        stream("\r\n\u001b[31mOAuth\u001b[1Cerr");
        stream(`or: Invalid code ${BROWSER_CODE}\u001b[0m\r\nPress Enter to retry\r\n`);
      }
    };
    const log = vi.fn();
    const onCredential = vi.fn();
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {}, provideCode: async () => BROWSER_CODE, onCredential,
      codeSubmitSettleMs: 0, timeoutMs: 1000, log,
    });
    expect(result).toMatchObject({ outcome: "failure", failureReason: "oauth_error", credentialDelivered: false });
    expect(onCredential).not.toHaveBeenCalled();
    expect(fake.stops.count).toBe(1);
    expect(JSON.stringify({ result, logs: log.mock.calls })).not.toContain(BROWSER_CODE);
  });

  it("reports a provider OAuth error while an authenticated caller is still waiting for a code", async () => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT] });
    const onCredential = vi.fn();
    const log = vi.fn();
    const run = runSetupTokenLogin(fake.driver, {
      completionMode: "submitted_code", timeoutMs: 100, onPrompt: vi.fn(), onCredential, log,
      provideCode: signal => new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true })),
    });
    fake.emit("\r\n\u001b[31mOAuth\u001b[1Cerr");
    fake.emit(`or: ${BROWSER_CODE}\u001b[0m\r\nPress Enter to retry\r\n`);
    const result = await run;
    expect(result).toMatchObject({ outcome: "failure", failureReason: "oauth_error", promptSurfaced: true,
      codeSubmitted: false, credentialDelivered: false });
    expect(fake.writes).toEqual([]);
    expect(fake.stops.count).toBe(1);
    expect(onCredential).not.toHaveBeenCalled();
    expect(JSON.stringify([result, log.mock.calls])).not.toContain(BROWSER_CODE);
  });

  it("sends one login URL through onPrompt", async () => {
    // A success stream and a resolving sink, so the run reports success after the
    // runner delivers the credential.
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], exitCode: 0 });
    const onPrompt = vi.fn();
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt,
      provideCode: async () => BROWSER_CODE,
      onCredential: async () => {},
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("success");
    expect(result.promptSurfaced).toBe(true);
    expect(onPrompt).toHaveBeenCalledTimes(1);
    expect(onPrompt).toHaveBeenCalledWith({ url: VALID_URL, prompt: SETUP_TOKEN_PROMPT });
  });

  it("accepts one browser code and sends it to the prompt", async () => {
    // The stream carries the prompt and the success record. The runner submits the
    // code, then it delivers the credential and reports success after the sink.
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT] });
    const onPrompt = vi.fn();
    const provideCode = vi.fn(async () => BROWSER_CODE);
    const promise = runSetupTokenLogin(fake.driver, {
      onPrompt,
      provideCode,
      onCredential: async () => {},
      timeoutMs: 1000,
      codeSubmitSettleMs: 0,
    });
    await flush();
    // The runner writes the code once, only after it matches the prompt. It writes
    // the code and the terminator as two separate writes, so the terminator reads
    // as a distinct Return key against an Ink paste field.
    expect(provideCode).toHaveBeenCalledTimes(1);
    expect(fake.writes).toEqual([BROWSER_CODE, CODE_SUBMISSION_TERMINATOR]);
    fake.resolveExit(0);
    const result = await promise;
    expect(result.outcome).toBe("success");
    expect(result.codeSubmitted).toBe(true);
  });

  it("never writes the code before it matches the prompt", async () => {
    // The driver streams noise with no prompt, then exits. The runner must never
    // send the code, because it never matched the prompt.
    const fake = createFakeDriver({ chunks: ["unrelated output\n"], exitCode: 0 });
    const provideCode = vi.fn(async () => BROWSER_CODE);
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode,
      timeoutMs: 1000,
    });
    expect(result.promptSurfaced).toBe(false);
    expect(result.codeSubmitted).toBe(false);
    expect(provideCode).not.toHaveBeenCalled();
    expect(fake.writes).toEqual([]);
  });

  it("stops the process on a timeout", async () => {
    const fake = createFakeDriver();
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 20,
    });
    expect(result.outcome).toBe("timeout");
    expect(fake.stops.count).toBe(1);
    expect(fake.disposes.count).toBe(1);
  });

  it("logs one fixed line when the prompt is on screen but the parser does not bind it", async () => {
    const unrecognized = PROMPT_OUTPUT.replace(VALID_URL, `${VALID_URL}\nan unknown status line`);
    const fake = createFakeDriver({ chunks: [unrecognized, unrecognized] });
    const logs: string[] = [];
    const onPrompt = vi.fn();
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt,
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 20,
      log: (line) => {
        logs.push(line);
      },
    });
    expect(result.outcome).toBe("timeout");
    expect(onPrompt).not.toHaveBeenCalled();
    const unrecognizedLogs = logs.filter((line) => line.includes("did not recognize the sign-in screen"));
    expect(unrecognizedLogs).toHaveLength(1);
    expect(logs.join("\n")).not.toContain(VALID_URL);
    expect(logs.join("\n")).not.toContain("an unknown status line");
  });

  it("does not log the unrecognized-screen line before the prompt appears", async () => {
    const fake = createFakeDriver();
    const logs: string[] = [];
    await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 20,
      log: (line) => {
        logs.push(line);
      },
    });
    expect(logs.some((line) => line.includes("did not recognize the sign-in screen"))).toBe(false);
  });

  it("stops the process on a cancellation", async () => {
    const fake = createFakeDriver();
    const controller = new AbortController();
    const promise = runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 5000,
      signal: controller.signal,
    });
    controller.abort();
    const result = await promise;
    expect(result.outcome).toBe("cancelled");
    expect(fake.stops.count).toBe(1);
    expect(fake.disposes.count).toBe(1);
  });

  it("stops the process on a nonzero exit", async () => {
    const fake = createFakeDriver({ exitCode: 7 });
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("failure");
    expect(result.exitCode).toBe(7);
    expect(fake.stops.count).toBe(1);
    expect(fake.disposes.count).toBe(1);
  });

  it("keeps the code out of every log, result, and error field", async () => {
    const logs: string[] = [];
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT], exitCode: 0 });
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 1000,
      log: (line) => {
        logs.push(line);
      },
    });
    const haystack = `${logs.join("\n")}\n${JSON.stringify(result)}`;
    expect(haystack).not.toContain(BROWSER_CODE);
    expect(haystack).not.toContain(VALID_URL);
  });

  it("keeps the code out of the thrown error on a stream failure", async () => {
    const fake = createFakeDriver({
      startError: new Error(`stream failure with ${VALID_URL} ${BROWSER_CODE}`),
    });
    let caught: unknown;
    try {
      await runSetupTokenLogin(fake.driver, {
        onPrompt: () => {},
        provideCode: async () => BROWSER_CODE,
        timeoutMs: 1000,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).not.toContain(VALID_URL);
    expect(message).not.toContain(BROWSER_CODE);
    expect(fake.stops.count).toBe(1);
    expect(fake.disposes.count).toBe(1);
  });

  it("parses an early prompt inside one large chunk before truncation", async () => {
    // One chunk holds the prompt at its start and a large volume of output after
    // it. The chunk is larger than the retained-buffer limit. The runner parses
    // the whole chunk before it trims the retained window, so it still finds the
    // early prompt and never drops it.
    const trailingNoise = "unrelated output line\n".repeat(
      Math.ceil(CLAUDE_SETUP_TOKEN_MAX_BUFFER_CHARS / 10),
    );
    const fake = createFakeDriver({ chunks: [`${PROMPT_OUTPUT}${trailingNoise}`], exitCode: 0 });
    const onPrompt = vi.fn();
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt,
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 1000,
    });
    expect(result.promptSurfaced).toBe(true);
    expect(onPrompt).toHaveBeenCalledTimes(1);
    expect(onPrompt).toHaveBeenCalledWith({ url: VALID_URL, prompt: SETUP_TOKEN_PROMPT });
  });

  it("fails when a clean exit has no token block, even with a sink present", async () => {
    // The stream holds only the prompt, so the token parser binds nothing. The
    // runner treats a clean exit with no bound token as a failure. It never calls
    // the sink and never reports success.
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT], exitCode: 0 });
    const onCredential = vi.fn(async () => {});
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      onCredential,
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("failure");
    expect(onCredential).not.toHaveBeenCalled();
    expect(result.credentialDelivered).toBe(false);
    expect(result).not.toHaveProperty("token");
    expect(result).not.toHaveProperty("credential");
  });

  it("delivers the de-wrapped token once through onCredential and zeros it after", async () => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], exitCode: 0 });
    // The sink copies the token value, because the runner zeros the buffer after
    // the delivery. The test reads the copy for the value and the original for the
    // zeroing proof.
    let received: string | null = null;
    const onCredential = vi.fn(async (bytes: Buffer) => {
      received = bytes.toString("utf8");
    });
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      onCredential,
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("success");
    expect(result.credentialDelivered).toBe(true);
    expect(onCredential).toHaveBeenCalledTimes(1);
    expect(received).toBe(FULL_TOKEN);
    // The runner zeros the token bytes after a successful delivery.
    const bytes = onCredential.mock.calls[0][0] as Buffer;
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it("keeps the token out of every log, result, and error field", async () => {
    const logs: string[] = [];
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], exitCode: 0 });
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      onCredential: async () => {},
      timeoutMs: 1000,
      log: (line) => {
        logs.push(line);
      },
    });
    const haystack = `${logs.join("\n")}\n${JSON.stringify(result)}`;
    expect(haystack).not.toContain(FULL_TOKEN);
    expect(haystack).not.toContain(TOKEN_FRAGMENT_A);
    expect(result.credentialDelivered).toBe(true);
  });

  it("fails closed when no onCredential sink is present, even on a success stream", async () => {
    // The sink is mandatory for a successful run. With no sink the runner never
    // scans for the token and treats the clean exit as a failure, even when the
    // success block is present.
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], exitCode: 0 });
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("failure");
    expect(result.credentialDelivered).toBe(false);
  });

  it("fails and zeros the token when the sink throws synchronously", async () => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], exitCode: 0 });
    let seen: Buffer | null = null;
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      // A synchronous throw. The runner catches it, fails closed, and never
      // reports success.
      onCredential: (bytes) => {
        seen = bytes;
        throw new Error("synchronous sink failure");
      },
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("failure");
    expect(result.credentialDelivered).toBe(false);
    expect(seen).not.toBeNull();
    expect((seen as unknown as Buffer).every((byte) => byte === 0)).toBe(true);
  });

  it("fails and zeros the token when the sink rejects asynchronously", async () => {
    const fake = createFakeDriver({ chunks: [PROMPT_OUTPUT, SUCCESS_OUTPUT], exitCode: 0 });
    let seen: Buffer | null = null;
    const result = await runSetupTokenLogin(fake.driver, {
      onPrompt: () => {},
      provideCode: async () => BROWSER_CODE,
      // An asynchronous rejection. The runner does not swallow it: it maps the
      // rejection to a failure and never reports success.
      onCredential: async (bytes) => {
        seen = bytes;
        throw new Error("asynchronous sink failure");
      },
      timeoutMs: 1000,
    });
    expect(result.outcome).toBe("failure");
    expect(result.credentialDelivered).toBe(false);
    expect(seen).not.toBeNull();
    expect((seen as unknown as Buffer).every((byte) => byte === 0)).toBe(true);
  });

  it("exposes the fixed setup-token command", () => {
    expect(CLAUDE_SETUP_TOKEN_COMMAND).toBe("claude setup-token");
  });
});
