import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

const dns = vi.hoisted(() => ({ answers: [] as string[], asked: 0 }));
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = async (host: string, ...rest: unknown[]) => {
    if (!host.endsWith(".gateway.test")) return (real.lookup as (...args: unknown[]) => unknown)(host, ...rest);
    const address = dns.answers[Math.min(dns.asked, dns.answers.length - 1)]!;
    dns.asked += 1;
    return [{ address, family: 4 }];
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

const trusted = vi.hoisted(() => ({ ca: undefined as string | undefined }));
vi.mock("node:tls", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:tls")>();
  const connect = (options: import("node:tls").ConnectionOptions) => real.connect({ ...options, ca: trusted.ca });
  return { ...real, connect, default: { ...real, connect } };
});

const { requireServerAdapter } = await import("../adapters/registry.js");
const { execute: openClawExecute } = await import("@paperclipai/adapter-openclaw-gateway/server");
const { gatewayAdapterNetwork } = await import("../adapters/gateway-network.js");

type Adapter = "hermes_gateway" | "openclaw_gateway";
const servers: Server[] = [];

async function gateway(options: { redirectTo?: string; cutBody?: boolean; finishAfterPolls?: number; tls?: { key: string; cert: string } } = {}) {
  const seen = { connections: 0, paths: [] as string[], polls: 0 };
  const server = (options.tls ? createTlsServer.bind(null, options.tls) : createServer)((req: IncomingMessage, res: ServerResponse) => {
    seen.paths.push(`${req.method} ${req.url}`);
    if (options.redirectTo) return void res.writeHead(307, { location: `${options.redirectTo}${req.url}` }).end();
    if (options.cutBody) {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      return void res.write("{", () => res.destroy());
    }
    const run = { run_id: "run-1", status: "completed", output: "hello" };
    if (req.url?.endsWith("/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (options.finishAfterPolls) return void res.write(": open\n\n");
      return void res.end(`event: run.completed\ndata: ${JSON.stringify(run)}\n\n`);
    }
    if (req.method === "GET" && options.finishAfterPolls) {
      seen.polls += 1;
      if (seen.polls < options.finishAfterPolls) run.status = "running";
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.method === "POST" ? { run_id: "run-1", status: "started" } : run));
  });
  server.on("connection", () => { seen.connections += 1; });
  if (options.redirectTo) server.on("upgrade", (_req, socket) => {
    socket.end(`HTTP/1.1 307 Temporary Redirect\r\nLocation: ${options.redirectTo}\r\nConnection: close\r\n\r\n`);
  });
  else new WebSocketServer({ server }).on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }));
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as { id: string; method: string };
      const payload = frame.method === "connect" ? { type: "hello-ok", protocol: 4 }
        : { runId: "run-1", status: "ok", result: { payloads: [{ text: "hello" }] } };
      socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { seen, port: (server.address() as AddressInfo).port };
}

function config(type: Adapter, host: string, extra: Record<string, unknown> = {}) {
  return type === "hermes_gateway"
    ? { apiBaseUrl: `http://${host}`, apiKey: "key", timeoutSec: 5, dangerouslyAllowInsecureRemoteHttp: true, ...extra }
    : { url: `ws://${host}`, authToken: "token", timeoutSec: 5, ...extra };
}

function context(type: Adapter, adapterConfig: Record<string, unknown>) {
  const log: string[] = [];
  const ctx = {
    runId: "pc-run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Gateway", adapterType: type, adapterConfig },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: adapterConfig,
    context: { issueId: "issue-1", wakeReason: "manual" },
    onLog: async (_stream: string, text: string) => { log.push(text); },
    onMeta: async () => undefined,
  } as unknown as AdapterExecutionContext;
  return { ctx, log };
}

const execute = (type: Adapter, adapterConfig: Record<string, unknown>) =>
  requireServerAdapter(type).execute(context(type, adapterConfig).ctx);
const probe = (type: Adapter, adapterConfig: Record<string, unknown>) =>
  requireServerAdapter(type).testEnvironment({ companyId: "company-1", adapterType: type, config: adapterConfig });

beforeEach(() => {
  dns.answers = ["127.0.0.1"];
  dns.asked = 0;
  vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); }));
});

describe.each<Adapter>(["hermes_gateway", "openclaw_gateway"])("%s address rules", (type) => {
  describe("on a Cloud managed instance", () => {
    beforeEach(() => { vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test"); });

    it.each(["localhost", "127.0.0.1", "private.gateway.test"])("does not connect to %s", async (host) => {
      const { seen, port } = await gateway();
      const target = config(type, `${host}:${port}`);
      const result = await execute(type, target);
      expect(result.exitCode).toBe(1);
      expect(result.errorMessage).toContain("private or reserved network addresses");
      expect(result.errorMessage).not.toContain("MCP");
      expect(result.errorFamily ?? null).toBeNull();
      if (type === "hermes_gateway") expect(result.errorCode).toBe("hermes_gateway_api_base_url_invalid");
      const tested = await probe(type, target);
      expect(tested.status).toBe("fail");
      expect(tested.checks).toContainEqual(expect.objectContaining({
        code: `${type}_address_not_allowed`, level: "error", hint: expect.stringContaining("public address"),
      }));
      expect(JSON.stringify(tested.checks)).toContain("private or reserved network addresses");
      expect(seen.connections).toBe(0);
    });

    it("connects to a private origin that the operator allows", async () => {
      const { seen, port } = await gateway();
      vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `http://allowed.gateway.test:${port}`);
      const target = config(type, `allowed.gateway.test:${port}`);
      expect(await execute(type, target)).toMatchObject({ exitCode: 0 });
      expect((await probe(type, target)).checks.map((check) => check.code)).toContain(
        type === "hermes_gateway" ? "hermes_gateway_health_ok" : "openclaw_gateway_probe_ok");
      expect(seen.connections).toBeGreaterThan(1);
    });
  });

  it("still connects to this machine when self-hosted", async () => {
    const { port } = await gateway();
    const target = config(type, `localhost:${port}`);
    expect(await execute(type, target)).toMatchObject({ exitCode: 0 });
    expect((await probe(type, target)).checks.map((check) => check.code)).toContain(
      type === "hermes_gateway" ? "hermes_gateway_health_ok" : "openclaw_gateway_probe_ok");
  });
});

describe("a gateway that points elsewhere, on a Cloud managed instance", () => {
  beforeEach(() => { vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test"); });

  it.each<Adapter>(["hermes_gateway", "openclaw_gateway"])("%s does not follow a redirect", async (type) => {
    const inner = await gateway();
    const outer = await gateway({ redirectTo: `http://127.0.0.1:${inner.port}` });
    vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `http://127.0.0.1:${outer.port}`);
    const target = config(type, `127.0.0.1:${outer.port}`);
    expect((await execute(type, target)).exitCode).toBe(1);
    await probe(type, target);
    expect(outer.seen.connections).toBeGreaterThan(0);
    expect(inner.seen.connections).toBe(0);
  });

  it("checks the address again for the event stream and status requests of a Hermes run", async () => {
    const { seen, port } = await gateway();
    vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `http://moved.gateway.test:${port}`);
    dns.answers = ["127.0.0.1", "169.254.169.254"];
    const { ctx, log } = context("hermes_gateway", config("hermes_gateway", `moved.gateway.test:${port}`, { timeoutSec: 1, eventReconnectMs: 250 }));
    expect(await requireServerAdapter("hermes_gateway").execute(ctx)).toMatchObject({ exitCode: 1, timedOut: true });
    expect(seen.paths).toEqual(["POST /v1/runs"]);
    expect(dns.asked).toBeGreaterThan(3);
    expect(log.join("")).toContain("private or reserved network addresses");
  });

  it("reports a Hermes response that stops halfway as a lost connection", async () => {
    const { port } = await gateway({ cutBody: true });
    vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `http://allowed.gateway.test:${port}`);
    expect(await execute("hermes_gateway", config("hermes_gateway", `allowed.gateway.test:${port}`))).toMatchObject({
      exitCode: 1, resultJson: { connectionFailure: { operation: "create_run", reason: "connection_reset" } },
    });
  });

  it("retries an OpenClaw gateway that does not answer, as a timeout", async () => {
    const silent = createTcpServer();
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `https://allowed.gateway.test:${port}`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const url = `wss://allowed.gateway.test:${port}`;
      const opened = gatewayAdapterNetwork()!.openSocket(url, new AbortController().signal).catch((error: unknown) => error);
      const { ctx, log } = context("openclaw_gateway", { ...config("openclaw_gateway", ""), url, timeoutSec: 60 });
      let result: Awaited<ReturnType<typeof execute>> | undefined;
      void requireServerAdapter("openclaw_gateway").execute(ctx).then((value) => { result = value; });
      while (!result) {
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(await opened).toMatchObject({ code: "ETIMEDOUT", message: "The gateway did not respond in time" });
      expect(log.join("")).toContain("transient error, retry 1/");
      expect(result).toMatchObject({ exitCode: 1, timedOut: true, errorCode: "openclaw_gateway_timeout" });
    } finally {
      vi.useRealTimers();
      silent.close();
    }
  });

  it("polls a Hermes run on one checked connection, and notices the end on the next poll", async () => {
    const { seen, port } = await gateway({ finishAfterPolls: 5 });
    vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `http://allowed.gateway.test:${port}`);
    dns.answers = ["127.0.0.1", "127.0.0.1", "127.0.0.1", "169.254.169.254"];
    const started = Date.now();
    expect(await execute("hermes_gateway", config("hermes_gateway", `allowed.gateway.test:${port}`, { timeoutSec: 20, pollIntervalMs: 250 })))
      .toMatchObject({ exitCode: 0 });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(seen.polls).toBe(5);
    expect(seen.connections).toBe(3);
    expect(dns.asked).toBe(3);
  });

  it("closes the checked connection when the WebSocket cannot be created", async () => {
    const { port } = await gateway();
    vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `http://allowed.gateway.test:${port}`);
    const network = gatewayAdapterNetwork()!;
    let socket: Socket | undefined;
    const result = await openClawExecute(context("openclaw_gateway", config("openclaw_gateway", `allowed.gateway.test:${port}`, { headers: { "x-bad": "a\nb" } })).ctx, {
      ...network,
      openSocket: async (url, signal) => (socket = await network.openSocket(url, signal)),
    });
    expect(result.exitCode).toBe(1);
    expect(socket?.destroyed).toBe(true);
  });

  describe("over TLS", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gateway-tls-"));
    const certificate = (name: string, san: string) => {
      const [key, cert] = [path.join(dir, `${name}.key`), path.join(dir, `${name}.pem`)];
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key, "-out", cert,
        "-subj", `/CN=${name}`, "-addext", `subjectAltName=${san}`], { stdio: "ignore" });
      return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
    };
    const right = certificate("right", "DNS:secure.gateway.test");
    const otherName = certificate("other", "DNS:other.gateway.test");
    const addressOnly = certificate("address", "IP:127.0.0.1");
    rmSync(dir, { recursive: true });
    afterEach(() => { trusted.ca = undefined; });

    it.each([
      ["accepts a certificate for the host name", right, true, null],
      ["refuses a certificate for another host name", otherName, true, "does not match certificate's altnames"],
      ["refuses a certificate for the address only", addressOnly, true, "does not match certificate's altnames"],
      ["refuses a certificate that nobody trusts", right, false, "self-signed certificate"],
    ] as const)("%s", async (_name, tls, trust, error) => {
      const { seen, port } = await gateway({ tls });
      vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `https://secure.gateway.test:${port}`);
      trusted.ca = trust ? tls.cert : undefined;
      const result = await execute("openclaw_gateway", { ...config("openclaw_gateway", ""), url: `wss://secure.gateway.test:${port}` });
      expect(seen.connections).toBe(1);
      if (error) expect(result).toMatchObject({ exitCode: 1, errorMessage: expect.stringContaining(error) });
      else expect(result).toMatchObject({ exitCode: 0 });
    });

    it("reuses the checked connection for the polls of a Hermes run", async () => {
      const { seen, port } = await gateway({ tls: right, finishAfterPolls: 3 });
      vi.stubEnv("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST", `https://secure.gateway.test:${port}`);
      trusted.ca = right.cert;
      expect(await execute("hermes_gateway", { ...config("hermes_gateway", ""), apiBaseUrl: `https://secure.gateway.test:${port}`, pollIntervalMs: 250 }))
        .toMatchObject({ exitCode: 0 });
      expect(seen).toMatchObject({ polls: 3, connections: 3 });
    });
  });
});
