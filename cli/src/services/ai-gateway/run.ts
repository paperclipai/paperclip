import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import pc from "picocolors";
import {
  AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES,
  AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
  aiGatewayBridgeBaseUrl,
  type AiGatewayBridgeProtocol,
} from "@paperclipai/shared";
import {
  resolveApiBase,
  resolveCommandContext,
  type BaseClientOptions,
} from "../../commands/client/common.js";
import {
  GatewayAcpSession,
  defaultAgentCommand,
  type GatewayAgent,
} from "./acp-session.js";
import { AiGatewayBridgeClient } from "./bridge-client.js";
import { startLocalGatewayServer, type LocalGatewayServer } from "./local-server.js";
import {
  handleGatewayRequest,
  type GatewayHandlerDeps,
  type GatewayRequest,
  type GatewayResponseWriter,
} from "./protocols.js";

export interface GatewayServeOptions extends BaseClientOptions {
  agent?: string;
  agentCommand?: string;
  protocol?: string;
  model?: string;
  name?: string;
  agentId?: string | string[];
  allAgents?: boolean;
  cwd?: string;
  stateDir?: string;
  port?: string;
}

const GATEWAY_AGENTS: readonly GatewayAgent[] = [
  "claude",
  "codex",
  "gemini",
  "kimi",
  "custom",
];
const GATEWAY_PROTOCOLS: readonly AiGatewayBridgeProtocol[] = [
  "messages",
  "responses",
  "chat",
];

function parseAgent(value: string | undefined): GatewayAgent {
  if (!value) return "claude";
  if ((GATEWAY_AGENTS as readonly string[]).includes(value)) {
    return value as GatewayAgent;
  }
  throw new Error(`--agent must be one of: ${GATEWAY_AGENTS.join(", ")}.`);
}

function parseProtocol(value: string | undefined): AiGatewayBridgeProtocol {
  if (!value) return "messages";
  if ((GATEWAY_PROTOCOLS as readonly string[]).includes(value)) {
    return value as AiGatewayBridgeProtocol;
  }
  throw new Error(`--protocol must be one of: ${GATEWAY_PROTOCOLS.join(", ")}.`);
}

function parsePort(value: string | undefined): number {
  if (!value) return 0;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("--port must be an integer between 0 and 65535.");
  }
  return port;
}

function providerForProtocol(protocol: AiGatewayBridgeProtocol): "anthropic" | "openai" {
  return protocol === "messages" ? "anthropic" : "openai";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function logLine(json: boolean, message: string): void {
  if (json) console.error(message);
  else console.log(message);
}

interface CreatedConnection {
  connectionId: string;
  grantId: string;
}

export async function runGatewayServe(options: GatewayServeOptions): Promise<void> {
  const context = resolveCommandContext(options, { requireCompany: true });
  const companyId = context.companyId!;
  const apiBase = resolveApiBase(options, context.profile);
  const json = Boolean(options.json);

  const agent = parseAgent(options.agent);
  const agentCommand = options.agentCommand?.trim() || defaultAgentCommand(agent);
  if (!agentCommand) {
    throw new Error(
      "--agent-command is required when --agent is custom.",
    );
  }
  const protocol = parseProtocol(options.protocol);
  const model = options.model?.trim() || undefined;
  const rawAgentIds = Array.isArray(options.agentId)
    ? options.agentId
    : options.agentId
      ? [options.agentId]
      : [];
  const agentIds = [
    ...new Set(rawAgentIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (options.allAgents && agentIds.length) {
    throw new Error("Pass either --agent-id or --all-agents, not both.");
  }
  if (!options.allAgents && agentIds.length === 0) {
    throw new Error(
      "Pass --agent-id <ids...> to install this gateway on agents, or --all-agents for every agent in the company.",
    );
  }
  const cwd = path.resolve(options.cwd?.trim() || process.cwd());
  const stateDir = path.resolve(
    options.stateDir?.trim() || path.join(os.homedir(), ".paperclip", "gateway"),
  );
  const port = parsePort(options.port);
  const name = (
    options.name?.trim() || `Local ${agent} gateway (${os.hostname()})`
  ).slice(0, 160);

  const bridgeId = randomUUID();
  const bridgeKey = `pcb_${randomBytes(32).toString("base64url")}`;
  const baseUrl = aiGatewayBridgeBaseUrl(apiBase, bridgeId);
  const sessionKey = `paperclip-gateway-${bridgeId}`;

  const session = new GatewayAcpSession({
    sessionKey,
    agent,
    agentCommand,
    cwd,
    stateDir,
    model,
    onLog: (line) => {
      process.stderr.write(pc.dim(line));
    },
  });

  logLine(json, pc.dim(`Starting ${agent} through ACP in ${cwd}...`));
  try {
    await session.start();
  } catch (err) {
    await session.close().catch(() => undefined);
    throw new Error(
      `Could not start the local agent: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  logLine(json, pc.green(`Agent ready: ${agent} (${agentCommand}).`));

  logLine(json, pc.dim("Registering the gateway connection with Paperclip..."));
  let created: CreatedConnection | null;
  try {
    created = await context.api.post<CreatedConnection>(
      `/api/companies/${companyId}/ai-connections`,
      {
        provider: providerForProtocol(protocol),
        method: "api_key",
        name,
        ownership: "personal",
        allAgents: Boolean(options.allAgents),
        agentIds,
        routing: {
          kind: "gateway",
          protocol,
          baseUrl,
          auth: "bearer",
          models: model ? [{ id: model }] : [],
        },
        apiKey: bridgeKey,
      },
    );
  } catch (err) {
    await session.close().catch(() => undefined);
    throw err;
  }
  if (!created?.connectionId) {
    await session.close().catch(() => undefined);
    throw new Error("The server did not return the new connection ID.");
  }
  const connectionId = created.connectionId;

  const deps: GatewayHandlerDeps = {
    protocol,
    models: model ? [model] : [],
    isFirstTurn: () => session.completedTurns === 0,
    runTurn: (input) => session.runTurn(input),
  };

  let shuttingDown = false;
  const pending = new Map<string, AbortController>();
  let bridge: AiGatewayBridgeClient | null = null;

  const local: LocalGatewayServer = await startLocalGatewayServer({
    port,
    handler: (request, writer, signal) =>
      handleGatewayRequest(request, writer, deps, signal),
  }).catch(async (err) => {
    await session.close().catch(() => undefined);
    throw err;
  });

  const handleFrameRequest = (
    client: AiGatewayBridgeClient,
    requestId: string,
    request: GatewayRequest,
  ): void => {
    if (pending.has(requestId)) return;
    const controller = new AbortController();
    pending.set(requestId, controller);
    let started = false;
    let finished = false;

    const settle = () => {
      finished = true;
      pending.delete(requestId);
    };

    const writer: GatewayResponseWriter = {
      start(status, headers) {
        if (started || finished) return;
        started = true;
        if (
          !client.send({
            type: "response-start",
            requestId,
            status,
            headers,
          })
        ) {
          started = false;
          settle();
          controller.abort();
        }
      },
      write(data) {
        if (finished) return;
        if (!started) writer.start(200, {});
        if (finished || !started) return;
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        for (
          let offset = 0;
          offset < buffer.length;
          offset += AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES
        ) {
          const chunk = buffer.subarray(
            offset,
            Math.min(offset + AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES, buffer.length),
          );
          if (
            !client.send({
              type: "response-chunk",
              requestId,
              data: chunk.toString("base64"),
            })
          ) {
            settle();
            controller.abort();
            return;
          }
        }
      },
      end() {
        if (finished) return;
        if (!started) writer.start(200, {});
        if (finished || !started) return;
        client.send({ type: "response-end", requestId });
        settle();
      },
    };

    void handleGatewayRequest(request, writer, deps, controller.signal)
      .catch((err) => {
        if (finished) return;
        const message = err instanceof Error ? err.message : String(err);
        client.send({
          type: "response-error",
          requestId,
          message: message.slice(0, 4096),
        });
        settle();
      })
      .finally(() => {
        if (!finished) settle();
      });
  };

  const shutdown = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    bridge?.close();
    bridge = null;
    void local
      .close()
      .catch(() => undefined)
      .then(() => session.close().catch(() => undefined))
      .then(() => {
        process.exit(code);
      });
  };
  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));

  const hello = {
    protocolVersion: AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
    bridgeId,
    connectionId,
    protocol,
    agent,
    ...(model ? { models: [model] } : {}),
  };

  let attempt = 0;
  while (!shuttingDown) {
    const client = new AiGatewayBridgeClient({
      apiBaseUrl: apiBase,
      connectionId,
      token: bridgeKey,
      hello,
      onRequest: (activeClient, frame) => {
        handleFrameRequest(activeClient, frame.requestId, {
          method: frame.method,
          path: frame.path,
          headers: frame.headers,
          body: frame.body ? Buffer.from(frame.body, "base64") : Buffer.alloc(0),
        });
      },
      onCancel: (requestId) => {
        pending.get(requestId)?.abort();
      },
      onDisconnect: () => {
        for (const controller of pending.values()) controller.abort();
        pending.clear();
      },
    });
    bridge = client;

    try {
      await client.connect();
      attempt = 0;
      logLine(
        json,
        pc.green(
          "Connected. Paperclip can now reach this local gateway from its own HTTPS origin.",
        ),
      );
      if (!json) {
        console.log("");
        console.log(`${pc.bold("Connection:")} ${name} (${connectionId})`);
        console.log(`${pc.bold("Provider base URL:")} ${baseUrl}`);
        console.log(`${pc.bold("Protocol:")} ${protocol}`);
        console.log(`${pc.bold("Agent:")} ${agent} (${agentCommand})`);
        if (model) console.log(`${pc.bold("Model:")} ${model}`);
        console.log(`${pc.bold("Local debug endpoint:")} ${local.url}/v1`);
        console.log("");
        console.log(pc.dim("Keep this command running. Press Ctrl+C to stop."));
      } else {
        console.log(
          JSON.stringify(
            {
              connectionId,
              bridgeId,
              baseUrl,
              protocol,
              agent,
              agentCommand,
              model: model ?? null,
              localUrl: `${local.url}/v1`,
            },
            null,
            2,
          ),
        );
      }
      const disconnect = await client.waitForClose();
      if (shuttingDown) break;
      if (disconnect.fatal) throw new Error(disconnect.message);
      logLine(
        json,
        pc.yellow(`Bridge disconnected (${disconnect.code}). Reconnecting...`),
      );
    } catch (err) {
      if (shuttingDown) break;
      const fatal = Boolean((err as { fatal?: boolean }).fatal);
      if (fatal) throw err;
      logLine(
        json,
        pc.yellow(
          `Bridge connection failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    } finally {
      if (bridge === client) bridge = null;
    }

    attempt += 1;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
    logLine(json, pc.dim(`Retrying in ${Math.round(delay / 1000)}s...`));
    await sleep(delay);
  }
}
