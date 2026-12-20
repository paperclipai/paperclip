const readline = require("node:readline");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let workerConfig = {};
let activeLookups = 0;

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
        backgroundWork: activeLookups > 0 ? "present" : "none",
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

  if (method === "health") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { status: "ok", details: { activeLookups } },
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
