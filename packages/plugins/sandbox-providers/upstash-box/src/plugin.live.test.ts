import { randomBytes, randomUUID } from "node:crypto";
import { Box } from "@upstash/box";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import plugin from "./plugin.js";
import { CODEX_ACP_SHIM_PATH } from "./core.js";

const live = process.env.UPSTASH_BOX_LIVE_TEST === "1";
const hooks = plugin.definition;
const timings: Record<string, number> = {};
const params = {
  driverKey: "upstash-box",
  companyId: "upstash-box-plugin-smoke",
  environmentId: "upstash-box-plugin-smoke",
  config: { namePrefix: "paperclip-e2e", reuseLease: true, timeoutMs: 120_000 },
};
const ephemeral = { ...params, config: { ...params.config, reuseLease: false } };
const created = new Set<string>();

async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    timings[label] = Math.round(performance.now() - startedAt);
  }
}

async function acquire(input: typeof params = params) {
  const lease = await hooks.onEnvironmentAcquireLease!({ ...input, runId: `smoke-${randomUUID().slice(0, 8)}` });
  if (lease.providerLeaseId) created.add(lease.providerLeaseId);
  return lease;
}

async function cleanup(providerLeaseId: string | null | undefined) {
  if (!providerLeaseId) return;
  await hooks.onEnvironmentDestroyLease!({ ...params, providerLeaseId }).catch(() => undefined);
}

function run(lease: { providerLeaseId: string | null; metadata?: Record<string, unknown> }, script: string, extra: Record<string, unknown> = {}) {
  return hooks.onEnvironmentExecute!({ ...params, lease, command: "sh", args: ["-c", script], timeoutMs: 60_000, ...extra } as never);
}

const preexisting = new Set<string>();

describe.skipIf(!live)("Upstash Box sandbox provider (live)", () => {
  beforeAll(async () => {
    for (const box of await Box.list({ label: "paperclip" })) preexisting.add(box.id);
  });

  afterAll(async () => {
    for (const id of created) await cleanup(id);
    console.log("Upstash Box live timings (ms):", JSON.stringify(timings));
  });

  it("validates config and probes with a box it deletes afterwards", async () => {
    expect((await hooks.onEnvironmentValidateConfig!({ ...params, config: { size: "huge" } })).ok).toBe(false);
    const probe = await timed("probe", () => hooks.onEnvironmentProbe!(params));
    expect(probe.ok).toBe(true);
    const badKey = await hooks.onEnvironmentProbe!({ ...params, config: { ...params.config, apiKey: "box_invalid" } });
    expect(badKey.ok).toBe(false);
  }, 120_000);

  it("acquires a labelled box with its workspace", async () => {
    const lease = await timed("acquire", () => acquire());
    try {
      expect(lease.metadata?.remoteCwd).toBe("/workspace/home/paperclip");
      expect(lease.metadata?.workspaceRealpath).toBe("/workspace/home/paperclip");
      const box = await Box.get(lease.providerLeaseId!);
      const labels = await box.labels.list();
      expect(labels).toContain("paperclip");
      expect(labels.some((label) => /^pc-[0-9a-f]{12}$/.test(label))).toBe(true);
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 120_000);

  it("runs commands with stdin, env, quoting, exit codes, stderr and a 2 MiB round trip", async () => {
    const lease = await acquire(ephemeral);
    try {
      const io = await hooks.onEnvironmentExecute!({
        ...ephemeral, lease, command: "sh", args: ["-c", 'printf "%s|%s|" "$FOO" "$1"; cat; echo oops >&2; exit 3', "_", "it's"],
        env: { FOO: "a b" }, stdin: "IN", timeoutMs: 60_000,
      } as never);
      expect(io).toMatchObject({ exitCode: 3, timedOut: false, stdout: "a b|it's|IN" });
      expect(io.stderr).toContain("oops");

      const payload = randomBytes(2 * 1024 * 1024).toString("base64");
      const roundTrip = await timed("2MiB round trip", () => hooks.onEnvironmentExecute!({
        ...ephemeral, lease, command: "sh", args: ["-c", "cat > /tmp/blob && base64 -d /tmp/blob | wc -c && cat /tmp/blob"],
        stdin: payload, timeoutMs: 120_000,
      } as never));
      expect(roundTrip.exitCode).toBe(0);
      expect(roundTrip.stdout.startsWith("2097152\n")).toBe(true);
      expect(roundTrip.stdout.slice("2097152\n".length)).toBe(payload);
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 240_000);

  it("lets an adapter install its ACP server with npm install -g, as boxuser", async () => {
    const lease = await acquire(ephemeral);
    try {
      // The same install and probe the Claude adapter runs on a fresh sandbox.
      const install = await timed("npm install -g claude-agent-acp", () =>
        run(lease, "npm install -g @agentclientprotocol/claude-agent-acp@0.73.0", { timeoutMs: 120_000 }));
      expect(install.exitCode, install.stderr).toBe(0);
      const probe = await run(lease, "command -v claude-agent-acp");
      expect(probe).toMatchObject({ exitCode: 0, stdout: "/home/boxuser/.local/bin/claude-agent-acp\n" });
      // The adapter launches it through a login shell, from Paperclip's runner,
      // with a HOME of its own (so ~/.profile is not read).
      const launch = await run(lease, "HOME=/tmp/paperclip-managed-home exec sh -lc 'exec claude-agent-acp --version'");
      expect(launch, launch.stderr).toMatchObject({ exitCode: 0, stdout: "0.73.0\n" });

      // Its bundled Claude Code is too old for current models; the login shell
      // points it at the Box image's Claude Code instead, unless the agent set one.
      const exe = await run(lease, "HOME=/tmp/paperclip-managed-home exec sh -lc 'echo $CLAUDE_CODE_EXECUTABLE'");
      expect(exe.stdout).toBe("/opt/runner/bin/claude\n");
      const own = await run(lease, "HOME=/tmp/paperclip-managed-home CLAUDE_CODE_EXECUTABLE=/mine exec sh -lc 'echo $CLAUDE_CODE_EXECUTABLE'");
      expect(own.stdout).toBe("/mine\n");
      const probeScript = [
        'const { spawn, execSync } = require("node:child_process");',
        'const acp = spawn("sh", ["-lc", "exec claude-agent-acp"], { cwd: "/tmp", env: { ...process.env, HOME: "/tmp/paperclip-managed-home" }, stdio: ["pipe", "pipe", "ignore"] });',
        'const send = (m) => acp.stdin.write(JSON.stringify(m) + "\\n");',
        'send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });',
        'send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });',
        'const started = Date.now();',
        'const timer = setInterval(() => {',
        '  const found = execSync("ps -eo args").toString().split("\\n").find((l) => / --output-format stream-json/.test(l));',
        '  if (found || Date.now() - started > 30000) { console.log(found ? found.split(" ")[0] : "NO CLAUDE CODE PROCESS"); clearInterval(timer); acp.kill("SIGKILL"); process.exit(0); }',
        '}, 250);',
      ].join("\n");
      const spawned = await run(lease, "mkdir -p /tmp/paperclip-managed-home && cat > /tmp/acp-probe.js && node /tmp/acp-probe.js", { stdin: probeScript, timeoutMs: 60_000 });
      expect(spawned.stdout.trim(), spawned.stderr).toMatch(/^\/opt\/runner\//);
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 240_000);

  it("installs codex-acp on first use for the Codex adapter and points it at the image's Codex", async () => {
    const lease = await acquire(ephemeral);
    try {
      // What the Codex adapter's check sees: the placeholder, and CODEX_PATH.
      const found = await run(lease, "HOME=/tmp/pc-home exec sh -lc 'command -v codex-acp; echo CODEX_PATH=$CODEX_PATH'");
      expect(found.stdout).toBe(`${CODEX_ACP_SHIM_PATH}\nCODEX_PATH=/opt/runner/bin/codex\n`);
      // Launched the way the adapter launches it: ACP over stdin and stdout.
      const probeScript = [
        'const { spawn, execSync } = require("node:child_process");',
        'const acp = spawn("sh", ["-lc", "exec codex-acp"], { cwd: "/tmp", env: { ...process.env, HOME: "/tmp/pc-home" }, stdio: ["pipe", "pipe", "ignore"] });',
        'let out = "";',
        'acp.stdout.on("data", (b) => { out += b; });',
        'acp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\\n");',
        'const started = Date.now();',
        'const timer = setInterval(() => {',
        '  const replied = out.includes(\'"id":1\');',
        '  const codex = execSync("ps -eo args").toString().split("\\n").find((l) => /\\bapp-server\\b/.test(l)) || "";',
        '  if ((replied && codex) || Date.now() - started > 90000) {',
        '    console.log(JSON.stringify({ replied, first: out.split("\\n")[0].slice(0, 80), codex: codex.split(" ")[0] }));',
        '    clearInterval(timer); acp.kill("SIGKILL"); process.exit(0);',
        '  }',
        '}, 250);',
      ].join("\n");
      const launched = await timed("codex-acp first launch", () =>
        run(lease, "mkdir -p /tmp/pc-home && cat > /tmp/codex-probe.js && node /tmp/codex-probe.js", { stdin: probeScript, timeoutMs: 120_000 }));
      const result = JSON.parse(launched.stdout.trim().split("\n").pop()!);
      expect(result, launched.stderr).toMatchObject({ replied: true });
      expect(result.first).toMatch(/^\{"jsonrpc":"2.0","id":1,"result"/); // nothing from the install on stdout
      expect(result.codex).toMatch(/^\/opt\/runner\//);
      // The real one now comes first.
      const after = await run(lease, "HOME=/tmp/pc-home exec sh -lc 'command -v codex-acp'");
      expect(after.stdout).toBe("/home/boxuser/.local/bin/codex-acp\n");
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 300_000);

  it("releases a box whose leftover command would run for hours, after the drain window", async () => {
    const lease = await acquire(ephemeral);
    try {
      // Like an ACP wrapper whose shutdown was lost: the host released without cancelActiveWork.
      const leftover = run(lease, "sleep 3600", { timeoutMs: 4 * 60 * 60_000 });
      leftover.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const startedAt = Date.now();
      const receipt = await timed("release with a leftover command", () =>
        hooks.onEnvironmentReleaseLease!({ ...ephemeral, providerLeaseId: lease.providerLeaseId! } as never));
      const tookMs = Date.now() - startedAt;
      expect(receipt).toMatchObject({ state: "destroyed" });
      expect(tookMs).toBeGreaterThanOrEqual(9_000);
      expect(tookMs).toBeLessThan(60_000);
      await expect(leftover).rejects.toThrow("was released while the command was running");
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 180_000);

  it("ends the whole tree on a deadline, including a child that ignores SIGTERM", async () => {
    const lease = await acquire(ephemeral);
    try {
      const result = await timed("deadline", () => run(lease, 'sleep 600 & (trap "" TERM; exec sleep 601) & wait', { commandTimeoutMs: 3_000 }));
      expect(result).toMatchObject({ timedOut: true, exitCode: null });
      const survivors = await run(lease, "ps -C sleep -o args= | grep -cE '^sleep 60[01]$' || true");
      expect(survivors.stdout.trim()).toBe("0");
      // A normal exit leaves background processes alone (Paperclip's bridge relies on it).
      expect(await run(lease, "nohup sleep 602 >/dev/null 2>&1 < /dev/null &")).toMatchObject({ exitCode: 0 });
      const kept = await run(lease, "ps -C sleep -o args= | grep -cE '^sleep 602$' || true");
      expect(kept.stdout.trim()).toBe("1");
      for (const code of [124, 137]) {
        expect(await run(lease, `exit ${code}`)).toMatchObject({ exitCode: code, timedOut: false });
      }
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 180_000);

  it("pauses and resumes with files kept, stops and retains, and inspects each state", async () => {
    const lease = await acquire();
    const id = lease.providerLeaseId!;
    try {
      await run(lease, "echo kept > note.txt", { cwd: lease.metadata?.remoteCwd });
      expect(await timed("release (pause)", () => hooks.onEnvironmentReleaseLease!({ ...params, providerLeaseId: id }))).toEqual({ providerLeaseId: id, state: "stopped" });
      expect((await hooks.onEnvironmentInspectLease!({ ...params, providerLeaseId: id })).state).toBe("stopped");
      // A command on the stopped lease is refused and does not wake the box.
      await expect(run(lease, "echo late")).rejects.toThrow(`Upstash Box ${id} was stopped`);
      expect((await hooks.onEnvironmentInspectLease!({ ...params, providerLeaseId: id })).state).toBe("stopped");
      const resumed = await timed("resume", () => hooks.onEnvironmentResumeLease!({ ...params, providerLeaseId: id, leaseMetadata: lease.metadata }));
      expect(resumed.providerLeaseId).toBe(id);
      expect((await hooks.onEnvironmentInspectLease!({ ...params, providerLeaseId: id })).state).toBe("active");
      expect((await run(resumed, "cat note.txt", { cwd: resumed.metadata?.remoteCwd })).stdout.trim()).toBe("kept");
      expect(await hooks.onEnvironmentReleaseLease!({ ...params, providerLeaseId: id, resourceDisposition: "stop_and_retain" })).toEqual({ providerLeaseId: id, state: "stopped" });
    } finally {
      await cleanup(id);
    }
  }, 240_000);

  it("hosts the Claude login on a terminal in a box that expires before the deadline", async () => {
    const output: string[] = [];
    const exits: Array<number | null> = [];
    const noop = () => {};
    await hooks.setup!({
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      execution: { log: noop },
      loginPty: { output: (_route: string, _session: string, chunk: string) => output.push(chunk), exit: (_r: string, _s: string, code: number | null) => exits.push(code) },
    } as never);
    const requested = new Date(Date.now() + 15 * 60_000).toISOString();
    const lease = await timed("acquire (login box)", () => acquire({ ...params, requestedExpiresAt: requested } as typeof params));
    const id = lease.providerLeaseId!;
    try {
      expect(Date.parse(lease.expiresAt!)).toBeLessThanOrEqual(Date.parse(requested));
      expect(Date.parse(lease.expiresAt!)).toBeGreaterThan(Date.now() + 14 * 60_000);
      const { workerSessionId } = await timed("login terminal open", () => hooks.onLoginPtyOpen!({
        hostRouteId: "live-route", driverKey: "upstash-box", companyId: params.companyId, environmentId: params.environmentId,
        providerLeaseId: id, loginCommandKey: "claude", sessionHome: `/tmp/paperclip-adapter-login/${randomUUID()}`,
      }));
      const startedAt = Date.now();
      while (!/https:\/\/\S+/.test(output.join("")) && Date.now() - startedAt < 45_000) await new Promise((r) => setTimeout(r, 500));
      timings["login URL shown"] = Date.now() - startedAt;
      expect(output.join("")).toMatch(/https:\/\/\S+/);
      await hooks.onLoginPtyStop!({ workerSessionId });
      const stoppedAt = Date.now();
      while (exits.length === 0 && Date.now() - stoppedAt < 15_000) await new Promise((r) => setTimeout(r, 250));
      expect(exits).toHaveLength(1);
      expect(await hooks.onLoginPtyClose!({ hostRouteId: "live-route" })).toEqual({ hostRouteId: "live-route" });
      // Reuse is on in this config; a login box is still deleted, never paused.
      expect(await hooks.onEnvironmentReleaseLease!({ ...params, providerLeaseId: id, leaseMetadata: lease.metadata })).toEqual({ providerLeaseId: id, state: "destroyed" });
      expect((await hooks.onEnvironmentInspectLease!({ ...params, providerLeaseId: id })).state).toBe("destroyed");
    } finally {
      await cleanup(id);
    }
  }, 180_000);

  it("captures a setup box as a template that new boxes start from, then deletes it", async () => {
    const session = await timed("setup start", () => hooks.onEnvironmentStartInteractiveSetup!({ ...ephemeral, sessionId: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
    const setupId = session.providerLeaseId!;
    created.add(setupId);
    let templateRef: string | null = null;
    try {
      expect(session.connectionPayload?.command).toBe(`ssh ${setupId}@us-east-1.box.upstash.com`);
      expect((await run({ providerLeaseId: setupId }, "echo from-template > /workspace/home/marker.txt")).exitCode).toBe(0);
      const template = await timed("template capture", () => hooks.onEnvironmentCaptureTemplate!({ ...ephemeral, providerLeaseId: setupId, templateLabel: "live smoke" }));
      templateRef = template.templateRef;
      expect(template.templateKind).toBe("snapshot");
      expect(await hooks.onEnvironmentCancelInteractiveSetup!({ ...ephemeral, providerLeaseId: setupId, reason: "promoted" })).toEqual({ status: "cancelled" });

      const fromTemplate = await timed("acquire (from template)", () => acquire({ ...ephemeral, config: { ...ephemeral.config, snapshot: templateRef! } } as typeof params));
      expect((await run(fromTemplate, "cat /workspace/home/marker.txt")).stdout.trim()).toBe("from-template");
      await cleanup(fromTemplate.providerLeaseId);
    } finally {
      await cleanup(setupId);
      if (templateRef) expect(await hooks.onEnvironmentDeleteTemplate!({ ...ephemeral, templateRef, templateKind: "snapshot" })).toEqual({ deleted: true });
    }
  }, 600_000);

  it("carries binary bytes both ways over a duplex channel", async () => {
    const received: Buffer[] = [];
    const exits: Array<[number | null, boolean | undefined]> = [];
    const noop = () => {};
    await hooks.setup!({
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      execution: { log: noop },
      loginPty: { output: noop, exit: noop },
      duplexChannel: {
        data: (_r: string, _s: string, chunk: Uint8Array) => received.push(Buffer.from(chunk)),
        exit: (_r: string, _s: string, code: number | null, transportClosed?: boolean) => exits.push([code, transportClosed]),
      },
    } as never);
    const lease = await acquire(ephemeral);
    const id = lease.providerLeaseId!;
    try {
      const { workerSessionId } = await hooks.onDuplexChannelOpen!({
        hostRouteId: "live-duplex", driverKey: "upstash-box", companyId: ephemeral.companyId, environmentId: ephemeral.environmentId,
        providerLeaseId: id, command: ["cat"],
      });
      const payload = randomBytes(64 * 1024);
      const startedAt = Date.now();
      for (let at = 0; at < payload.length; at += 8192) {
        await hooks.onDuplexChannelWrite!({ hostRouteId: "live-duplex", workerSessionId, data: payload.subarray(at, at + 8192).toString("base64") });
      }
      while (Buffer.concat(received).length < payload.length && Date.now() - startedAt < 30_000) await new Promise((r) => setTimeout(r, 100));
      timings["duplex 64 KiB echo"] = Date.now() - startedAt;
      expect(Buffer.concat(received).equals(payload)).toBe(true);
      await hooks.onDuplexChannelStop!({ hostRouteId: "live-duplex", workerSessionId });
      const stoppedAt = Date.now();
      while (exits.length === 0 && Date.now() - stoppedAt < 15_000) await new Promise((r) => setTimeout(r, 100));
      expect(exits).toHaveLength(1);
      expect(await hooks.onDuplexChannelClose!({ hostRouteId: "live-duplex" })).toMatchObject({ hostRouteId: "live-duplex" });
    } finally {
      await cleanup(id);
    }
  }, 180_000);

  it("hands out a runner ingress endpoint that reaches a WebSocket server in the box", async () => {
    const lease = await acquire(ephemeral);
    const id = lease.providerLeaseId!;
    try {
      // A minimal WebSocket server on runnerd's port that reports what reached it.
      const server = 'const h=require("http"),c=require("crypto");const s=h.createServer((q,r)=>r.end("x"));' +
        's.on("upgrade",(q,k)=>{const a=c.createHash("sha1").update(q.headers["sec-websocket-key"]+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");' +
        'k.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: "+a+"\\r\\n\\r\\n");' +
        'const m=Buffer.from(q.url+" auth="+(q.headers.authorization?"leaked":"stripped"));k.write(Buffer.concat([Buffer.from([0x81,m.length]),m]));});s.listen(43127,"0.0.0.0");';
      await run(lease, "cat > /tmp/ws.js", { stdin: server });
      const started = await run(lease, "(nohup node /tmp/ws.js >/tmp/ws.log 2>&1 &); sleep 2; cat /tmp/ws.log; node -e 'require(\"net\").connect(43127,\"127.0.0.1\").on(\"connect\",()=>{console.log(\"listening\");process.exit(0)})'");
      expect(started.stdout).toContain("listening");
      const path = `/api/runner/v1/connect/${randomUUID()}`;
      const endpoint = await timed("runner ingress endpoint", () => hooks.onEnvironmentRunnerIngressEndpoint!({ ...ephemeral, lease, port: 43127, path }));
      expect(endpoint.websocketUrl).toMatch(/^wss:\/\//);
      const { createRequire } = await import("node:module");
      const WebSocket = createRequire(import.meta.resolve("@upstash/box"))("ws");
      const connect = (headers: Record<string, string>) => new Promise<string>((resolve) => {
        const ws = new WebSocket(endpoint.websocketUrl, { headers });
        const timer = setTimeout(() => { ws.terminate(); resolve("timeout"); }, 20_000);
        ws.on("message", (message: Buffer) => { clearTimeout(timer); ws.close(); resolve(message.toString()); });
        ws.on("unexpected-response", (_req: unknown, res: { statusCode: number }) => { clearTimeout(timer); resolve(`http ${res.statusCode}`); });
        ws.on("error", (error: Error) => { clearTimeout(timer); resolve(`error ${error.message}`); });
      });
      const headers = Object.fromEntries(endpoint.secretHeaders.map((header) => [header.name, header.value]));
      expect(await connect(headers)).toBe(`${path} auth=stripped`);
      expect(await connect({})).toBe("http 401");
      const again = await hooks.onEnvironmentRunnerIngressEndpoint!({ ...ephemeral, lease, port: 43127, path });
      expect(again.secretHeaders).toEqual(endpoint.secretHeaders);
      expect(again.generation).toBe(endpoint.generation);
      expect(await connect(headers)).toBe(`${path} auth=stripped`);

      // A request to a public URL wakes a paused box, so a stop revokes the URL
      // first: the old endpoint is dead and the box stays paused.
      expect(await hooks.onEnvironmentStopLease!({ ...ephemeral, providerLeaseId: id })).toMatchObject({ state: "stopped" });
      expect(await connect(headers)).toBe("http 404");
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect((await hooks.onEnvironmentInspectLease!({ ...ephemeral, providerLeaseId: id })).state).toBe("stopped");
      // After a resume, the next endpoint is freshly minted.
      const resumed = await hooks.onEnvironmentResumeLease!({ ...ephemeral, providerLeaseId: id, leaseMetadata: lease.metadata });
      const fresh = await hooks.onEnvironmentRunnerIngressEndpoint!({ ...ephemeral, lease: resumed, port: 43127, path });
      expect(fresh.secretHeaders).not.toEqual(endpoint.secretHeaders);
    } finally {
      await cleanup(id);
    }
  }, 180_000);

  it("runs short commands as plain exec requests: exact output, stdin, and no leftover PID files", async () => {
    const lease = await acquire(ephemeral);
    const id = lease.providerLeaseId!;
    try {
      const started = performance.now();
      const result = await run(lease, "printf '\\000%s\\000' \"$PWD\"; cat; printf 'err' >&2; exit 7", { stdin: "piped\n", timeoutMs: 30_000, cwd: lease.metadata?.remoteCwd });
      timings["quick command"] = Math.round(performance.now() - started);
      expect(result).toMatchObject({ exitCode: 7, timedOut: false, stdout: `\u0000${lease.metadata?.remoteCwd}\u0000piped\n`, stderr: "err" });
      // The listing is a quick command too: only its own PID file is left.
      expect((await run(lease, "ls -A /tmp/paperclip-exec | wc -l", { timeoutMs: 30_000 })).stdout.trim()).toBe("1");
    } finally {
      await cleanup(id);
    }
  }, 120_000);

  it("stops a running short command right away when a stop cancels active work", async () => {
    const lease = await acquire(ephemeral);
    try {
      // Short enough for the plain exec path. The box's /bin/sh is dash, so this
      // checks that the cancel signal really reaches the process.
      const started = Date.now();
      const running = run(lease, "sleep 45", { timeoutMs: 60_000 });
      running.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const stopped = await timed("stop with a running quick command", () =>
        hooks.onEnvironmentStopLease!({ ...ephemeral, providerLeaseId: lease.providerLeaseId!, cancelActiveWork: true } as never));
      expect(stopped).toMatchObject({ state: "stopped" });
      await running.then(() => undefined, () => undefined);
      expect(Date.now() - started).toBeLessThan(25_000);
    } finally {
      await cleanup(lease.providerLeaseId);
    }
  }, 120_000);

  it("deletes on release without reuse, reports a destroyed box as expired, and leaves no boxes", async () => {
    const lease = await acquire(ephemeral);
    const id = lease.providerLeaseId!;
    expect(await timed("release (delete)", () => hooks.onEnvironmentReleaseLease!({ ...ephemeral, providerLeaseId: id }))).toEqual({ providerLeaseId: id, state: "destroyed" });
    expect(await hooks.onEnvironmentDestroyLease!({ ...ephemeral, providerLeaseId: id })).toEqual({ providerLeaseId: id, state: "destroyed" });
    expect((await hooks.onEnvironmentInspectLease!({ ...ephemeral, providerLeaseId: id })).state).toBe("destroyed");
    expect(await hooks.onEnvironmentResumeLease!({ ...ephemeral, providerLeaseId: id })).toEqual({ providerLeaseId: null, metadata: { expired: true } });

    for (const leftover of created) await cleanup(leftover);
    const remaining = (await Box.list({ label: "paperclip" })).filter((box) => created.has(box.id));
    expect(remaining).toEqual([]);
    // Probes and failed creations make boxes this file never sees by ID; none may outlive the suite.
    const unexpected = (await Box.list({ label: "paperclip" })).filter((box) => !preexisting.has(box.id));
    expect(unexpected.map((box) => `${box.id} ${box.name ?? ""} ${box.status}`)).toEqual([]);
  }, 180_000);
});
