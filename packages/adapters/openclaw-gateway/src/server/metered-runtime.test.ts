import type { AdapterExecutionContext, AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { execute } from "./execute.js";

const runtime = process.env.OPENCLAW_SMOKE_PACKAGE;
let child: ChildProcess | undefined;
let stateDirectory: string | undefined;
afterEach(async () => {
  if (!child?.pid) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { /* already stopped */ }
  await new Promise(resolve => setTimeout(resolve, 500));
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
  child = undefined;
  if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
  stateDirectory = undefined;
});

/** Opt-in real boundary proof. Uses only synthetic data and a loopback Vertex
 * fixture. No Google credentials, cloud requests or billable model calls. */
it.skipIf(!runtime || process.platform === "win32")("stops a real OpenClaw run from a live priced message receipt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openclaw-budget-"));
  stateDirectory = dir;
  let modelCalls = 0;
  const purposes: string[] = [];
  const provider = createServer((_req, res) => {
    modelCalls++;
    let body = "";
    _req.on("data", chunk => { body += chunk; });
    _req.on("end", () => { purposes.push(body.slice(0, 250)); });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ candidates: [{ content: { role: "model", parts: [
      { functionCall: { name: "exec", args: { command: "sleep 20", timeout: 25 } } },
    ] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 20,
      candidatesTokenCount: 10, thoughtsTokenCount: 5, totalTokenCount: 115 } }) + "\n\n");
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  const lease = createServer();
  await new Promise<void>(resolve => lease.listen(0, "127.0.0.1", resolve));
  const leaseAddress = lease.address();
  if (!leaseAddress || typeof leaseAddress === "string") throw new Error("No gateway port");
  const gatewayPort = leaseAddress.port;
  await new Promise<void>(resolve => lease.close(() => resolve()));
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const config = {
    gateway: { mode: "local", bind: "loopback", port: gatewayPort, auth: { mode: "none" },
      controlUi: { enabled: false, sessionObserver: false }, reload: { mode: "off" } },
    models: { catalogRefresh: { enabled: false }, providers: { "google-vertex": {
      api: "google-vertex", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${address.port}`, models: [],
    } } },
    agents: { defaults: { model: { primary: "google-vertex/gemini-3.8-flash", fallbacks: [] },
      utilityModel: "", workspace, skipBootstrap: true,
      sandbox: { mode: "off" } }, entries: { main: { name: "Synthetic runtime test" } } },
    tools: { profile: "coding", deny: ["sessions_spawn", "sessions_send"], exec: { mode: "full", host: "gateway" } },
    memory: { search: { enabled: false } }, cron: { enabled: false }, session: { notifyOnCreate: false },
    update: { checkOnStart: false, auto: { enabled: false } }, telemetry: { enabled: false },
  };
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(config));
  const env: NodeJS.ProcessEnv = { ...process.env, OPENCLAW_STATE_DIR: join(dir, "state"), OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_CONFIG_READONLY: "1", OPENCLAW_NO_AUTO_UPDATE: "1", OPENCLAW_DISABLE_BONJOUR: "1",
    GOOGLE_CLOUD_PROJECT: "synthetic-project", GOOGLE_CLOUD_LOCATION: "eu" };
  for (const key of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_API_KEY", "GEMINI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) delete env[key];
  const logs: string[] = [];
  child = spawn(process.execPath, [join(runtime!, "openclaw.mjs"), "gateway", "run"], { env, detached: true });
  child.stdout?.on("data", chunk => { logs.push(String(chunk)); });
  child.stderr?.on("data", chunk => { logs.push(String(chunk)); });
  try {
    // Bounded readiness wait for this active local fixture only. OpenClaw can
    // accept a socket before its startup sidecars admit agent work.
    const listening = () => new Promise<boolean>(resolve => {
      const socket = createConnection({ port: gatewayPort, host: "127.0.0.1" });
      const done = (ready: boolean) => { socket.destroy(); resolve(ready); };
      socket.once("connect", () => done(true)); socket.once("error", () => done(false));
      socket.setTimeout(200, () => done(false));
    });
    for (let i = 0; i < 160 && !await listening(); i++) {
      if (child.exitCode !== null) throw new Error(logs.join("").slice(-2000));
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
    const controller = new AbortController();
    const receipts: AdapterUsageCheckpoint[] = [];
    let stopConfirmed = false;
    const ctx = {
      runId: "synthetic-budget-run", agent: { id: "synthetic-agent", companyId: "synthetic-company", name: "Test", adapterType: "openclaw_gateway", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { url: `ws://127.0.0.1:${gatewayPort}`, disableDeviceAuth: true, autoPairOnFirstConnect: false,
        agentId: "main", sessionKeyStrategy: "run", timeoutSec: 60, waitTimeoutMs: 60000,
        payloadTemplate: { message: "Synthetic test. Execute one sleep command. Do not call any service." },
        vertexBilling: { model: "gemini-3.8-flash", location: "eu", rateCards: [{ version: "fixture",
          validFrom: "2026-01-01T00:00:00Z", validUntil: "2030-01-01T00:00:00Z",
          inputUsdPerMillion: "0.825", cachedInputUsdPerMillion: "0.0825", outputUsdPerMillion: "4.125", evidence: "Synthetic local fixture" }] } },
      context: {}, signal: controller.signal, onLog: async () => {}, onCancellationReady: async () => {},
      onProviderStopped: async () => { stopConfirmed = true; },
      onUsage: async (r: AdapterUsageCheckpoint) => {
        receipts.push(r);
        if (Number(r.costUsdExact) >= 0.0001) controller.abort(new Error("Synthetic host budget stop"));
      },
    } satisfies AdapterExecutionContext;
    const result = await execute(ctx);
    expect(receipts.some(r => r.complete === false && r.costUsdExact === "0.000129525" && r.billingType === "api")).toBe(true);
    expect(stopConfirmed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBe("SIGTERM");
    expect(result.costUsdExact).toBe("0.000129525");
    expect(result.usageComplete).toBe(true);
    expect(result.errorCode).toBe("openclaw_gateway_cancelled");
    const callsAtStop = modelCalls;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(modelCalls, JSON.stringify(purposes)).toBe(callsAtStop);
    expect(modelCalls).toBe(1);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    // The test supervisor stops the gateway before removing its state.
    if (child?.pid) try { process.kill(-child.pid, "SIGTERM"); } catch { /* stopped */ }
  }
}, 90_000);
