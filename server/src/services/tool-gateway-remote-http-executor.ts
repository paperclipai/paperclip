import type { Db } from "@paperclipai/db";
import { isAwsMcpConnection } from "./connectors/aws/mcp-credentials.js";
import { isGitHubAppConnection } from "./connectors/github/app-credentials.js";
import { restConnectorFor } from "./connectors/rest-registry.js";
import { nativeProviderCatalogFor } from "./native-provider-catalogs.js";
import { callGoogleWorkspaceRest, googleWorkspaceMcpErrorDetails, googleWorkspaceMcpPreflightRefusal, googleWorkspaceRestAuditEndpoint } from "./google-workspace-rest-dispatch.js";
import { googleWorkspaceToolTarget, googleWorkspaceGrantedScopes, isGoogleWorkspaceToolGranted, isGoogleWorkspaceUnifiedSlug } from "@paperclipai/shared";
import { isInsufficientConnectionScope, INSUFFICIENT_CONNECTION_SCOPE_MESSAGE } from "./connection-permission-errors.js";
import { extractGitHubTarget, githubAccessErrorInstructions, isGitHubAccessErrorCode, suspendedManagedGitHubOwner } from "./tool-access/github-access-errors.js";
import { usesClientCredentials } from "./tool-access/oauth/client-credentials.js";
import { browserUseService } from "./browser-use.js";
import { isBrowserUseConnection } from "./browser-use-client.js";
import { emitAggregatorAppRequestsFromToolCall } from "./connector-telemetry.js";
import { extractRemoteMcpPending } from "./remote-mcp-pending.js";
import { mcpCreatedTask, mcpTaskEndpointHash, mcpTaskRequestHash, openMcpTaskId, type McpTaskState } from "./mcp-tasks.js";
import { collectSensitiveStringValues } from "../middleware/redact-sensitive.js";
import { mcpErrorMessage, mcpErrorRequestSecrets } from "./mcp-error-message.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { connectionGrants, toolMcpTasks, toolMcpElicitations } from "@paperclipai/db";
import { railwayCommandBudgetMs, createRailwayClient, isRailwayConnection, isRailwayEndpoint, normalizeRailwayToolName, RAILWAY_API_URL, RAILWAY_TOOL_PREFIX, RailwayError } from "./railway.js";
import { RAILWAY_SSH_SECRET_PATH, runRailwaySshCommand } from "./railway-ssh.js";
import { saveMcpNegotiation } from "./tool-access/mcp-protocol-config.js";
import { getMcpHttpSession, forgetMcpHttpSession, forgetMcpProtocolVersion, isModernMcpProtocolVersion, knownMcpProtocolVersion, MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION, mcpEraKey, mcpHttpRequestInit, mcpInputRequired, mcpProtocolVersionOf, MCP_PROTOCOL_VERSION, negotiateMcpProtocolVersion, readMcpHttpResponse, readMcpModernError, rememberMcpProtocolVersion, selectMcpProtocolVersion, McpHttpResponseError, McpHttpInitializationError, mcpHttpRequestHeaders, mcpProgressNotificationOf } from "./mcp-http.js";
import { elicitationQuestionHash, formElicitationOf, type McpElicitationResponse, type McpFormElicitation } from "./mcp-elicitation.js";
import { projectedConnectionHeaders } from "./tool-access.js";
import { assertGoogleChatToolArgumentsSupported } from "./google-chat-tool-policy.js";
import { assertGmailArchiveToolArgumentsSupported } from "./gmail-archive-tool-policy.js";
import { guardedRemoteHttpFetch, DEFAULT_REMOTE_HTTP_RESPONSE_TIMEOUT_MS } from "./remote-http-fetch.js";
import { isPaperclipCloudConnectorStrategy } from "./oauth-broker-types.js";
import { vercelTokenRequest } from "./vercel-connect.js";
import { MAX_REMOTE_MCP_RESPONSE_BYTES, GOOGLE_WORKSPACE_REST_MAX_RESULT_BYTES, ToolGatewayHttpError, REMOTE_TOOL_CALL_WORKFLOW_REASON_CODES, remoteToolCallFailureKind, remoteHttpErrorEvidence, asRecord, connectionRequiresMcpSession, MCP_CONTINUATION_TTL_MS, mcpInputRequiredPending, auditSafeEndpoint, timeoutMs, type ToolGatewayDescriptor, type ToolGatewaySession, type ExecuteGatewayToolInput, type RemoteHttpExecutionResult, type RemoteHttpExecutionAudit } from "./tool-gateway-helpers.js";
import type { sharedAwsMcpCredentialMinter } from "./connectors/aws/mcp-credentials.js";

export type McpElicitationCall = {
  session: ToolGatewaySession & { issueId: string };
  tool: ToolGatewayDescriptor;
  connectionId: string;
  grantId: string;
  /** Keyed identity of the call, including forwarded routing headers; only the same call collects its round. */
  callIdentity: string;
  /** Keyed identity of the full arguments, checked before a keyed retry runs again. */
  argumentsIdentity: string;
  appName: string;
};

export type McpElicitationRow = typeof toolMcpElicitations.$inferSelect;

type Ctx = {
  askElicitationRound: (...args: any[]) => Promise<any>;
  assertApplicationFeatureAvailable: (...args: any[]) => Promise<any>;
  awsMcpMinter: ReturnType<typeof sharedAwsMcpCredentialMinter>;
  buildRemoteHeaders: (...args: any[]) => any;
  callConnectionToolForCheck: (...args: any[]) => Promise<any>;
  claimMcpTask: (...args: any[]) => Promise<any>;
  collectElicitationRound: (...args: any[]) => Promise<any>;
  continuedMcpTask: (...args: any[]) => Promise<any>;
  createMcpTaskRecord: (...args: any[]) => Promise<any>;
  db: Db;
  extractMcpElicitationRequest: (...args: any[]) => any;
  findAttachableMcpTask: (...args: any[]) => Promise<any>;
  malformedRemoteMcpResponse: (...args: any[]) => any;
  markRemoteConnectionHealth: (...args: any[]) => Promise<any>;
  mcpContinuations: any;
  mcpElicitationCallIdentity: (...args: any[]) => any;
  mcpTaskArgumentsIdentity: (...args: any[]) => any;
  mcpTaskCallerHeaders: (...args: any[]) => any;
  mcpTaskExpiredError: (...args: any[]) => any;
  mcpTaskPendingError: (...args: any[]) => any;
  mcpTaskScope: (...args: any[]) => any;
  mcpTaskSecret: (...args: any[]) => any;
  mcpTaskTransport: (...args: any[]) => any;
  mcpTasksEnabled: (...args: any[]) => Promise<any>;
  normalizeMcpToolResult: (...args: any[]) => any;
  options: any;
  persistMcpProtocolVersion: (...args: any[]) => Promise<any>;
  readBoundedRemoteResponse: (...args: any[]) => Promise<any>;
  releaseElicitationRound: (...args: any[]) => Promise<any>;
  remoteHttpFetchOptions: (...args: any[]) => any;
  requestElicitationForRecordedToolCall: (...args: any[]) => Promise<any>;
  resolveConnectedRemoteTool: (...args: any[]) => Promise<any>;
  resolveConnectionGrant: (...args: any[]) => Promise<any>;
  resolveCredentialHeaders: (...args: any[]) => Promise<any>;
  resolveGrantSecretValue: (...args: any[]) => Promise<any>;
  resolvedRemoteEndpoint: (...args: any[]) => Promise<any>;
  responseTooLargeError: (...args: any[]) => any;
  resultClassifier: (...args: any[]) => any;
  retainUpstreamHandoff: (...args: any[]) => Promise<any>;
  settleElicitationRound: (...args: any[]) => Promise<any>;
  storedMcpTaskContext: (...args: any[]) => Promise<any>;
  toolCallProgressReporterFor: (...args: any[]) => any;
  vercelConnect: any;
  waitForMcpTask: (...args: any[]) => Promise<any>;
  writeAudit: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayRemoteHttpExecutor(ctx: Ctx) {
  const { askElicitationRound, assertApplicationFeatureAvailable, awsMcpMinter, buildRemoteHeaders, callConnectionToolForCheck, claimMcpTask, collectElicitationRound, continuedMcpTask, createMcpTaskRecord, db, extractMcpElicitationRequest, findAttachableMcpTask, malformedRemoteMcpResponse, markRemoteConnectionHealth, mcpContinuations, mcpElicitationCallIdentity, mcpTaskArgumentsIdentity, mcpTaskCallerHeaders, mcpTaskExpiredError, mcpTaskPendingError, mcpTaskScope, mcpTaskSecret, mcpTaskTransport, mcpTasksEnabled, normalizeMcpToolResult, options, persistMcpProtocolVersion, readBoundedRemoteResponse, releaseElicitationRound, remoteHttpFetchOptions, requestElicitationForRecordedToolCall, resolveConnectedRemoteTool, resolveConnectionGrant, resolveCredentialHeaders, resolveGrantSecretValue, resolvedRemoteEndpoint, responseTooLargeError, resultClassifier, retainUpstreamHandoff, settleElicitationRound, storedMcpTaskContext, toolCallProgressReporterFor, vercelConnect, waitForMcpTask, writeAudit } = ctx;
  async function executeRemoteHttpTool(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    parameters: unknown,
    ms: number,
    invocationId: string,
    callerHeaders?: ExecuteGatewayToolInput["callerHeaders"],
    useDefaultTimeout = false,
    /** `run` aborts when the run is stopped (the task is cancelled); `caller` when the caller leaves (it is kept). */
    taskSignals: { run?: AbortSignal; caller?: AbortSignal; attachToTaskRecordId?: string | null } = {},
  ): Promise<RemoteHttpExecutionResult> {
    const { entry, connection, sourceTemplateKey } = await resolveConnectedRemoteTool(
      session,
      tool,
    );
    await assertApplicationFeatureAvailable(tool.applicationKey);
    // Recheck immediately before dispatch, including previously approved calls
    // and connections whose stored grant/catalog predates scope reduction.
    assertGoogleChatToolArgumentsSupported(connection, entry.toolName, parameters);
    assertGmailArchiveToolArgumentsSupported(connection, entry.toolName, parameters);
    if (useDefaultTimeout) ms = DEFAULT_REMOTE_HTTP_RESPONSE_TIMEOUT_MS;
    if (useDefaultTimeout && isRailwayConnection(connection) && entry.toolName === `${RAILWAY_TOOL_PREFIX}run-command`) {
      ms = railwayCommandBudgetMs(parameters);
    }
    const grant = await resolveConnectionGrant(session, connection);
    const restConnector = restConnectorFor(connection);
    if (restConnector) {
      const budgetMs = Math.min(ms, 30_000);
      const deadlineAt = Date.now() + budgetMs;
      const signal = AbortSignal.timeout(budgetMs);
      const client = restConnector.client(connection, await resolveCredentialHeaders(session, connection, grant),
        (url, init) => options.remoteHttpRequest ? options.remoteHttpRequest(url, init)
          : guardedRemoteHttpFetch(url, init, remoteHttpFetchOptions()), signal, deadlineAt);
      const data = await client.invoke(entry.toolName, parameters);
      return { result: { content: JSON.stringify(data), data: { structuredContent: data, transport: "rest_api" } } };
    }
    const nativeProvider = nativeProviderCatalogFor(connection);
    if (nativeProvider) {
      const budgetMs = Math.min(ms, 30_000);
      const deadlineAt = Date.now() + budgetMs;
      const signal = AbortSignal.timeout(budgetMs);
      const data = await nativeProvider.execute({ binding: session, connection,
        headers: await resolveCredentialHeaders(session, connection, grant),
        request: (url, init) => options.remoteHttpRequest ? options.remoteHttpRequest(url, init)
          : guardedRemoteHttpFetch(url, init, remoteHttpFetchOptions()),
        toolName: entry.toolName, parameters, signal, deadlineAt });
      return { result: { content: JSON.stringify(data), data: { structuredContent: data, transport: "rest_api" } } };
    }
    if (isBrowserUseConnection(connection)) {
      const data = await browserUseService(db, options.remoteHttpRequest).execute(session, grant, invocationId!, entry.toolName, parameters);
      return { result: { content: JSON.stringify(data), data: { structuredContent: data, transport: "rest_api" } } };
    }
    const workspaceTarget = isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey)
      ? googleWorkspaceToolTarget(entry.toolName) : null;
    // One service's call failure is not evidence that every Google endpoint is
    // unhealthy. The invocation still records/returns its error; catalog refresh
    // handles service availability, and grant checks remain authoritative.
    const markCallHealth = (status: Parameters<typeof markRemoteConnectionHealth>[1], message: string) =>
      workspaceTarget && status !== "ok" ? Promise.resolve() : markRemoteConnectionHealth(connection, status, message);
    if (isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey)
      && (!workspaceTarget || !isGoogleWorkspaceToolGranted(entry.toolName, googleWorkspaceGrantedScopes(grant)))) {
      throw new ToolGatewayHttpError(403, "This Google action needs a permission you have not granted. Reconnect Google Workspace to change access.", "oauth_insufficient_scope");
    }
    const endpoint = workspaceTarget?.serverUrl ?? await resolvedRemoteEndpoint(session, connection, grant);
    const upstreamToolName = workspaceTarget?.upstreamName ?? entry.toolName;
    // Method-defined headers are trusted catalog configuration. Treat them as
    // managed headers so callers cannot override the scope that was reviewed
    // during tools/list. Credentials remain authoritative on collisions.
    let resolvedCredentials = await resolveCredentialHeaders(session, connection, grant);
    let credentialHeaders = {
      ...projectedConnectionHeaders(connection), ...resolvedCredentials,
    };
    let builtHeaders = buildRemoteHeaders({
      session,
      connection,
      credentialHeaders,
      callerHeaders,
    });
    let headers = builtHeaders.headers;
    let headerSummary = builtHeaders.summary;
    const requestId = `paperclip-tool-${randomUUID()}`;
    const execution: RemoteHttpExecutionAudit = {
      transport: "mcp_remote",
      request: {
        protocol: "MCP JSON-RPC 2.0",
        httpMethod: "POST",
        endpoint: auditSafeEndpoint(endpoint),
        mcpMethod: "tools/call",
        requestId,
        upstreamToolName,
        dispatched: true,
      },
    };
    const controller = new AbortController();
    const deadlineAt = Date.now() + ms;
    const timer = setTimeout(() => controller.abort(), ms);
    timer.unref?.();
    const progressReporter = toolCallProgressReporterFor(session, tool, invocationId);
    // The cached MCP session this call used, so a failure resets only this
    // identity's session and leaves other agents on the connection alone.
    let mcpSession: { scope: string; headers: Record<string, string>; sessionId: string } | undefined;
    // Answers to an app's question that this call is carrying back, until the app has them.
    let elicitationClaim: Awaited<ReturnType<typeof collectElicitationRound>> = null;
    // An older app may ask several questions in turn; each answer is spent
    // only when the whole call finishes, so a later stop never loses one.
    const legacyAnswered: Array<{ row: McpElicitationRow; responses: Record<string, McpElicitationResponse> }> = [];
    try {
      const assertWorkspaceGrantCurrent = async () => {
        if (!workspaceTarget) return;
        const [currentGrant] = await db.select().from(connectionGrants).where(and(
          eq(connectionGrants.id, grant.id), eq(connectionGrants.companyId, connection.companyId),
          eq(connectionGrants.connectionId, connection.id), eq(connectionGrants.status, "active"),
        ));
        if (!currentGrant || !isGoogleWorkspaceToolGranted(entry.toolName, googleWorkspaceGrantedScopes(currentGrant))) {
          throw new ToolGatewayHttpError(403, "This Google action is not covered by the current permission grant.", "oauth_insufficient_scope");
        }
      };
      const dispatchRemote = async (target: string, init: RequestInit) => {
        // Refresh can reduce consent. Recheck the selected grant after refreshing
        // credentials and before every dispatch (including an authorization retry).
        await assertWorkspaceGrantCurrent();
        return options.remoteHttpRequest
          ? options.remoteHttpRequest(target, init)
          : guardedRemoteHttpFetch(target, init, {
              ...remoteHttpFetchOptions(),
              // This call site owns a caller-set budget that can exceed the
              // transport's default response deadline, so hand it down rather than
              // letting the tighter default cut a legitimately slow tool short.
              responseTimeoutMs: ms,
            });
      };
      // AWS refused the minted token: drop it everywhere and rebuild this call's headers with a fresh one.
      const remintAwsCredentials = async () => {
        awsMcpMinter.evict(connection.companyId, connection.id);
        resolvedCredentials = await resolveCredentialHeaders(session, connection, grant, { forceRefresh: true });
        credentialHeaders = { ...projectedConnectionHeaders(connection), ...resolvedCredentials };
        builtHeaders = buildRemoteHeaders({ session, connection, credentialHeaders, callerHeaders });
        headers = builtHeaders.headers;
        headerSummary = builtHeaders.summary;
      };
      const requireExplicitRetryAfterOAuthRefresh = async (refreshedResponse: Response): Promise<never> => {
        // The provider rejected this dispatch, but automatic replay is unsafe:
        // a server can apply a request before returning 401. A caller retry
        // starts a fresh credential-scoped MCP session and dispatches once.
        if (mcpSession) forgetMcpHttpSession(mcpSession);
        await refreshedResponse.body?.cancel().catch(() => undefined);
        execution.response = {
          httpStatus: refreshedResponse.status,
          contentType: refreshedResponse.headers.get("content-type"),
          bodySizeBytes: 0,
          upstreamRequestId:
            refreshedResponse.headers.get("x-request-id") ??
            refreshedResponse.headers.get("traceparent"),
        };
        // Minted credentials are not OAuth tokens: say what actually happened.
        const minted = isAwsMcpConnection(connection) || isGitHubAppConnection(connection);
        throw new ToolGatewayHttpError(
          409,
          minted
            ? "AWS refused the saved credentials, and Paperclip has made new ones. Retry the action explicitly; the original call was not replayed."
            : "The provider rejected the saved OAuth token, which has now been refreshed. Retry the action explicitly; the original call was not replayed.",
          minted ? "credentials_refreshed_retry_required" : "oauth_refreshed_retry_required",
          { connectionId: connection.id, catalogEntryId: entry.id, execution },
        );
      };
      if (workspaceTarget?.transport === "google_mcp") {
        const refusal = await googleWorkspaceMcpPreflightRefusal({
          toolName: entry.toolName, arguments: parameters, inputSchema: entry.inputSchema,
          callTool: (toolName, args) => callConnectionToolForCheck(session, tool, connection.id, toolName, args,
            Math.max(1, deadlineAt - Date.now()), invocationId, callerHeaders, { run: taskSignals.run, caller: taskSignals.caller }),
        });
        if (refusal) {
          execution.request.dispatched = false;
          return {
            result: normalizeMcpToolResult({ isError: true, content: [{ type: "text", text: refusal.message }] }, "mcp_http", false, sourceTemplateKey),
            errorDetails: { toolCode: refusal.code, paperclipRefusal: refusal.message }, headerSummary, execution,
          };
        }
      }
      if (workspaceTarget?.transport === "paperclip_rest") {
        execution.request.protocol = "Google Workspace REST";
        delete execution.request.mcpMethod;
        execution.request.endpoint = googleWorkspaceRestAuditEndpoint(workspaceTarget.service);
        await assertWorkspaceGrantCurrent();
        const signal = taskSignals.run ? AbortSignal.any([controller.signal, taskSignals.run]) : controller.signal;
        const outcome = await callGoogleWorkspaceRest({
          service: workspaceTarget.service,
          toolName: workspaceTarget.leaf,
          arguments: parameters,
          maxResultBytes: GOOGLE_WORKSPACE_REST_MAX_RESULT_BYTES,
          credentialHeaders,
          signal,
          fetch: (url, init) => options.remoteHttpRequest
            ? options.remoteHttpRequest(url, init)
            : guardedRemoteHttpFetch(url, init, { ...remoteHttpFetchOptions(), responseTimeoutMs: ms }),
        });
        if (signal.aborted) throw new DOMException("The Google Workspace call was cancelled.", "AbortError");
        if (!outcome.ok && outcome.authFailure === "insufficient_scope") {
          await markCallHealth("degraded", INSUFFICIENT_CONNECTION_SCOPE_MESSAGE);
          throw new ToolGatewayHttpError(403, INSUFFICIENT_CONNECTION_SCOPE_MESSAGE, "oauth_insufficient_scope", { connectionId: connection.id });
        }
        if (!outcome.ok) {
          const oauth = asRecord(asRecord(connection.config)?.oauth);
          if (connection.authKind === "oauth" && connection.credentialSource === "paperclip_vault"
            && (isPaperclipCloudConnectorStrategy(oauth?.strategy) || options.oauthGrantRefresher)) {
            await resolveCredentialHeaders(session, connection, grant, { forceRefresh: true });
            await requireExplicitRetryAfterOAuthRefresh(new Response(null, { status: 401 }));
          }
          throw new ToolGatewayHttpError(502, "Remote MCP server returned an HTTP error", "mcp_remote_status", {
            status: 401, connectionId: connection.id, catalogEntryId: entry.id, execution,
          });
        }
        return await completeRemoteMcpCall(outcome.result);
      }
      if (isRailwayEndpoint(connection.config.url) && normalizeRailwayToolName(entry.toolName).startsWith(RAILWAY_TOOL_PREFIX)) {
        if (!isRailwayConnection(connection) || connection.config.railwayApiStatus !== "available") {
          throw new ToolGatewayHttpError(422, "Railway API access is not verified. Refresh actions or reconnect this Railway connection.", "railway_api_not_verified");
        }
        const ssh = asRecord(connection.config.railwaySsh);
        const sshRef = grant.credentialSecretRefs.find((ref: any) => ref.configPath === RAILWAY_SSH_SECRET_PATH);
        execution.request.endpoint = RAILWAY_API_URL;
        execution.request.protocol = entry.toolName === `${RAILWAY_TOOL_PREFIX}run-command` ? "Railway GraphQL + SSH" : "Railway GraphQL";
        const client = createRailwayClient({
          authorization: credentialHeaders.Authorization ?? "",
          signal: controller.signal,
          request: dispatchRemote,
          runCommand: ssh?.grantId === grant.id && ssh?.enabled === true && sshRef
            ? async (input) => runRailwaySshCommand({
                ...input,
                privateKey: await resolveGrantSecretValue(session, connection, grant, sshRef),
                knownHosts: typeof ssh.knownHosts === "string" ? ssh.knownHosts : "",
              })
            : undefined,
        });
        const data = await client.call(entry.toolName, parameters);
        const record = asRecord(data);
        const failedCommand = entry.toolName === `${RAILWAY_TOOL_PREFIX}run-command` && (record?.exitCode !== 0 || record?.timedOut === true || record?.truncated === true);
        return {
          result: normalizeMcpToolResult({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: failedCommand }, "mcp_http", entry.toolName === `${RAILWAY_TOOL_PREFIX}run-command`, "railway"),
          headerSummary,
          execution,
        };
      }
      // The version negotiated at catalog refresh is saved on the connection, so
      // a stateless (2026-07-28) server is called directly: no handshake, no
      // extra round trip before the tool runs.
      const eraKey = mcpEraKey(connection.id, endpoint);
      const savedProtocolVersion = asRecord(connection.config)?.mcpProtocolVersion;
      if (!knownMcpProtocolVersion(eraKey)) {
        // A connection saved as needing a session is a handshake server; it is
        // probed again only if it ever refuses the handshake.
        if (typeof savedProtocolVersion === "string") rememberMcpProtocolVersion(eraKey, savedProtocolVersion);
        else if (connectionRequiresMcpSession(connection)) rememberMcpProtocolVersion(eraKey, MCP_PROTOCOL_VERSION);
      }
      const sendForNegotiation = (init: RequestInit) =>
        dispatchRemote(endpoint, { ...init, redirect: "manual", signal: controller.signal });
      // Paperclip renders MCP App views after a read call completes, not as a
      // blocking interactive form that defers mutating tools (such as GitHub's
      // create_pull_request). Omit io.modelcontextprotocol/ui on mutating tool
      // calls so servers execute approved writes directly instead of returning
      // a form-deferral stub.
      const declareMcpApps = tool.risk === "read";
      const appsScope = declareMcpApps ? "mcp-apps" : "no-mcp-apps";
      let requestHeaders = headers;
      const knownVersion = knownMcpProtocolVersion(eraKey);
      if (isModernMcpProtocolVersion(knownVersion)) {
        requestHeaders = { ...headers, "MCP-Protocol-Version": knownVersion };
      } else if (connectionRequiresMcpSession(connection)) {
        // Tool calls answer an older server's questions, so their session
        // declares form questions; it is kept apart from sessions that only
        // read (resources, prompts, listing), which declare none. Mutating
        // tool calls also stay on a separate session without MCP Apps UI.
        const scope = `${connection.id}:grant:${grant.id}:actor:${session.agentId}:elicit-form:${appsScope}:${endpoint}`;
        const openSession = () => getMcpHttpSession({
          scope,
          send: sendForNegotiation,
          headers,
          requestId,
          eraKey,
          elicitationForm: true,
          declareMcpApps,
        });
        try {
          requestHeaders = await openSession();
        } catch (error) {
          if (!(error instanceof McpHttpInitializationError && error.status === 401 && (isAwsMcpConnection(connection) || isGitHubAppConnection(connection)))) throw error;
          // AWS refused the cached token while opening the session. No tool ran,
          // so mint a fresh token and open the session once more.
          await remintAwsCredentials();
          requestHeaders = await openSession();
        }
        const sessionId = new Headers(requestHeaders).get("mcp-session-id");
        if (sessionId) mcpSession = { scope, headers, sessionId };
        const negotiated = mcpProtocolVersionOf(requestHeaders);
        if (isModernMcpProtocolVersion(negotiated)) await persistMcpProtocolVersion(connection, negotiated);
      }
      // The server's "try again" state from the previous identical call, if any.
      // Tied to the server that issued the state: a changed URL starts fresh.
      const continuationKey = `${connection.id}:${createHash("sha256").update(String(endpoint)).digest("hex")}:${grant.id}:${session.agentId}:${upstreamToolName}:${createHash("sha256").update(JSON.stringify(parameters ?? {})).digest("hex")}`;
      const continuation = mcpContinuations.get(continuationKey);
      // A person can answer the app's questions only when the call belongs to a task.
      const elicitationCall: McpElicitationCall | null = session.issueId ? {
        session: session as ToolGatewaySession & { issueId: string }, tool,
        connectionId: connection.id, grantId: grant.id,
        // Forwarded routing headers (such as a tenant) are part of the call:
        // one tenant's answers never go out with another tenant's headers.
        callIdentity: mcpElicitationCallIdentity(continuationKey, mcpTaskArgumentsIdentity(mcpTaskCallerHeaders(connection, callerHeaders))),
        argumentsIdentity: mcpTaskArgumentsIdentity(parameters),
        appName: tool.applicationDisplayName?.trim() || connection.name.trim() || "The app",
      } : null;
      // A question round this exact call left for a person (stateless MCP).
      // Until every card is resolved the call stops again without contacting
      // the app; then this call carries the answers and the app's exact state.
      if (elicitationCall && isModernMcpProtocolVersion(mcpProtocolVersionOf(requestHeaders))) {
        elicitationClaim = await collectElicitationRound(elicitationCall, { invocationId, era: "modern", claimMs: ms + 60_000 });
      }
      /**
       * An older server asks over the open stream and waits for the reply.
       * The first time, the question goes on a card and the server is told
       * "cancel" at once, so it never hangs. When the person has answered,
       * the same question on this same call is answered from the card, once.
       */
      const answerLegacyElicitation = async (messageId: unknown, form: McpFormElicitation) => {
        const respond = (result: McpElicitationResponse) => dispatchRemote(endpoint, {
          method: "POST", headers: mcpHttpRequestHeaders(requestHeaders),
          body: JSON.stringify({ jsonrpc: "2.0", id: messageId, result }),
        });
        const cancel = () => respond({ action: "cancel" }).catch(() => undefined);
        if (!elicitationCall) {
          await cancel();
          throw new ToolGatewayHttpError(409, "MCP elicitation is not supported for non-interactive gateway clients",
            "elicitation_not_supported", { invocationId, tool: tool.name });
        }
        const questionHash = elicitationQuestionHash(form);
        // The app asks a question it already had an answer to in this call
        // (to have it corrected, or a second time): that answer is spent and
        // the person is asked again on a fresh card.
        const earlier = legacyAnswered.findIndex((used) => used.row.questions.some((question) => question.questionHash === questionHash));
        if (earlier >= 0) {
          const [used] = legacyAnswered.splice(earlier, 1);
          try {
            await askElicitationRound(elicitationCall, { invocationId, era: "legacy", requestState: null, forms: [{ key: "question", request: form }], spend: used });
          } finally {
            await cancel();
          }
        }
        let answered: Awaited<ReturnType<typeof collectElicitationRound>>;
        try {
          answered = await collectElicitationRound(elicitationCall, { invocationId, era: "legacy", questionHash, claimMs: ms + 60_000 });
        } catch (error) {
          await cancel();
          throw error;
        }
        if (answered) {
          const key = answered.row.questions.find((question: any) => question.questionHash === questionHash)!.key;
          const response = answered.responses[key]!;
          legacyAnswered.push({ row: answered.row, responses: { [key]: response } });
          const delivered = await respond(response);
          // An app that refused the reply never got the answer: keep it for the next call.
          if (!delivered.ok) {
            throw new ToolGatewayHttpError(502, `${elicitationCall.appName} did not accept the answer to its question. Try the call again.`,
              "mcp_remote_status", { status: delivered.status, connectionId: connection.id, catalogEntryId: entry.id });
          }
          return;
        }
        try {
          await askElicitationRound(elicitationCall, { invocationId, era: "legacy", requestState: null, forms: [{ key: "question", request: form }] });
        } finally {
          await cancel();
        }
      };
      let callRequestId = requestId;
      let callParams: Record<string, unknown> = {
        name: upstreamToolName,
        arguments: parameters,
        ...(elicitationClaim
          ? { inputResponses: elicitationClaim.responses, ...(elicitationClaim.requestState !== null ? { requestState: elicitationClaim.requestState } : {}) }
          : continuation ? { requestState: continuation.requestState } : {}),
      };
      // The guard runs inside this call and the connection is pinned to the
      // address it approved, so an operator-supplied hostname cannot be rebound
      // onto a loopback or metadata address between validation and dispatch
      // (PAP-17098).
      // MCP Tasks are off unless the experimental setting is on; off, the call is exactly as before.
      const tasksOn = await mcpTasksEnabled();
      const toolCallInit = (): RequestInit => ({
        ...mcpHttpRequestInit(requestHeaders, { id: callRequestId, method: "tools/call", params: callParams }, {
          toolInputSchema: entry.inputSchema ?? undefined,
          // Paperclip can wait on a task here, durably (see waitForMcpTask).
          declareTasks: tasksOn,
          progressToken: progressReporter?.token,
          // A person can answer the app's form questions in the task chat.
          elicitationForm: Boolean(elicitationCall),
          declareClientCredentials: usesClientCredentials(connection),
          declareMcpApps,
        }),
        redirect: "manual",
        signal: controller.signal,
      });
      // A stateless server may answer with a task. The same call (request,
      // grant, agent, and task) attaches to an undelivered one instead of
      // sending tools/call again, so retries and recovered runs never repeat work.
      const taskArgumentsIdentity = mcpTaskArgumentsIdentity(parameters);
      // Forwarded caller headers the connection allows (such as a tenant)
      // route the call too, so they are part of a task's identity. Per-run
      // metadata headers and credentials are not: they change on recovery.
      const taskCallerHeaders = mcpTaskCallerHeaders(connection, callerHeaders);
      const taskRoutingIdentity = mcpTaskArgumentsIdentity(taskCallerHeaders);
      // Built from the version a request actually used: a version retry can
      // move a saved legacy connection to stateless MCP mid-call.
      const taskIdentityFor = (headersUsed: Record<string, string>) => {
        const version = mcpProtocolVersionOf(headersUsed);
        return tasksOn && isModernMcpProtocolVersion(version) ? {
          protocolVersion: version,
          requestHash: mcpTaskRequestHash({
            connectionId: connection.id, endpoint: String(endpoint), toolName: upstreamToolName,
            argumentsIdentity: taskArgumentsIdentity, routingIdentity: taskRoutingIdentity,
          }),
          endpointHash: mcpTaskEndpointHash(String(endpoint)),
        } : null;
      };
      const taskIdentity = taskIdentityFor(requestHeaders);
      // This call's hold on a task it starts or attaches to.
      const taskOwner = `call:${invocationId}:${randomUUID()}`;
      const taskTransport = (protocolVersion: string) => mcpTaskTransport({
        protocolVersion,
        refreshable: connection.authKind === "oauth",
        headers: async (forceRefresh: any) => forceRefresh ? buildRemoteHeaders({
          session, connection, callerHeaders,
          credentialHeaders: { ...projectedConnectionHeaders(connection), ...(await resolveCredentialHeaders(session, connection, grant, { forceRefresh: true })) },
        }).headers : headers,
        send: (init: any) => dispatchRemote(endpoint, { ...init, signal: init.signal ?? controller.signal }),
      });
      const waitOnTask = (row: typeof toolMcpTasks.$inferSelect, taskId: string, initial?: McpTaskState) => waitForMcpTask({
        row, owner: taskOwner, taskId, initial, session, tool, invocationId, transport: taskTransport(row.protocolVersion),
        deadline: controller.signal, runSignal: taskSignals.run, callerSignal: taskSignals.caller, execution,
      });
      if (taskIdentity) {
        const attachable = (taskSignals.attachToTaskRecordId ? null : await continuedMcpTask(session, connection, taskIdentity.requestHash))
          ?? await findAttachableMcpTask({
            session, connectionId: connection.id, grant, requestHash: taskIdentity.requestHash,
            rowId: taskSignals.attachToTaskRecordId ?? undefined,
          });
        const attachedTaskId = attachable ? openMcpTaskId(mcpTaskSecret(), mcpTaskScope(attachable), attachable.sealedProviderTaskId) : null;
        if (attachable && !attachedTaskId && attachable.grantId !== grant.id) throw mcpTaskExpiredError();
        if (attachable && attachedTaskId) {
          // Only one caller collects a task at a time; another one waiting on
          // it means this call is told to try again, never handed a copy.
          const claimed = await claimMcpTask(attachable, taskOwner, ms + 15_000, { lastInvocationId: invocationId, runId: session.runId ?? attachable.runId });
          if (!claimed) throw mcpTaskPendingError();
          if (claimed.grantId === grant.id) return await completeRemoteMcpCall(await waitOnTask(claimed, attachedTaskId));
          const original = await storedMcpTaskContext(claimed);
          if ("closed" in original) throw mcpTaskExpiredError();
          return await completeRemoteMcpCall(await waitForMcpTask({
            row: claimed, owner: taskOwner, taskId: original.taskId, session, tool, invocationId, transport: original.transport,
            deadline: controller.signal, runSignal: taskSignals.run, callerSignal: taskSignals.caller, execution,
          }));
        }
      }
      if (taskSignals.attachToTaskRecordId) {
        // The keyed retry's task is no longer collectable here (its grant or
        // endpoint changed): report it rather than start the work again.
        throw mcpTaskExpiredError();
      }
      let response = await dispatchRemote(endpoint, toolCallInit());
      // A stateless server rejects a request it cannot accept before running
      // anything (wrong version, or legacy request shape), so one retry with a
      // supported version is safe.
      // A plain 400 to a stateless request means the server went back to the
      // handshake (it rejected the request shape before running it).
      const modernRejection = await readMcpModernError(response);
      const sentVersion = mcpProtocolVersionOf(requestHeaders);
      const rolledBack = !modernRejection && response.status === 400 && isModernMcpProtocolVersion(sentVersion);
      if (modernRejection || rolledBack) {
        let retryVersion: string | null = null;
        if (modernRejection?.code === MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION && modernRejection.supported) {
          retryVersion = selectMcpProtocolVersion(modernRejection.supported);
        } else if (rolledBack || !isModernMcpProtocolVersion(sentVersion)) {
          forgetMcpProtocolVersion(eraKey);
          retryVersion = await negotiateMcpProtocolVersion({ send: sendForNegotiation, headers, requestId, eraKey });
        }
        // A legacy version only helps when the stateless request was the problem.
        const usable = retryVersion !== null && retryVersion !== sentVersion
          && (isModernMcpProtocolVersion(retryVersion) || isModernMcpProtocolVersion(sentVersion));
        if (usable && rolledBack) {
          // A plain 400 does not prove the tool never ran, so the call is not
          // sent again. Repair the saved version for the next explicit call:
          // a server that refused a stateless request needs the handshake.
          if (!isModernMcpProtocolVersion(retryVersion)) {
            rememberMcpProtocolVersion(eraKey, retryVersion!);
            const saved = await saveMcpNegotiation(db, connection, { mcpProtocolVersion: retryVersion!, mcpSessionRequired: true });
            if (saved) { connection.config = saved.config; connection.transportConfig = saved.transportConfig; }
          }
        } else if (usable) {
          rememberMcpProtocolVersion(eraKey, retryVersion!);
          await persistMcpProtocolVersion(connection, retryVersion!);
          if (mcpSession) forgetMcpHttpSession(mcpSession);
          mcpSession = undefined;
          await response.body?.cancel().catch(() => undefined);
          if (isModernMcpProtocolVersion(retryVersion)) {
            requestHeaders = { ...headers, "MCP-Protocol-Version": retryVersion };
          } else {
            // The same form-capable tool session as a first call (see above).
            const scope = `${connection.id}:grant:${grant.id}:actor:${session.agentId}:elicit-form:${appsScope}:${endpoint}`;
            requestHeaders = await getMcpHttpSession({ scope, send: sendForNegotiation, headers, requestId: `${requestId}-version`, eraKey, elicitationForm: true, declareMcpApps });
            const sessionId = new Headers(requestHeaders).get("mcp-session-id");
            if (sessionId) mcpSession = { scope, headers, sessionId };
          }
          callRequestId = `${requestId}-version`;
          response = await dispatchRemote(endpoint, toolCallInit());
        }
      }
      if (isInsufficientConnectionScope(response)) {
        await response.body?.cancel().catch(() => undefined);
        await markCallHealth("degraded", INSUFFICIENT_CONNECTION_SCOPE_MESSAGE);
        throw new ToolGatewayHttpError(403, INSUFFICIENT_CONNECTION_SCOPE_MESSAGE, "oauth_insufficient_scope", { connectionId: connection.id });
      }
      const oauth = asRecord(asRecord(connection.config)?.oauth);
      if (
        response.status === 401 &&
        connection.authKind === "oauth" &&
        connection.credentialSource === "paperclip_vault" &&
        isPaperclipCloudConnectorStrategy(oauth?.strategy)
      ) {
        resolvedCredentials = await resolveCredentialHeaders(session, connection, grant, { forceRefresh: true });
        credentialHeaders = {
          ...projectedConnectionHeaders(connection), ...resolvedCredentials,
        };
        builtHeaders = buildRemoteHeaders({
          session,
          connection,
          credentialHeaders,
          callerHeaders,
        });
        headers = builtHeaders.headers;
        headerSummary = builtHeaders.summary;
        await requireExplicitRetryAfterOAuthRefresh(response);
      }
      if (
        response.status === 401 &&
        connection.authKind === "oauth" &&
        connection.credentialSource === "paperclip_vault" &&
        !isPaperclipCloudConnectorStrategy(oauth?.strategy) &&
        options.oauthGrantRefresher
      ) {
        resolvedCredentials = await resolveCredentialHeaders(session, connection, grant, { forceRefresh: true });
        credentialHeaders = {
          ...projectedConnectionHeaders(connection), ...resolvedCredentials,
        };
        builtHeaders = buildRemoteHeaders({
          session,
          connection,
          credentialHeaders,
          callerHeaders,
        });
        headers = builtHeaders.headers;
        headerSummary = builtHeaders.summary;
        await requireExplicitRetryAfterOAuthRefresh(response);
      }
      if (response.status === 401 && (isAwsMcpConnection(connection) || isGitHubAppConnection(connection))) {
        // The cached AWS token was refused: mint a fresh one, never replay the call.
        await remintAwsCredentials();
        await requireExplicitRetryAfterOAuthRefresh(response);
      }
      if (
        response.status === 401 &&
        connection.credentialSource === "vercel_connect"
      ) {
        if (!connection.externalCredential || !vercelConnect) {
          throw new ToolGatewayHttpError(
            503,
            "Vercel Connect is not configured",
            "vercel_connect_unavailable",
            {
              connectionId: connection.id,
            },
          );
        }
        const tokenRequest = vercelTokenRequest({
          credential: connection.externalCredential,
          grant,
          connectionId: connection.id,
          companyId: connection.companyId,
        });
        vercelConnect.evict(tokenRequest);
        resolvedCredentials = await resolveCredentialHeaders(session, connection, grant, { forceRefresh: true });
        credentialHeaders = {
          ...projectedConnectionHeaders(connection), ...resolvedCredentials,
        };
        builtHeaders = buildRemoteHeaders({
          session,
          connection,
          credentialHeaders,
          callerHeaders,
        });
        headers = builtHeaders.headers;
        headerSummary = builtHeaders.summary;
        await requireExplicitRetryAfterOAuthRefresh(response);
      }
      const sessionExpired = response.status === 404 && new Headers(requestHeaders).has("mcp-session-id");
      if (sessionExpired) {
        // The next explicit call initializes again. Never replay a tools/call
        // automatically: the failed call may have changed app data.
        if (mcpSession) forgetMcpHttpSession(mcpSession);
      }
      // Record the response headers before the body is read, so a body that
      // fails partway still has its status and content type in the evidence.
      execution.response = {
        httpStatus: response.status,
        contentType: response.headers.get("content-type"),
        bodySizeBytes: 0,
        upstreamRequestId:
          response.headers.get("x-request-id") ??
          response.headers.get("x-zapier-request-id") ??
          response.headers.get("traceparent"),
      };
      const body = response.ok
        ? JSON.stringify(await readMcpHttpResponse(response, callRequestId, {
            maxBytes: MAX_REMOTE_MCP_RESPONSE_BYTES,
            // The call has a deadline (controller), so progress may outlast the total limit.
            limitPerMessage: true,
            onProgress: (progress) => { execution.stream = progress; },
            onNotification: (message) => {
              const update = mcpProgressNotificationOf(message, progressReporter?.token);
              if (update) progressReporter!.report(update);
            },
            onRequest: async (message) => {
              const pending = extractRemoteMcpPending(message);
              if (pending) {
                await retainUpstreamHandoff(invocationId, pending);
                // Defer this interaction to the user. Do not claim that consent
                // was granted or repeat a potentially state-changing tool call.
                await dispatchRemote(endpoint, {
                  method: "POST", headers: mcpHttpRequestHeaders(requestHeaders),
                  body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { action: "cancel" } }),
                });
                throw new ToolGatewayHttpError(409, "This tool needs authorization in the provider.", "provider_interaction_required", { upstreamPending: pending, invocationId });
              }
              const form = message.method === "elicitation/create" ? formElicitationOf(asRecord(message.params) ?? {}) : null;
              if (form) await answerLegacyElicitation(message.id, form);
              else {
                const request = extractMcpElicitationRequest(message);
                if (request) await requestElicitationForRecordedToolCall({ session, tool, invocationId, request });
              }
            },
          }))
        : await readBoundedRemoteResponse(response, (bytes: any) => {
            execution.response!.bodySizeBytes = bytes;
          });
      execution.response.bodySizeBytes = Buffer.byteLength(body, "utf8");
      if (isInsufficientConnectionScope(response, body)) {
        await markCallHealth("degraded", INSUFFICIENT_CONNECTION_SCOPE_MESSAGE);
        throw new ToolGatewayHttpError(403, INSUFFICIENT_CONNECTION_SCOPE_MESSAGE, "oauth_insufficient_scope", {
          connectionId: connection.id, catalogEntryId: entry.id,
        });
      }
      if (!response.ok) {
        // Session expiration is recoverable on an explicit retry. Marking the
        // connection unhealthy here would hide every tool and prevent it.
        if (response.status === 401 || response.status === 403) {
          await markCallHealth("error", "Remote MCP server returned an HTTP error.");
        }
        throw new ToolGatewayHttpError(
          502,
          sessionExpired ? "Remote MCP session expired. Retry the action explicitly to start a new session." : "Remote MCP server returned an HTTP error",
          "mcp_remote_status",
          {
            status: response.status,
            ...(sessionExpired ? { sessionExpired: true } : {}),
            connectionId: connection.id,
            catalogEntryId: entry.id,
            execution,
          },
        );
      }
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        throw new ToolGatewayHttpError(
          502,
          "Remote MCP server returned invalid JSON",
          "mcp_remote_invalid_json",
          {
            connectionId: connection.id,
            catalogEntryId: entry.id,
            execution,
          },
        );
      }
      const payloadRecord = asRecord(payload);
      if (!payloadRecord) throw malformedRemoteMcpResponse();
      // The server has answered this attempt, so saved multi round-trip input is
      // spent (a new input request saves its own below). A rejected attempt,
      // such as a 401 before an OAuth refresh, keeps it for the explicit retry.
      if (continuation) mcpContinuations.delete(continuationKey);
      // The app answered this call. If it asks a new form round, the answered
      // round is spent together with saving that one (askElicitationRound).
      const nextInput = mcpInputRequired(asRecord(payloadRecord.result));
      const asksNextForms = Boolean(nextInput && Object.values(nextInput.inputRequests).length
        && Object.values(nextInput.inputRequests).every((request) => request.method === "elicitation/create" && formElicitationOf(request.params)));
      if (elicitationClaim && !asksNextForms) {
        const sent = elicitationClaim;
        elicitationClaim = null;
        await settleElicitationRound(sent.row, elicitationCall!, sent.responses, invocationId);
      }
      // The older app finished the call: the answers it used are spent.
      for (const used of legacyAnswered.splice(0)) await settleElicitationRound(used.row, elicitationCall!, used.responses, invocationId);
      const upstreamPending = extractRemoteMcpPending(payloadRecord, String(connection.config.sourceTemplateKey ?? ""), entry.toolName);
      emitAggregatorAppRequestsFromToolCall({
        companyId: session.companyId,
        provider: connection.config.sourceTemplateKey,
        toolName: entry.toolName,
        parameters,
        response: payloadRecord,
        origin: session.agentId ? "agent" : session.actorType === "user" ? "user" : null,
        pendingAuthorization: upstreamPending?.kind === "authorization",
      });
      if (upstreamPending) {
        await retainUpstreamHandoff(invocationId, upstreamPending);
        throw new ToolGatewayHttpError(409, "Complete the provider's authorization or approval before continuing. The original call has not been replayed.", "provider_interaction_required", { upstreamPending, invocationId });
      }
      const topLevelElicitation = extractMcpElicitationRequest(payloadRecord);
      if (topLevelElicitation) {
        await requestElicitationForRecordedToolCall({
          session,
          tool,
          invocationId,
          request: topLevelElicitation,
        });
      }
      if (payloadRecord.error !== undefined) {
        // The remote response is complete. Screening has its own classifier
        // deadline; it must not turn a received protocol error into a timeout.
        clearTimeout(timer);
        const errorRecord = asRecord(payloadRecord.error);
        throw new ToolGatewayHttpError(
          502,
          await mcpErrorMessage("Remote MCP server returned an error", payloadRecord.error,
            { ...requestHeaders, ...headers, ...credentialHeaders }, [
              ...collectSensitiveStringValues(parameters), ...Object.values(resolvedCredentials),
              ...mcpErrorRequestSecrets(new URL(endpoint).searchParams),
            ] as string[], resultClassifier(session, tool, invocationId, {
              signal: taskSignals.caller, approvedAction: Boolean(session.approvedInvocationId),
            }), async (finding) => {
              await writeAudit({ session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
                action: "tool_gateway.call_failed", details: { tool: tool.name, connectionId: connection.id, invocationId,
                  reasonCode: finding.reasonCode, findings: finding.findings, promptInjection: finding.detectorMetadata } });
            }),
          "remote_mcp_error",
          {
            code:
              typeof errorRecord?.code === "number" ? errorRecord.code : null,
            connectionId: connection.id,
            catalogEntryId: entry.id,
            execution,
          },
        );
      }
      if (!Object.prototype.hasOwnProperty.call(payloadRecord, "result")) {
        throw malformedRemoteMcpResponse();
      }
      if (asRecord(payloadRecord.result)?.resultType === "task") {
        // Only a stateless call declared tasks, and the server must send a
        // well-formed task; anything else is not a result Paperclip can use.
        const created = mcpCreatedTask(payloadRecord.result);
        const usedIdentity = taskIdentityFor(requestHeaders);
        if (!created || !usedIdentity) throw malformedRemoteMcpResponse();
        const row = await createMcpTaskRecord({
          session, connection, grant, catalogToolName: entry.toolName, invocationId,
          requestHash: usedIdentity.requestHash, argumentsIdentity: taskArgumentsIdentity, endpointHash: usedIdentity.endpointHash,
          callerHeaders: taskCallerHeaders,
          protocolVersion: usedIdentity.protocolVersion, state: created, owner: taskOwner, leaseMs: ms + 15_000,
        });
        return await completeRemoteMcpCall(await waitOnTask(row, created.taskId, created));
      }
      const inputRequired = mcpInputRequired(payloadRecord.result);
      if (inputRequired) {
        // Stateless servers ask for input by returning it as a result. The call
        // is retried later, with the answers and the server's opaque state.
        // Form questions alone go to a person in the task chat; the repeated
        // call carries their answers (see collectElicitationRound).
        const forms = Object.entries(inputRequired.inputRequests).flatMap(([key, request]) => {
          const form = request.method === "elicitation/create" ? formElicitationOf(request.params) : null;
          return form ? [{ key, request: form }] : [];
        });
        if (elicitationCall && forms.length && forms.length === Object.keys(inputRequired.inputRequests).length) {
          const spend = elicitationClaim ?? undefined;
          // From here the answered round is spent with the next one saved; never released.
          elicitationClaim = null;
          await askElicitationRound(elicitationCall, { invocationId, era: "modern", requestState: inputRequired.requestState, forms, spend });
        }
        const pending = mcpInputRequiredPending(inputRequired);
        if (!pending.answerable) {
          throw new ToolGatewayHttpError(
            409,
            "This app needs information Paperclip can't collect yet. Complete the step in the app, then try again.",
            "provider_input_required",
            { connectionId: connection.id, catalogEntryId: entry.id, execution },
          );
        }
        if (pending.retryState) mcpContinuations.set(continuationKey, { requestState: pending.retryState }, MCP_CONTINUATION_TTL_MS);
        if (pending.upstreamPending) {
          await retainUpstreamHandoff(invocationId, pending.upstreamPending);
          throw new ToolGatewayHttpError(409, "Complete the provider's authorization or approval before continuing. The original call has not been replayed.", "provider_interaction_required", { upstreamPending: pending.upstreamPending, invocationId });
        }
        throw new ToolGatewayHttpError(
          409,
          "The app asked for this action to be tried again. Retry it to continue.",
          "provider_retry_requested",
          { connectionId: connection.id, catalogEntryId: entry.id, execution },
        );
      }
      return await completeRemoteMcpCall(payloadRecord.result);
      // A provider's final tool result, whether it came back directly or from a task.
      async function completeRemoteMcpCall(callResult: unknown): Promise<RemoteHttpExecutionResult> {
        const resultElicitation = extractMcpElicitationRequest(callResult);
        if (resultElicitation) {
          await requestElicitationForRecordedToolCall({
            session,
            tool,
            invocationId,
            request: resultElicitation,
          });
        }
        const connectionMethodKey = connection.config.connectionMethodKey ?? connection.transportConfig.connectionMethodKey;
        const result = normalizeMcpToolResult(
          callResult,
          "mcp_http",
          false,
          sourceTemplateKey,
          sourceTemplateKey === "github"
            ? { connectionMethodKey, githubGrant: grant.providerTenant?.github, toolName: entry.toolName, parameters }
            : undefined,
        );
        const githubTarget = isGitHubAccessErrorCode(result.errorCode)
          ? extractGitHubTarget(entry.toolName, parameters)
          : null;
        const suspendedOwner = result.errorCode === "github_app_installation_suspended"
          && connectionMethodKey === "managed"
          ? suspendedManagedGitHubOwner(
              grant.providerTenant?.github,
              githubTarget ?? extractGitHubTarget(entry.toolName, parameters, result.content),
            )
          : null;
        const failureInstructions = isGitHubAccessErrorCode(result.errorCode)
          ? githubAccessErrorInstructions(
              result.errorCode,
              entry.toolName,
              connectionMethodKey,
              result.errorCode === "github_repo_outside_app_installations"
                ? githubTarget
                : null,
              result.errorCode === "github_repo_outside_app_installations"
                ? grant.providerTenant?.github?.installationOwnerLogins
                : undefined,
              suspendedOwner ? { suspendedOwner } : undefined,
            )
          : undefined;
        await markCallHealth(
          "ok",
          "Remote MCP server responded to tools/call.",
        );
        const errorDetails = workspaceTarget?.transport === "google_mcp" && result.data.isError ? googleWorkspaceMcpErrorDetails(callResult, { readOnly: tool.risk === "read" }) : undefined;
        return { result, sourceTemplateKey, ...(errorDetails ? { errorDetails } : {}), failureInstructions, headerSummary, execution };
      }
    } catch (error) {
      // The app never got the answers this call carried: the next identical call sends them.
      if (elicitationClaim) await releaseElicitationRound(elicitationClaim.row).catch(() => undefined);
      for (const used of legacyAnswered.splice(0)) await releaseElicitationRound(used.row).catch(() => undefined);
      execution.error = remoteHttpErrorEvidence(error);
      execution.deadline = { timeoutMs: ms, aborted: controller.signal.aborted };
      if (execution.response && execution.stream) execution.response.bodySizeBytes = execution.stream.bytesReceived;
      // A deliberate workflow stop, such as a tool question for the user, keeps
      // its own reason even when the deadline passes while it is recorded.
      if (error instanceof ToolGatewayHttpError && REMOTE_TOOL_CALL_WORKFLOW_REASON_CODES.has(error.reasonCode)) {
        throw new ToolGatewayHttpError(error.status, error.message, error.reasonCode, {
          ...error.details,
          execution: error.details.execution ?? execution,
        });
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        if (mcpSession) forgetMcpHttpSession(mcpSession);
        execution.failureKind = "invocation_timeout";
        const timeoutMessage = workspaceTarget?.write
          ? "The Google action timed out. The change may or may not have been made; check before trying again."
          : "Remote MCP tool call timed out";
        throw new ToolGatewayHttpError(504, timeoutMessage, "tool_timeout", {
          connectionId: connection.id, catalogEntryId: entry.id, execution, failureKind: "invocation_timeout",
        });
      }
      if (error instanceof McpHttpResponseError) {
        execution.failureKind = "protocol_failure";
        const failure = error.reason === "too_large" ? responseTooLargeError()
          : error.reason === "malformed_response" ? malformedRemoteMcpResponse()
          : new ToolGatewayHttpError(502, "Remote MCP server returned invalid JSON", "mcp_remote_invalid_json");
        // These describe one response body, not the connection: the server
        // answered with HTTP 2xx. Marking the connection unhealthy would hide
        // every tool, and only a successful call restores health.
        // The reader may have cancelled the stream partway, and the server can
        // then drop its session. Start a fresh session on the next call.
        if (mcpSession) forgetMcpHttpSession(mcpSession);
        throw new ToolGatewayHttpError(failure.status, failure.message, failure.reasonCode, {
          ...failure.details, connectionId: connection.id, catalogEntryId: entry.id, execution,
        });
      }
      if (error instanceof RailwayError) {
        throw new ToolGatewayHttpError(error.status, error.message, error.code, { connectionId: connection.id, catalogEntryId: entry.id, execution });
      }
      if (error instanceof ToolGatewayHttpError) {
        const failureKind = remoteToolCallFailureKind(error.reasonCode);
        if (failureKind) execution.failureKind = failureKind;
        throw new ToolGatewayHttpError(
          error.status,
          error.message,
          error.reasonCode,
          {
            ...error.details,
            execution: error.details.execution ?? execution,
          },
        );
      }
      execution.failureKind = "transport_failure";
      if (error instanceof McpHttpInitializationError && (error.status === 401 || error.status === 403)) {
        await markCallHealth("error", "Remote MCP session authorization failed.");
      }
      if (mcpSession) forgetMcpHttpSession(mcpSession);
      throw new ToolGatewayHttpError(
        502,
        "Remote MCP tool call failed",
        "mcp_remote_fetch_failed",
        {
          connectionId: connection.id,
          catalogEntryId: entry.id,
          execution,
        },
      );
    } finally {
      clearTimeout(timer);
      progressReporter?.finish();
    }
  }
  return { executeRemoteHttpTool };
}
