import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  definePlugin, runWorker, type AiProviderRuntimeRequest, type EnvSecretRefBinding, type PluginContext,
} from "@paperclipai/plugin-sdk";

const models = [
  { id: "spark-x2.6", label: "Spark-X2.6" },
  { id: "spark-x2.6-4b", label: "Spark-X2.6-4B" },
];
const endpoint = "https://maas-api.cn-huabei-1.xf-yun.com/v2/chat/completions";
const leaseMs = 60 * 60 * 1000;

async function chat(req: IncomingMessage, res: ServerResponse, model: string, key: string) {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return res.writeHead(400).end();
  }
  if (body?.model !== model) return res.writeHead(400).end();

  // Preserve explicit completion budgets, including small auxiliary calls.
  const { max_tokens, ...payload } = body;
  payload.max_completion_tokens ??= max_tokens ?? 8192;
  payload.thinking ??= { type: "disabled" };
  payload.temperature = 1;
  payload.top_p = 0.95;

  const abort = new AbortController();
  res.once("close", () => abort.abort());
  const upstream = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: abort.signal,
    redirect: "error",
  });
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
  });
  if (upstream.body) await pipeline(upstream.body, res);
  else res.end();
}

// Each authorized run gets its own loopback endpoint and disposable credential.
// The company secret stays in this worker, never in the harness environment.
const leases = new Map<string, { scope: AiProviderRuntimeRequest; close: () => void }>();
let ctx: PluginContext;

const plugin = definePlugin({
  multiCompanyConfig: true,
  async setup(context) { ctx = context; },

  async onGetAiProviderCatalog() {
    return { available: true, defaultModel: models[0].id, models };
  },

  async onPrepareAiProviderRuntime(scope) {
    const model = scope.model?.replace(/^paperclip\//, "") || models[0].id;
    if (scope.protocol !== "chat" || !models.some((entry) => entry.id === model)) {
      throw new Error("Select a supported SparkMaaS chat model.");
    }
    const leaseId = randomUUID();
    const token = randomUUID();
    const server = createServer();
    const expiresAt = new Date(Date.now() + leaseMs).toISOString();
    const timer = setTimeout(close, leaseMs);
    function close() {
      clearTimeout(timer);
      leases.delete(leaseId);
      server.close();
      server.closeAllConnections();
    }
    leases.set(leaseId, { scope, close });
    try {
      const config = await ctx.config.get(scope.companyId);
      const ref = config.apiKey as EnvSecretRefBinding | undefined;
      if (ref?.type !== "secret_ref" || !ref.secretId) throw new Error("Missing secret reference");
      const key = await ctx.secrets.resolve(ref, { companyId: scope.companyId, configPath: "apiKey" });
      if (!key.trim() || !leases.has(leaseId)) throw new Error("Unavailable lease");
      server.on("request", (req, res) => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401).end();
          return;
        }
        void chat(req, res, model, key).catch(() => {
          if (res.headersSent) res.destroy();
          else res.writeHead(502).end();
        });
      });
      const listening = once(server, "listening");
      server.listen(0, "127.0.0.1");
      await listening;
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No local endpoint");
      return {
        model, leaseId, apiKey: token, baseUrl: `http://127.0.0.1:${address.port}/v1`,
        expiresAt,
      };
    } catch {
      close();
      throw new Error("Could not prepare SparkMaaS. Check the company API key reference and local networking.");
    }
  },

  async onRevokeAiProviderRuntime(request) {
    for (const [id, { scope, close }] of leases) {
      if (request.companyId !== scope.companyId || request.connectionId !== scope.connectionId) continue;
      if (request.leaseId && request.leaseId !== id) continue;
      if (request.grantId && request.grantId !== scope.grantId) continue;
      if (request.agentId && request.agentId !== scope.agentId) continue;
      close();
    }
  },

  async onConfigChanged(_config, context) {
    for (const { scope, close } of leases.values()) {
      if (!context?.companyId || context.companyId === scope.companyId) close();
    }
  },

  async onShutdown() {
    for (const lease of leases.values()) lease.close();
  },
});

runWorker(plugin, import.meta.url);
export default plugin;
