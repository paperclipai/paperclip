import { hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import { callCogneeCloud } from "./cognee-connection.js";
import { spawn } from "node:child_process";
import { toolCatalogEntries, toolConnections } from "@paperclipai/db";
import { forgetMcpProtocolVersion, isModernMcpProtocolVersion, knownMcpProtocolVersion, MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION, mcpEraKey, mcpInputRequired, MCP_MODERN_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION, mcpClientCapabilities, mcpModernErrorOf, rememberMcpProtocolVersion, selectMcpProtocolVersion, mcpProgressNotificationOf } from "./mcp-http.js";
import { type ToolCallProgressReporter } from "./tool-call-progress.js";
import { guardedRemoteHttpFetch } from "./remote-http-fetch.js";
import { ToolGatewayHttpError, asRecord, callNeverRan, STDIO_DISCOVER_PROBE_TIMEOUT_MS, timeoutMs, type LocalStdioRuntimeTemplate } from "./tool-gateway-helpers.js";

type Ctx = {
  options: any;
  readBoundedRemoteResponse: (...args: any[]) => Promise<any>;
  remoteHttpFetchOptions: (...args: any[]) => any;
  stdioProtocolError: (...args: any[]) => any;
} & Record<string, any>;

export function createToolGatewayLocalStdio(ctx: Ctx) {
  const { options, readBoundedRemoteResponse, remoteHttpFetchOptions, stdioProtocolError } = ctx;
  async function callLocalStdioMcp(input: {
    connection: typeof toolConnections.$inferSelect;
    entry?: typeof toolCatalogEntries.$inferSelect;
    template: LocalStdioRuntimeTemplate;
    env: NodeJS.ProcessEnv;
    parameters?: unknown;
    protocolMethod?: string;
    protocolParams?: Record<string, unknown>;
    timeoutMs: number;
    /** Receives the call's `notifications/progress`; its token is sent with tools/call. */
    progressReporter?: ToolCallProgressReporter | null;
  },
  /** One restart and one deadline are shared by every protocol recovery in a call. */
  recovery: { restarted: boolean; deadline: number } = { restarted: false, deadline: Date.now() + input.timeoutMs },
  ): Promise<unknown> {
    if (input.template.templateId === "paperclip.cognee-cloud") {
      if (input.protocolMethod === "resources/list") return { resources: [] };
      if (input.protocolMethod === "prompts/list") return { prompts: [] };
      if (input.protocolMethod && input.protocolMethod !== "tools/call") {
        throw stdioProtocolError("Cognee does not expose this context operation");
      }
      return callCogneeCloud({
        baseUrl: input.env.COGNEE_BASE_URL ?? "", apiKey: input.env.COGNEE_API_KEY ?? "",
        tool: input.entry?.toolName ?? "", parameters: asRecord(input.parameters) ?? {},
        signal: AbortSignal.timeout(input.timeoutMs),
        request: async (url, init) => {
          const response = await guardedRemoteHttpFetch(url, init, remoteHttpFetchOptions());
          const body = await readBoundedRemoteResponse(response);
          if (!response.ok) throw new ToolGatewayHttpError(502,
            `Cognee Cloud request failed (HTTP ${response.status}).`, "cognee_api_error");
          if (!body) return { status: "success" };
          try { return JSON.parse(body); }
          catch { throw new ToolGatewayHttpError(502, "Cognee Cloud returned invalid JSON.", "cognee_api_error"); }
        },
      });
    }
    const trustedRuntimeHost =
      options.trustedLocalStdioRuntimeHost ??
      process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST ??
      process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST ??
      null;
    if (
      (options.deploymentMode === "authenticated" &&
        options.deploymentExposure === "public" &&
        !trustedRuntimeHost) ||
      (await hostProcessesRestricted())
    ) {
      throw new ToolGatewayHttpError(
        403,
        "Local stdio MCP connections are not allowed in this deployment",
        "local_stdio_host_disallowed",
        {
          connectionId: input.connection.id,
          templateId: input.template.templateId,
        },
      );
    }
    if (!input.template.command) {
      throw new ToolGatewayHttpError(
        501,
        "Local stdio template does not define an executable command",
        "local_stdio_command_unavailable",
        {
          connectionId: input.connection.id,
          templateId: input.template.templateId,
        },
      );
    }
    const child = spawn(input.template.command, input.template.args, {
      env: input.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let nextId = 1;
    const pending = new Map<
      number,
      {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
      }
    >();
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      for (const { reject } of pending.values()) {
        reject(
          new ToolGatewayHttpError(
            504,
            "Local stdio MCP tool call timed out",
            "tool_timeout",
            {
              connectionId: input.connection.id,
              catalogEntryId: input.entry?.id ?? null,
            },
          ),
        );
      }
      pending.clear();
    }, input.timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      let newline = stdout.indexOf("\n");
      while (newline >= 0) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (line) {
          try {
            const message = JSON.parse(line) as Record<string, unknown>;
            const id = typeof message.id === "number" ? message.id : null;
            const progressUpdate = mcpProgressNotificationOf(message, input.progressReporter?.token);
            if (progressUpdate) input.progressReporter!.report(progressUpdate);
            if (id !== null && pending.has(id)) {
              const waiter = pending.get(id)!;
              pending.delete(id);
              if (message.error !== undefined) {
                waiter.reject(
                  stdioProtocolError(
                    "Local stdio MCP server returned a JSON-RPC error",
                    {
                      connectionId: input.connection.id,
                      catalogEntryId: input.entry?.id ?? null,
                      error: message.error,
                    },
                  ),
                );
              } else {
                waiter.resolve(message.result);
              }
            }
          } catch {
            for (const { reject } of pending.values()) {
              reject(
                stdioProtocolError(
                  "Local stdio MCP server returned invalid JSON",
                  {
                    connectionId: input.connection.id,
                    catalogEntryId: input.entry?.id ?? null,
                  },
                ),
              );
            }
            pending.clear();
          }
        }
        newline = stdout.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    const exitPromise = new Promise<void>((resolve, reject) => {
      child.on("error", (error) => {
        const gatewayError = new ToolGatewayHttpError(
          502,
          "Local stdio MCP command failed to start",
          "local_stdio_spawn_failed",
          {
            connectionId: input.connection.id,
            templateId: input.template.templateId,
            message: error.message,
          },
        );
        for (const { reject: rejectPending } of pending.values()) {
          rejectPending(gatewayError);
        }
        pending.clear();
        reject(gatewayError);
      });
      child.on("exit", (code, signal) => {
        if (pending.size === 0) {
          resolve();
          return;
        }
        for (const { reject: rejectPending } of pending.values()) {
          rejectPending(
            new ToolGatewayHttpError(
              502,
              "Local stdio MCP command exited before responding",
              "local_stdio_process_exited",
              {
                connectionId: input.connection.id,
                catalogEntryId: input.entry?.id ?? null,
                code,
                signal,
                stderr,
              },
            ),
          );
        }
        pending.clear();
        resolve();
      });
    });
    const request = (method: string, params: Record<string, unknown>) => {
      const id = nextId;
      nextId += 1;
      const promise = new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      return promise;
    };
    // stdio has no status codes to tell eras apart, so the spec's probe is
    // `server/discover`: a modern server answers it (or with a modern error);
    // anything else, or silence, means a legacy server that needs `initialize`.
    // The answer is remembered, since processes are started for each call.
    const eraKey = mcpEraKey(input.connection.id, `stdio:${input.template.templateId}`);
    const clientInfo = { name: "paperclip-tool-gateway", version: "0.3.1" };
    const declareMcpApps = (input.protocolMethod ?? "tools/call") !== "tools/call" || !input.entry || input.entry.riskLevel === "read";
    const withMeta = (protocolVersion: string, params: Record<string, unknown>) => isModernMcpProtocolVersion(protocolVersion)
      ? { ...params, _meta: { ...asRecord(params._meta), "io.modelcontextprotocol/protocolVersion": protocolVersion,
          "io.modelcontextprotocol/clientCapabilities": mcpClientCapabilities(protocolVersion, { declareMcpApps }), "io.modelcontextprotocol/clientInfo": clientInfo } }
      : params;
    const probe = async (): Promise<string> => {
      const id = nextId;
      const answer = request("server/discover", withMeta(MCP_MODERN_PROTOCOL_VERSION, {}));
      let probeTimer: NodeJS.Timeout | undefined;
      const silent = new Promise<"silent">((resolve) => {
        probeTimer = setTimeout(() => resolve("silent"), STDIO_DISCOVER_PROBE_TIMEOUT_MS);
        probeTimer.unref?.();
      });
      try {
        const outcome = await Promise.race([answer, silent]);
        if (outcome === "silent") {
          pending.delete(id);
          answer.catch(() => undefined);
          return MCP_PROTOCOL_VERSION;
        }
        const versions = asRecord(outcome)?.supportedVersions;
        if (!Array.isArray(versions)) return MCP_PROTOCOL_VERSION;
        const selected = selectMcpProtocolVersion(versions);
        if (!selected) throw stdioProtocolError("This app uses an MCP version Paperclip does not support yet.", { connectionId: input.connection.id });
        return selected;
      } catch (error) {
        if (!(error instanceof ToolGatewayHttpError) || error.reasonCode !== "local_stdio_protocol_error") throw error;
        const modernError = mcpModernErrorOf({ error: error.details.error });
        if (!modernError) return MCP_PROTOCOL_VERSION;
        if (modernError.code !== MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION || !modernError.supported) return MCP_MODERN_PROTOCOL_VERSION;
        const selected = selectMcpProtocolVersion(modernError.supported);
        if (!selected) throw stdioProtocolError("This app uses an MCP version Paperclip does not support yet.", { connectionId: input.connection.id });
        return selected;
      } finally {
        clearTimeout(probeTimer);
      }
    };
    let probing = false;
    let probeEndedProcess = false;
    let rememberedHandshakeRefused = false;
    let recoveryError: unknown;
    let result: unknown;
    try {
      const remembered = knownMcpProtocolVersion(eraKey);
      let protocolVersion = remembered;
      if (!protocolVersion) {
        probing = true;
        protocolVersion = await probe();
        probing = false;
        rememberMcpProtocolVersion(eraKey, protocolVersion);
      }
      if (!isModernMcpProtocolVersion(protocolVersion)) {
        try {
          await request("initialize", {
            protocolVersion,
            capabilities: mcpClientCapabilities(protocolVersion, { declareMcpApps }),
            clientInfo,
          });
        } catch (error) {
          // A remembered handshake server that now refuses `initialize` may have
          // moved to stateless MCP (same template, new executable). Probe again.
          if (remembered && error instanceof ToolGatewayHttpError
            && (error.reasonCode === "local_stdio_protocol_error" || error.reasonCode === "local_stdio_process_exited")) {
            rememberedHandshakeRefused = true;
          }
          throw error;
        }
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
        );
      }
      try {
        result = await request(
          input.protocolMethod ?? "tools/call",
          withMeta(protocolVersion, input.protocolParams ?? {
            name: input.entry?.toolName,
            arguments: input.parameters ?? {},
            ...(input.progressReporter ? { _meta: { progressToken: input.progressReporter.token } } : {}),
          }),
        );
      } catch (error) {
        // A remembered stateless server replaced by a handshake build answers
        // a call without a handshake with a JSON-RPC error, before running it.
        // Probe again. A process exit is not retried: the tool may have run.
        if (isModernMcpProtocolVersion(remembered) && error instanceof ToolGatewayHttpError
          && error.reasonCode === "local_stdio_protocol_error" && callNeverRan(error.details.error)) {
          rememberedHandshakeRefused = true;
        }
        throw error;
      }
    } catch (error) {
      // A legacy server may exit on a method it does not know. Start it again
      // for the handshake rather than failing the call.
      if (probing && error instanceof ToolGatewayHttpError && error.reasonCode === "local_stdio_process_exited") probeEndedProcess = true;
      else if (!rememberedHandshakeRefused) throw error;
      recoveryError = error;
    } finally {
      clearTimeout(timer);
      child.stdin.end();
      child.kill("SIGTERM");
      await exitPromise.catch(() => undefined);
    }
    if (probeEndedProcess || rememberedHandshakeRefused) {
      // A legacy server that exited on the probe is remembered as legacy; a
      // remembered one that refused the handshake is probed again. Either way
      // the call starts one more process at most, within its original deadline,
      // so a server that keeps failing reports its error instead of looping.
      if (probeEndedProcess) rememberMcpProtocolVersion(eraKey, MCP_PROTOCOL_VERSION);
      else forgetMcpProtocolVersion(eraKey);
      const remainingMs = recovery.deadline - Date.now();
      if (recovery.restarted || remainingMs <= 0) throw recoveryError;
      return callLocalStdioMcp({ ...input, timeoutMs: remainingMs }, { restarted: true, deadline: recovery.deadline });
    }
    if (mcpInputRequired(result)) {
      throw new ToolGatewayHttpError(
        409,
        "This app needs information Paperclip can't collect yet. Complete the step in the app, then try again.",
        "provider_input_required",
        { connectionId: input.connection.id, catalogEntryId: input.entry?.id ?? null },
      );
    }
    return result;
  }
  return { callLocalStdioMcp };
}
