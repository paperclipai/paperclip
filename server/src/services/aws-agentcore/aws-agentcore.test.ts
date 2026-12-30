import { crc32 } from "node:zlib";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AwsAgentCoreClient,
  AwsEventStreamDecoder,
  AwsStsCredentialCache,
  buildAwsAgentCoreRoleSetup,
  canonicalizeSigV4Path,
  canonicalizeSigV4Query,
  signAwsBedrockProxyClaims,
  signAwsSigV4Request,
  startAwsBedrockInferenceProxy,
  streamAuthenticatedAwsBedrockProxyRequest,
  verifyAwsBedrockProxyClaims,
} from "./index.js";

function encodeAwsEventStreamFrame(
  headers: Record<string, string>,
  payload: Buffer,
): Buffer {
  const headerChunks: Buffer[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const nameBuf = Buffer.from(name, "utf8");
    const valBuf = Buffer.from(value, "utf8");
    const hdr = Buffer.alloc(1 + nameBuf.length + 1 + 2 + valBuf.length);
    hdr[0] = nameBuf.length;
    nameBuf.copy(hdr, 1);
    hdr[1 + nameBuf.length] = 7; // string header type
    hdr.writeUInt16BE(valBuf.length, 2 + nameBuf.length);
    valBuf.copy(hdr, 4 + nameBuf.length);
    headerChunks.push(hdr);
  }
  const headersBuf = Buffer.concat(headerChunks);
  const totalLen = 12 + headersBuf.length + payload.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(totalLen, 0);
  prelude.writeUInt32BE(headersBuf.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude) >>> 0, 0);
  const withoutMsgCrc = Buffer.concat([
    prelude,
    preludeCrc,
    headersBuf,
    payload,
  ]);
  const msgCrc = Buffer.alloc(4);
  msgCrc.writeUInt32BE(crc32(withoutMsgCrc) >>> 0, 0);
  return Buffer.concat([withoutMsgCrc, msgCrc]);
}

describe("AWS Bedrock & AgentCore core services — SigV4, EventStream, STS cache, and Bedrock proxy", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("double-encodes pre-escaped AgentCore Runtime ARN path segments for non-S3 SigV4 signing", () => {
    const encodedArn = encodeURIComponent(
      "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-abc123",
    );
    const rawPath = `/runtimes/${encodedArn}/invocations`;
    const canonical = canonicalizeSigV4Path(rawPath, false);
    expect(canonical).toContain("%253A");
    expect(canonical).toContain("%252F");

    const query = canonicalizeSigV4Query(
      new URLSearchParams({ b: "2", a: "hello world" }),
    );
    expect(query).toBe("a=hello%20world&b=2");

    const signed = signAwsSigV4Request({
      method: "POST",
      url: `https://bedrock-agentcore.us-east-1.amazonaws.com${rawPath}?qualifier=DEFAULT`,
      region: "us-east-1",
      service: "bedrock-agentcore",
      headers: { "content-type": "application/json" },
      body: '{"prompt":"hi"}',
      credentials: {
        accessKeyId: "AKIAEXAMPLE123456789",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        sessionToken: "AQoEXAMPLETOKEN",
      },
      now: new Date("2026-05-01T12:00:00.000Z"),
    });
    expect(signed.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456789\/20260501\/us-east-1\/bedrock-agentcore\/aws4_request/,
    );
    expect(signed["x-amz-security-token"]).toBe("AQoEXAMPLETOKEN");
  });

  it("decodes AWS binary eventstream frames split across arbitrary 3-byte TCP boundaries", () => {
    const frame1 = encodeAwsEventStreamFrame(
      { ":message-type": "event", ":event-type": "chunk" },
      Buffer.from(
        JSON.stringify({
          bytes: Buffer.from(
            JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hello " },
            }),
          ).toString("base64"),
        }),
      ),
    );
    const frame2 = encodeAwsEventStreamFrame(
      { ":message-type": "event", ":event-type": "chunk" },
      Buffer.from(
        JSON.stringify({
          bytes: Buffer.from(
            JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Bedrock!" },
            }),
          ).toString("base64"),
        }),
      ),
    );
    const combined = Buffer.concat([frame1, frame2]);

    const decoder = new AwsEventStreamDecoder();
    const collected = [];
    for (let offset = 0; offset < combined.length; offset += 3) {
      collected.push(...decoder.push(combined.subarray(offset, offset + 3)));
    }
    expect(collected).toHaveLength(2);
    expect(collected[0]!.headers[":event-type"]).toBe("chunk");
    const parsed0 = JSON.parse(collected[0]!.payload.toString("utf8"));
    const inner0 = JSON.parse(Buffer.from(parsed0.bytes, "base64").toString("utf8"));
    expect(inner0.delta.text).toBe("Hello ");
  });

  it("caches OIDC STS credentials without background timers, deduplicates concurrent refreshes, and builds least-privilege CloudFormation setup", async () => {
    let stsCallCount = 0;
    let nowMs = 1_700_000_000_000;
    const cache = new AwsStsCredentialCache({
      now: () => nowMs,
      transport: {
        assumeRoleWithWebIdentity: async () => {
          stsCallCount += 1;
          return {
            accessKeyId: `ASIAFAKEKEY00000000${stsCallCount}`,
            secretAccessKey: `secret-${stsCallCount}`,
            sessionToken: `token-${stsCallCount}`,
            expiration: new Date(nowMs + 3600_000),
          };
        },
        assumeRole: async () => {
          throw new Error("unexpected assumeRole call");
        },
      },
    });

    const reqInput = {
      companyId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      connectionName: "Company AWS",
      secretRevisionOrHash: "v1-e1",
      region: "us-east-1",
      authMode: "iam_role_oidc" as const,
      roleArn: "arn:aws:iam::123456789012:role/paperclip-aws-agentcore",
      expectedIssuer: "https://paperclip.example.com/oidc/companies/11111111-1111-4111-8111-111111111111",
      signConnectionToken: async () => ({
        token: "eyJhbGciOiJSUzI1NiJ9.fake.jwt",
        expiresAt: new Date(nowMs + 300_000).toISOString(),
        issuer: "https://paperclip.example.com/oidc/companies/11111111-1111-4111-8111-111111111111",
      }),
    };

    const [first, second] = await Promise.all([
      cache.getCredentials(reqInput),
      cache.getCredentials(reqInput),
    ]);
    expect(stsCallCount).toBe(1);
    expect(first.accessKeyId).toBe("ASIAFAKEKEY000000001");
    expect(second.accessKeyId).toBe("ASIAFAKEKEY000000001");

    // Advance inside refresh window -> triggers background or demand refresh cleanly
    nowMs += 3500_000;
    const refreshed = await cache.getCredentials(reqInput, {
      minRemainingMs: 600_000,
    });
    expect(stsCallCount).toBe(2);
    expect(refreshed.accessKeyId).toBe("ASIAFAKEKEY000000002");

    const setup = buildAwsAgentCoreRoleSetup({
      issuer: "https://paperclip.example.com/oidc/companies/11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      region: "us-east-1",
      s3Bucket: "acme-paperclip-sandboxes",
    });
    expect(setup.subject).toBe("connection:22222222-2222-4222-8222-222222222222");
    expect(setup.cloudFormationTemplate).toContain("AssumeRoleWithWebIdentity");
    expect(setup.cloudFormationTemplate).toContain("bedrock-agentcore:InvokeAgentRuntime");
    expect(setup.cloudFormationTemplate).toContain("acme-paperclip-sandboxes");
  });

  it("proxies OpenAI Responses (clamping max_output_tokens < 16 to 16) and translates Bedrock Anthropic eventstream into Anthropic SSE", async () => {
    let observedOpenAiBody = null as Record<string, unknown> | null;
    let observedBedrockAuth = "";

    const fakeBedrockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      observedBedrockAuth = String(req.headers.authorization ?? "");

      if (req.url?.startsWith("/openai/v1/responses")) {
        observedOpenAiBody = JSON.parse(bodyStr);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: [DONE]\n\n');
        return;
      }

      if (req.url?.includes("/invoke-with-response-stream")) {
        const frameStart = encodeAwsEventStreamFrame(
          { ":message-type": "event", ":event-type": "chunk" },
          Buffer.from(
            JSON.stringify({
              bytes: Buffer.from(
                JSON.stringify({
                  type: "message_start",
                  message: { id: "msg_1", role: "assistant", usage: { input_tokens: 10, output_tokens: 0 } },
                }),
              ).toString("base64"),
            }),
          ),
        );
        const frameDelta = encodeAwsEventStreamFrame(
          { ":message-type": "event", ":event-type": "chunk" },
          Buffer.from(
            JSON.stringify({
              bytes: Buffer.from(
                JSON.stringify({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "Claude via Bedrock!" },
                }),
              ).toString("base64"),
            }),
          ),
        );
        const frameStop = encodeAwsEventStreamFrame(
          { ":message-type": "event", ":event-type": "chunk" },
          Buffer.from(
            JSON.stringify({
              bytes: Buffer.from(JSON.stringify({ type: "message_stop" })).toString("base64"),
            }),
          ),
        );
        res.writeHead(200, { "Content-Type": "application/vnd.amazon.eventstream" });
        res.end(Buffer.concat([frameStart, frameDelta, frameStop]));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => fakeBedrockServer.listen(0, "127.0.0.1", () => resolve()));
    servers.push(fakeBedrockServer);
    const addr = fakeBedrockServer.address() as { port: number };
    const fakeOrigin = `http://127.0.0.1:${addr.port}`;

    const cache = new AwsStsCredentialCache();
    const started = await startAwsBedrockInferenceProxy({
      bedrockRuntimeOrigin: fakeOrigin,
      pathPrefix: "/openai/v1",
      region: "us-east-1",
      credentialCache: cache,
      credentialRequest: {
        companyId: "11111111-1111-4111-8111-111111111111",
        connectionId: "22222222-2222-4222-8222-222222222222",
        connectionName: "AWS Test",
        secretRevisionOrHash: "static-1",
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
    });

    try {
      const resp = await fetch(`${started.baseUrl}/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${started.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.openai.gpt-6-luna",
          input: "ping",
          max_output_tokens: 1,
          stream: true,
        }),
      });
      expect(resp.status).toBe(200);
      expect(await resp.text()).toContain("response.output_text.delta");
      expect(observedOpenAiBody?.max_output_tokens).toBe(16);
      expect(observedBedrockAuth).toContain("AWS4-HMAC-SHA256");
    } finally {
      await started.release();
    }

    // Verify local proxy rejects non-object JSON payloads (such as `null`) with 400 without crashing,
    // and enforces live `verifyAccess` revocations with 401 before forwarding requests!
    let grantActive = true;
    const localAnthropicProxy = await startAwsBedrockInferenceProxy({
      bedrockRuntimeOrigin: fakeOrigin,
      pathPrefix: "/anthropic",
      region: "us-east-1",
      credentialCache: cache,
      verifyAccess: async () => {
        if (!grantActive) {
          throw new Error("Grant revoked");
        }
      },
      credentialRequest: {
        companyId: "11111111-1111-4111-8111-111111111111",
        connectionId: "22222222-2222-4222-8222-222222222222",
        connectionName: "AWS Test",
        secretRevisionOrHash: "static-1",
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
    });
    try {
      const nullBodyResp = await fetch(`${localAnthropicProxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": localAnthropicProxy.apiKey,
          "Content-Type": "application/json",
        },
        body: "null",
      });
      expect(nullBodyResp.status).toBe(400);

      grantActive = false;
      const revokedResp = await fetch(`${localAnthropicProxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": localAnthropicProxy.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(revokedResp.status).toBe(401);
    } finally {
      await localAnthropicProxy.release();
    }

    // Verify stateless multi-replica proxy token signing & Anthropic eventstream->SSE
    const proxyClaims = {
      v: 1 as const,
      proxyId: "33333333-3333-4333-8333-333333333333",
      companyId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      grantId: "44444444-4444-4444-8444-444444444444",
      secretId: null,
      secretEpoch: null,
      runId: "55555555-5555-4555-8555-555555555555",
      pathPrefix: "/anthropic" as const,
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const signedToken = signAwsBedrockProxyClaims(proxyClaims);
    const verified = verifyAwsBedrockProxyClaims(
      proxyClaims.proxyId,
      signedToken,
      Date.now(),
    );
    expect(verified?.connectionId).toBe(proxyClaims.connectionId);

    const anthropicProxyServer = http.createServer(async (req, res) => {
      await streamAuthenticatedAwsBedrockProxyRequest({
        req,
        res,
        pathPrefix: "/anthropic",
        relativeSubpath: "/v1/messages",
        querySuffix: "",
        bedrockRuntimeOrigin: fakeOrigin,
        region: "us-east-1",
        upstreamFetch: globalThis.fetch,
        credentialCache: cache,
        credentialRequest: {
          companyId: proxyClaims.companyId,
          connectionId: proxyClaims.connectionId,
          connectionName: "AWS Test",
          secretRevisionOrHash: "static-1",
          region: "us-east-1",
          authMode: "iam_access_key",
          accessKeyId: "AKIAEXAMPLE123456789",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        },
      });
    });
    await new Promise<void>((resolve) => anthropicProxyServer.listen(0, "127.0.0.1", () => resolve()));
    servers.push(anthropicProxyServer);
    const anthropicPort = (anthropicProxyServer.address() as { port: number }).port;

    const claudeResp = await fetch(`http://127.0.0.1:${anthropicPort}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        max_tokens: 64,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(claudeResp.status).toBe(200);
    const sseText = await claudeResp.text();
    expect(sseText).toContain("event: message_start");
    expect(sseText).toContain("Claude via Bedrock!");
    expect(sseText).toContain("event: message_stop");
  });

  it("runs preflight discovery against STS GetCallerIdentity, Bedrock ListInferenceProfiles, and AgentCore POST /runtimes/", async () => {
    const fakeAws = http.createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          `<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:sts::123456789012:assumed-role/paperclip-role/session</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`,
        );
        return;
      }
      if (req.url?.startsWith("/inference-profiles")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            inferenceProfileSummaries: [
              {
                inferenceProfileId: "us.openai.gpt-6-luna",
                inferenceProfileName: "OpenAI GPT-6 Luna (US)",
                status: "ACTIVE",
                type: "SYSTEM_DEFINED",
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/runtimes/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            agentRuntimes: [
              {
                agentRuntimeArn:
                  "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands_triage-abc123",
                agentRuntimeId: "strands_triage-abc123",
                agentRuntimeName: "strands_triage",
                agentRuntimeVersion: "2",
                status: "READY",
                description: "Native Strands triage agent",
                protocolConfiguration: { serverProtocol: "HTTP" },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => fakeAws.listen(0, "127.0.0.1", () => resolve()));
    servers.push(fakeAws);
    const origin = `http://127.0.0.1:${(fakeAws.address() as { port: number }).port}`;

    const client = new AwsAgentCoreClient(
      {
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
      },
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      { companyId: "11111111-1111-4111-8111-111111111111" },
      {
        awsOriginsForTest: {
          stsOrigin: origin,
          bedrockControlOrigin: origin,
          agentCoreControlOrigin: origin,
        },
      },
    );

    const preflight = await client.preflight();
    expect(preflight.ok).toBe(true);
    expect(preflight.accountId).toBe("123456789012");
    expect(preflight.models.map((m) => m.id)).toContain("us.openai.gpt-6-luna");
    expect(preflight.runtimes).toHaveLength(1);
    expect(preflight.runtimes[0]!.name).toBe("strands_triage");
    expect(preflight.runtimes[0]!.protocols).toEqual(["invocations"]);
  });

  it("hydrates GetAgentRuntime protocol details beyond index 25 with bounded concurrency and keeps unknown protocols selectable", async () => {
    const fakeControl = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/runtimes/")) {
        const items = Array.from({ length: 30 }, (_, i) => ({
          agentRuntimeArn: `arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/rt_${i}-abc`,
          agentRuntimeId: `rt_${i}-abc`,
          agentRuntimeName: `rt_${i}`,
          agentRuntimeVersion: "1",
          status: "READY",
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agentRuntimes: items }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/runtimes/rt_29-abc/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            protocolConfiguration: { serverProtocol: "A2A" },
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/runtimes/rt_0-abc/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            protocolConfiguration: { serverProtocol: "HTTP" },
          }),
        );
        return;
      }
      res.writeHead(500);
      res.end();
    });

    await new Promise<void>((resolve) =>
      fakeControl.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(fakeControl);
    const origin = `http://127.0.0.1:${(fakeControl.address() as { port: number }).port}`;

    const client = new AwsAgentCoreClient(
      {
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
      },
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      { companyId: "11111111-1111-4111-8111-111111111111" },
      { awsOriginsForTest: { agentCoreControlOrigin: origin } },
    );

    const runtimes = await client.listRuntimes();
    expect(runtimes).toHaveLength(30);
    const rt0 = runtimes.find((r) => r.name === "rt_0")!;
    const rt1 = runtimes.find((r) => r.name === "rt_1")!;
    const rt29 = runtimes.find((r) => r.name === "rt_29")!;
    expect(rt0.protocols).toEqual(["invocations"]);
    expect(rt1.protocols).toEqual(["invocations", "a2a"]);
    expect(rt29.protocols).toEqual(["a2a"]);

    // Verify shared enrichment deadline stops slow GetAgentRuntime detail fetches early and returns unknown protocols selectable
    const slowControl = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/runtimes/")) {
        const items = Array.from({ length: 24 }, (_, i) => ({
          agentRuntimeArn: `arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/slow_${i}-abc`,
          agentRuntimeId: `slow_${i}-abc`,
          agentRuntimeName: `slow_${i}`,
          agentRuntimeVersion: "1",
          status: "READY",
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agentRuntimes: items }));
        return;
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ protocolConfiguration: { serverProtocol: "A2A" } }));
        }
      }, 250);
    });
    await new Promise<void>((resolve) =>
      slowControl.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(slowControl);
    const slowOrigin = `http://127.0.0.1:${(slowControl.address() as { port: number }).port}`;
    const deadlineClient = new AwsAgentCoreClient(
      {
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
      },
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      { companyId: "11111111-1111-4111-8111-111111111111" },
      {
        timeoutMs: 120,
        awsOriginsForTest: { agentCoreControlOrigin: slowOrigin },
      },
    );
    const startedAt = Date.now();
    const slowRuntimes = await deadlineClient.listRuntimes();
    const elapsedMs = Date.now() - startedAt;
    expect(slowRuntimes).toHaveLength(24);
    expect(elapsedMs).toBeLessThan(350);
    expect(slowRuntimes[23]!.protocols).toEqual(["invocations", "a2a"]);
  });

  it("includes Bedrock Responses API project/* resources and GetInvoke/DeleteInvoke permissions in generated CloudFormation role setup", () => {
    const setup = buildAwsAgentCoreRoleSetup({
      issuer: "https://paperclip.example.com/oidc/companies/11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      region: "us-east-1",
      s3Bucket: "example-byoc-bucket",
    });
    const statements = setup.permissionsPolicy.Statement as Array<{
      Sid?: string;
      Action?: string[];
      Resource?: string | string[];
    }>;
    const discovery = statements.find((s) => s.Sid === "PaperclipBedrockDiscovery");
    expect(discovery?.Action).toContain("bedrock:CallWithBearerToken");
    expect(discovery?.Resource).toBe("*");

    const inference = statements.find((s) => s.Sid === "PaperclipBedrockInference");
    expect(inference?.Action).toEqual(
      expect.arrayContaining([
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:GetInvoke",
        "bedrock:DeleteInvoke",
      ]),
    );
    expect(inference?.Resource).toEqual(
      expect.arrayContaining([
        "arn:aws:bedrock:*::foundation-model/*",
        "arn:aws:bedrock:*:*:inference-profile/*",
        "arn:aws:bedrock:*:*:application-inference-profile/*",
        "arn:aws:bedrock:*:*:project/*",
        "arn:aws:bedrock:*:*:default-prompt-router/*",
      ]),
    );
  });

  it("applies AWS_*_ENDPOINT_OVERRIDE environment variables to AwsAgentCoreClient endpoints when loopback test mode is active", () => {
    const prevAllow = process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT;
    const prevSts = process.env.AWS_STS_ENDPOINT_OVERRIDE;
    const prevBedrock = process.env.AWS_BEDROCK_ENDPOINT_OVERRIDE;
    const prevBedrockRt = process.env.AWS_BEDROCK_RUNTIME_ENDPOINT_OVERRIDE;
    const prevAcCtrl = process.env.AWS_AGENTCORE_CONTROL_ENDPOINT_OVERRIDE;
    const prevAcRt = process.env.AWS_AGENTCORE_ENDPOINT_OVERRIDE;
    try {
      process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT = "1";
      process.env.AWS_STS_ENDPOINT_OVERRIDE = "http://127.0.0.1:4101/";
      process.env.AWS_BEDROCK_ENDPOINT_OVERRIDE = "http://127.0.0.1:4102/";
      process.env.AWS_BEDROCK_RUNTIME_ENDPOINT_OVERRIDE = "http://127.0.0.1:4103/";
      process.env.AWS_AGENTCORE_CONTROL_ENDPOINT_OVERRIDE = "http://127.0.0.1:4104/";
      process.env.AWS_AGENTCORE_ENDPOINT_OVERRIDE = "http://127.0.0.1:4105/";

      const client = new AwsAgentCoreClient(
        {
          region: "us-east-1",
          authMode: "iam_access_key",
          accessKeyId: "AKIAEXAMPLE123456789",
        },
        "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      );
      expect(client.endpoints).toMatchObject({
        stsOrigin: "http://127.0.0.1:4101",
        bedrockControlOrigin: "http://127.0.0.1:4102",
        bedrockRuntimeOrigin: "http://127.0.0.1:4103",
        agentCoreControlOrigin: "http://127.0.0.1:4104",
        agentCoreRuntimeOrigin: "http://127.0.0.1:4105",
      });
    } finally {
      if (prevAllow === undefined) delete process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT;
      else process.env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT = prevAllow;
      if (prevSts === undefined) delete process.env.AWS_STS_ENDPOINT_OVERRIDE;
      else process.env.AWS_STS_ENDPOINT_OVERRIDE = prevSts;
      if (prevBedrock === undefined) delete process.env.AWS_BEDROCK_ENDPOINT_OVERRIDE;
      else process.env.AWS_BEDROCK_ENDPOINT_OVERRIDE = prevBedrock;
      if (prevBedrockRt === undefined) delete process.env.AWS_BEDROCK_RUNTIME_ENDPOINT_OVERRIDE;
      else process.env.AWS_BEDROCK_RUNTIME_ENDPOINT_OVERRIDE = prevBedrockRt;
      if (prevAcCtrl === undefined) delete process.env.AWS_AGENTCORE_CONTROL_ENDPOINT_OVERRIDE;
      else process.env.AWS_AGENTCORE_CONTROL_ENDPOINT_OVERRIDE = prevAcCtrl;
      if (prevAcRt === undefined) delete process.env.AWS_AGENTCORE_ENDPOINT_OVERRIDE;
      else process.env.AWS_AGENTCORE_ENDPOINT_OVERRIDE = prevAcRt;
    }
  });

  it("translates OpenAI tools, prior tool calls/results, and streams ConverseStream eventstream chunks incrementally", async () => {
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    const cache = new AwsStsCredentialCache({
      now: () => 1_700_000_000_000,
    });
    const proxy = await startAwsBedrockInferenceProxy({
      credentialCache: cache,
      credentialRequest: {
        companyId: "11111111-1111-4111-8111-111111111111",
        connectionId: "22222222-2222-4222-8222-222222222222",
        connectionName: "Test AWS",
        secretRevisionOrHash: "rev-1",
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      region: "us-east-1",
      bedrockRuntimeOrigin: "https://bedrock-runtime.us-east-1.amazonaws.com",
      pathPrefix: "/openai/v1",
      upstreamFetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        const bodyBytes = init?.body as Uint8Array;
        const parsed = JSON.parse(Buffer.from(bodyBytes).toString("utf8")) as Record<
          string,
          unknown
        >;
        capturedBodies.push({ url: urlStr, body: parsed });

        if (urlStr.endsWith("/converse")) {
          return new Response(
            JSON.stringify({
              output: {
                message: {
                  role: "assistant",
                  content: [
                    {
                      toolUse: {
                        toolUseId: "call_bed_2",
                        name: "read_status",
                        input: { service: "api" },
                      },
                    },
                  ],
                },
              },
              stopReason: "tool_use",
              usage: { inputTokens: 25, outputTokens: 12, totalTokens: 37 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (urlStr.endsWith("/converse-stream")) {
          const msgs = (parsed.messages as Array<{ content?: Array<{ text?: string }> }>) ?? [];
          const promptText = msgs[0]?.content?.[0]?.text ?? "";
          if (promptText.includes("TRUNCATE_BEFORE_STOP")) {
            const partialFrames = Buffer.concat([
              encodeAwsEventStreamFrame(
                { ":message-type": "event", ":event-type": "messageStart" },
                Buffer.from(JSON.stringify({ role: "assistant" })),
              ),
              encodeAwsEventStreamFrame(
                { ":message-type": "event", ":event-type": "contentBlockDelta" },
                Buffer.from(
                  JSON.stringify({
                    contentBlockIndex: 0,
                    delta: { text: "Half answer..." },
                  }),
                ),
              ),
            ]);
            return new Response(partialFrames, {
              status: 200,
              headers: { "content-type": "application/vnd.amazon.eventstream" },
            });
          }
          const frames = Buffer.concat([
            encodeAwsEventStreamFrame(
              { ":message-type": "event", ":event-type": "messageStart" },
              Buffer.from(JSON.stringify({ role: "assistant" })),
            ),
            encodeAwsEventStreamFrame(
              { ":message-type": "event", ":event-type": "contentBlockDelta" },
              Buffer.from(
                JSON.stringify({
                  contentBlockIndex: 0,
                  delta: { text: "Live " },
                }),
              ),
            ),
            encodeAwsEventStreamFrame(
              { ":message-type": "event", ":event-type": "contentBlockDelta" },
              Buffer.from(
                JSON.stringify({
                  contentBlockIndex: 0,
                  delta: { text: "Nova stream" },
                }),
              ),
            ),
            encodeAwsEventStreamFrame(
              { ":message-type": "event", ":event-type": "messageStop" },
              Buffer.from(JSON.stringify({ stopReason: "end_turn" })),
            ),
            encodeAwsEventStreamFrame(
              { ":message-type": "event", ":event-type": "metadata" },
              Buffer.from(
                JSON.stringify({
                  usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
                }),
              ),
            ),
          ]);
          return new Response(frames, {
            status: 200,
            headers: { "content-type": "application/vnd.amazon.eventstream" },
          });
        }

        return new Response("Not Found", { status: 404 });
      }) as typeof fetch,
    });

    try {
      // 1. Non-streaming tool round-trip on Nova Converse
      const nonStreamRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          tools: [
            {
              type: "function",
              function: {
                name: "read_status",
                description: "Read service status",
                parameters: {
                  type: "object",
                  properties: { service: { type: "string" } },
                },
              },
            },
          ],
          tool_choice: "required",
          messages: [
            { role: "user", content: "Check workers and api" },
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_bed_1",
                  type: "function",
                  function: {
                    name: "read_status",
                    arguments: '{"service":"workers"}',
                  },
                },
              ],
            },
            {
              role: "tool",
              tool_call_id: "call_bed_1",
              content: "workers=healthy",
            },
          ],
        }),
      });
      expect(nonStreamRes.status).toBe(200);
      const nonStreamJson = (await nonStreamRes.json()) as any;
      expect(nonStreamJson.choices[0].finish_reason).toBe("tool_calls");
      expect(nonStreamJson.choices[0].message.tool_calls).toEqual([
        {
          id: "call_bed_2",
          type: "function",
          function: { name: "read_status", arguments: '{"service":"api"}' },
        },
      ]);
      expect(capturedBodies[0]!.body.toolConfig).toMatchObject({
        toolChoice: { any: {} },
        tools: [
          {
            toolSpec: {
              name: "read_status",
              description: "Read service status",
            },
          },
        ],
      });
      const sentMsgs = capturedBodies[0]!.body.messages as any[];
      expect(sentMsgs[1].content[0].toolUse).toEqual({
        toolUseId: "call_bed_1",
        name: "read_status",
        input: { service: "workers" },
      });
      expect(sentMsgs[2].content[0].toolResult).toEqual({
        toolUseId: "call_bed_1",
        content: [{ text: "workers=healthy" }],
      });

      // 2. Unsupported non-function tool type fails closed with HTTP 400
      const unsupportedToolRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          tools: [{ type: "computer_use_preview" }],
          messages: [{ role: "user", content: "Hi" }],
        }),
      });
      expect(unsupportedToolRes.status).toBe(400);

      // 3. Streaming request calls /converse-stream and emits live SSE chunks
      const streamRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          stream: true,
          messages: [{ role: "user", content: "Stream please" }],
        }),
      });
      expect(streamRes.status).toBe(200);
      const sseText = await streamRes.text();
      expect(capturedBodies[1]!.url).toContain("/converse-stream");
      expect(sseText).toContain('"content":"Live "');
      expect(sseText).toContain('"content":"Nova stream"');
      expect(sseText).toContain("data: [DONE]");

      // 4. Inline base64 data:image/png URLs translate to Bedrock Converse ImageBlocks, while unsupported remote image URLs return HTTP 400
      const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");
      const imageOkRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Describe this image" },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${pngBase64}` },
                },
              ],
            },
          ],
        }),
      });
      expect(imageOkRes.status).toBe(200);
      const imageSentMsgs = capturedBodies[2]!.body.messages as any[];
      expect(imageSentMsgs[0].content).toEqual([
        { text: "Describe this image" },
        { image: { format: "png", source: { bytes: pngBase64 } } },
      ]);

      const remoteImageRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: "https://example.com/diagram.png" },
                },
              ],
            },
          ],
        }),
      });
      expect(remoteImageRes.status).toBe(400);

      // 5. ConverseStream ending before messageStop emits stream failure instead of [DONE] / response.completed
      const truncatedChatRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          stream: true,
          messages: [{ role: "user", content: "TRUNCATE_BEFORE_STOP" }],
        }),
      });
      expect(truncatedChatRes.status).toBe(200);
      const truncatedChatSse = await truncatedChatRes.text();
      expect(truncatedChatSse).toContain('"content":"Half answer..."');
      expect(truncatedChatSse).toContain("event: error");
      expect(truncatedChatSse).toContain("stream_interrupted");
      expect(truncatedChatSse).not.toContain("data: [DONE]");
      expect(truncatedChatSse).not.toContain('"finish_reason":"stop"');

      const truncatedResponsesRes = await fetch(`${proxy.baseUrl}/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "us.amazon.nova-2-lite-v1:0",
          stream: true,
          input: "TRUNCATE_BEFORE_STOP",
        }),
      });
      expect(truncatedResponsesRes.status).toBe(200);
      const truncatedResponsesSse = await truncatedResponsesRes.text();
      expect(truncatedResponsesSse).toContain("Half answer...");
      expect(truncatedResponsesSse).toContain("event: response.failed");
      expect(truncatedResponsesSse).not.toContain("event: response.completed");
    } finally {
      await proxy.release();
    }
  });

  it("paginates ListInferenceProfiles and ListAgentRuntimes across nextToken pages", async () => {
    const paginatedAws = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsedUrl.pathname === "/inference-profiles") {
        const token = parsedUrl.searchParams.get("nextToken");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (!token) {
          res.end(
            JSON.stringify({
              inferenceProfileSummaries: [
                {
                  inferenceProfileId: "us.openai.gpt-6-luna",
                  inferenceProfileName: "GPT-6 Luna",
                  status: "ACTIVE",
                },
              ],
              nextToken: "prof-page-2",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              inferenceProfileSummaries: [
                {
                  inferenceProfileId: "us.amazon.nova-2-lite-v1:0",
                  inferenceProfileName: "Nova 2 Lite",
                  status: "ACTIVE",
                },
              ],
            }),
          );
        }
        return;
      }
      if (req.method === "POST" && parsedUrl.pathname === "/runtimes/") {
        const token = parsedUrl.searchParams.get("nextToken");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (!token) {
          res.end(
            JSON.stringify({
              agentRuntimes: [
                {
                  agentRuntimeArn:
                    "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/page1_rt-abc",
                  agentRuntimeId: "page1_rt-abc",
                  agentRuntimeName: "page1_rt",
                  status: "READY",
                  protocolConfiguration: { serverProtocol: "HTTP" },
                },
              ],
              nextToken: "rt-page-2",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              agentRuntimes: [
                {
                  agentRuntimeArn:
                    "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/page2_rt-def",
                  agentRuntimeId: "page2_rt-def",
                  agentRuntimeName: "page2_rt",
                  status: "READY",
                  protocolConfiguration: { serverProtocol: "A2A" },
                },
              ],
            }),
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      paginatedAws.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(paginatedAws);
    const origin = `http://127.0.0.1:${(paginatedAws.address() as { port: number }).port}`;

    const client = new AwsAgentCoreClient(
      {
        region: "us-east-1",
        authMode: "iam_access_key",
        accessKeyId: "AKIAEXAMPLE123456789",
      },
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      { companyId: "11111111-1111-4111-8111-111111111111" },
      {
        awsOriginsForTest: {
          bedrockControlOrigin: origin,
          agentCoreControlOrigin: origin,
        },
      },
    );

    const models = await client.listModels();
    expect(models.map((m) => m.id)).toEqual([
      "us.openai.gpt-6-luna",
      "us.amazon.nova-2-lite-v1:0",
    ]);

    const runtimes = await client.listRuntimes();
    expect(runtimes.map((r) => ({ name: r.name, protocols: r.protocols }))).toEqual([
      { name: "page1_rt", protocols: ["invocations"] },
      { name: "page2_rt", protocols: ["a2a"] },
    ]);
  });
});
