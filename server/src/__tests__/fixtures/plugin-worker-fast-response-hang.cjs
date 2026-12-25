const readline = require("node:readline");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let workerConfig = {};
let companyConfigs = {};
let activeLookups = 0;
let activePrepares = 0;
const heldPrepares = [];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    workerConfig = message.params?.config ?? {};
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ok: true,
        supportedMethods: [
          "resolveFastResponseRuntime",
          "getTrialInferenceStatus",
          "resolveTrialInferenceCredentials",
          "markTrialInferenceExhausted",
          "notifyTrialAgentsMigrated",
          "prepareAiProviderRuntime",
          "environmentAcquireLease",
          "configChanged",
          "prepareIdleSleep",
          "releaseIdleSleep",
          "health",
        ],
      },
    });
    return;
  }

  if (method === "prepareIdleSleep") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ownerId: message.params.ownerId,
        expiresAt: message.params.expiresAt,
        backgroundWork: activeLookups > 0 || activePrepares > 0 ? "present" : "none",
      },
    });
    return;
  }

  if (method === "releaseIdleSleep") {
    if (message.id !== undefined) {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    }
    return;
  }

  if (method === "environmentAcquireLease") {
    if (workerConfig.hangAcquire) {
      // Intentionally omit reply to simulate a missing acquisition reply recovered by startup.
      return;
    }
    send({ jsonrpc: "2.0", id: message.id, result: { providerLeaseId: "lease-ok" } });
    return;
  }

  if (method === "resolveFastResponseRuntime") {
    activeLookups += 1;
    if (workerConfig.mode === "hang") {
      // Intentionally never reply to simulate a wedged plugin handler.
      return;
    }
    if (workerConfig.mode === "delay") {
      const delayMs = Number(workerConfig.delayMs ?? 100);
      setTimeout(() => {
        activeLookups = Math.max(0, activeLookups - 1);
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            baseUrl: "https://delayed.example.test/v1",
            apiKey: "delayed-key",
            model: "fast",
          },
        });
      }, delayMs);
      return;
    }
    activeLookups = Math.max(0, activeLookups - 1);
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        baseUrl: "https://ok.example.test/v1",
        apiKey: "ok-key",
        model: "fast",
      },
    });
    return;
  }

  if (
    method === "getTrialInferenceStatus" ||
    method === "resolveTrialInferenceCredentials" ||
    method === "markTrialInferenceExhausted" ||
    method === "notifyTrialAgentsMigrated"
  ) {
    activeLookups += 1;
    if (workerConfig.mode === "hang") {
      // Intentionally never reply to simulate a wedged trial inference plugin handler.
      return;
    }
    const result =
      method === "getTrialInferenceStatus"
        ? { enabled: true, exhausted: false, model: "openrouter/openai/gpt-6-luna" }
        : method === "resolveTrialInferenceCredentials"
          ? {
              baseUrl: "https://trial.example.test/v1",
              apiKey: "trial-ok-key",
              model: "openrouter/openai/gpt-6-luna",
            }
          : { acknowledged: true };
    activeLookups = Math.max(0, activeLookups - 1);
    send({ jsonrpc: "2.0", id: message.id, result });
    return;
  }

  if (method === "prepareAiProviderRuntime") {
    activePrepares += 1;
    const reply = () => {
      activePrepares = Math.max(0, activePrepares - 1);
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          baseUrl: "https://runtime.example.test/v1",
          apiKey: "runtime-key",
          model: message.params?.model ?? "runtime-model",
          leaseId: `lease-${message.id}`,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      });
    };
    if (workerConfig.holdPrepare) {
      heldPrepares.push(reply);
      return;
    }
    reply();
    return;
  }

  if (method === "configChanged") {
    const scopeKey = typeof message.params?.companyId === "string" ? message.params.companyId : "";
    const nextConfig = { ...(message.params?.config ?? {}) };
    const reply = () => {
      if (workerConfig.singleTenant) {
        const existingScopes = Object.keys(companyConfigs);
        if (existingScopes.length > 0 && !Object.prototype.hasOwnProperty.call(companyConfigs, scopeKey)) {
          const firstJson = JSON.stringify(companyConfigs[existingScopes[0]]);
          if (JSON.stringify(nextConfig) !== firstJson) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32006,
                message: "CROSS_TENANT_CONFIG",
              },
            });
            return;
          }
        }
      }
      companyConfigs[scopeKey] = nextConfig;
      workerConfig = { ...workerConfig, ...nextConfig };
      if (nextConfig.releasePrepare) {
        while (heldPrepares.length > 0) {
          heldPrepares.shift()();
        }
      }
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {},
      });
    };
    if (typeof nextConfig.replyDelayMs === "number" && nextConfig.replyDelayMs > 0) {
      setTimeout(reply, nextConfig.replyDelayMs);
      return;
    }
    reply();
    return;
  }

  if (method === "health") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { status: "ok", details: { activeLookups, activePrepares, companyConfigs } },
    });
    return;
  }

  if (method === "shutdown") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {},
    });
    setImmediate(() => process.exit(0));
    return;
  }

  if (message.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: -32601,
        message: `Unhandled method: ${method}`,
      },
    });
  }
});
