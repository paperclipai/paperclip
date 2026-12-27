const readline = require("node:readline");

let nextRequestId = 1;
const pendingNested = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function callHost(method, params, invocationId) {
  return new Promise((resolve, reject) => {
    const id = `nested-${nextRequestId++}`;
    pendingNested.set(id, { resolve, reject });
    const request = {
      jsonrpc: "2.0",
      id,
      method,
      params,
      ...(invocationId ? { paperclipInvocationId: invocationId } : {}),
    };
    send(request);
  });
}

async function handleInspectionRequest(message) {
  const method = message.method;
  const params = message.params || {};
  const invocationId = message.paperclipInvocation && message.paperclipInvocation.id;

  try {
    if (method === "authorizeInspectionRead") {
      const crossCompany = params.headers && params.headers["x-test-cross-company"];
      const config = await callHost(
        "config.get",
        crossCompany ? { companyId: crossCompany } : {},
        invocationId,
      );
      const companyId = params.query && params.query.companyId;
      const state = companyId
        ? await callHost(
            "state.get",
            {
              scopeKind: "company",
              scopeId: crossCompany || companyId,
              stateKey: "inspection-policy",
            },
            invocationId,
          )
        : null;
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          allowed: Boolean(config && config.allowInspection === true),
          scopedCompanyId: companyId ?? null,
          audit: {
            grantId: state && typeof state.grantId === "string" ? state.grantId : "no-state",
          },
        },
      });
      return;
    }

    if (method === "authorizeInspectionLiveness") {
      const crossCompany = params.headers && params.headers["x-test-cross-company"];
      const config = await callHost(
        "config.get",
        crossCompany ? { companyId: crossCompany } : {},
        invocationId,
      );
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          allowed: Boolean(config && config.allowLiveness === true),
        },
      });
      return;
    }

    if (method === "formatInspectionResponse") {
      const crossCompany =
        params.result && typeof params.result === "object" && params.result.crossCompanyId;
      const config = await callHost(
        "config.get",
        crossCompany ? { companyId: crossCompany } : {},
        invocationId,
      );
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          contentType: "application/json",
          body: {
            formattedBy: (config && config.formatterTag) || "default",
            data: params.result,
          },
        },
      });
      return;
    }
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: typeof err.code === "number" ? err.code : -32002,
        message: err.message || "Inspection worker error",
      },
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);

  if (message.id && pendingNested.has(message.id)) {
    const entry = pendingNested.get(message.id);
    pendingNested.delete(message.id);
    if (message.error) {
      const err = new Error(message.error.message || "Host call failed");
      err.code = message.error.code;
      entry.reject(err);
    } else {
      entry.resolve(message.result);
    }
    return;
  }

  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ok: true,
        supportedMethods: [
          "authorizeInspectionRead",
          "authorizeInspectionLiveness",
          "formatInspectionResponse",
        ],
      },
    });
    return;
  }

  if (
    method === "authorizeInspectionRead"
    || method === "authorizeInspectionLiveness"
    || method === "formatInspectionResponse"
  ) {
    void handleInspectionRequest(message);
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

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32601,
      message: `Unhandled method: ${method}`,
    },
  });
});
