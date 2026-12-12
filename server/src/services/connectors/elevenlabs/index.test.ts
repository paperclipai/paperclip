import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  ELEVENLABS_API_URL,
  ELEVENLABS_EU_API_URL,
  ELEVENLABS_REST_METHOD,
  ELEVENLABS_TOOLS,
  elevenLabsClient,
  elevenLabsRisk,
  isCurrentElevenLabsCatalogEntry,
  isElevenLabsRestConnection,
  resolveElevenLabsConnectionResidency,
  type ElevenLabsRequest,
} from "./index.js";

describe("ElevenLabs TTS REST connector", () => {
  it("matches only reviewed ElevenLabs rest_api connections on global or EU endpoints", () => {
    expect(
      isElevenLabsRestConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "elevenlabs",
          connectionMethodKey: ELEVENLABS_REST_METHOD,
          url: ELEVENLABS_API_URL,
        },
      }),
    ).toBe(true);
    expect(
      isElevenLabsRestConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "elevenlabs",
          connectionMethodKey: ELEVENLABS_REST_METHOD,
          url: ELEVENLABS_EU_API_URL,
          methodConfig: { residency: "api.eu.residency.elevenlabs.io" },
        },
      }),
    ).toBe(true);
    expect(
      isElevenLabsRestConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "elevenlabs",
          connectionMethodKey: ELEVENLABS_REST_METHOD,
          url: ELEVENLABS_API_URL,
          methodConfig: { residency: "api.eu.residency.elevenlabs.io" },
        },
      }),
    ).toBe(false);
    expect(
      isElevenLabsRestConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "elevenlabs",
          connectionMethodKey: ELEVENLABS_REST_METHOD,
          url: "https://evil.elevenlabs.example/v1",
        },
      }),
    ).toBe(false);
    expect(
      isElevenLabsRestConnection({
        transport: "mcp_remote",
        config: {
          sourceTemplateKey: "elevenlabs",
          connectionMethodKey: "mcp-oauth",
          url: "https://api.elevenlabs.io/v1/mcp",
        },
      }),
    ).toBe(false);
  });

  it("classifies read vs write TTS tools accurately and verifies catalog hashes", () => {
    expect(ELEVENLABS_TOOLS.map((t) => [t.name, elevenLabsRisk(t.name)])).toEqual([
      ["elevenlabs_get_user_subscription", "read"],
      ["elevenlabs_list_voices", "read"],
      ["elevenlabs_list_models", "read"],
      ["elevenlabs_text_to_speech", "write"],
    ]);
    for (const tool of ELEVENLABS_TOOLS) {
      const risk = elevenLabsRisk(tool.name);
      expect(
        isCurrentElevenLabsCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(elevenLabsRisk("elevenlabs_unknown")).toBe("destructive");
  });

  it("probes subscription quota, supports EU residency, lists voices/models, and synthesizes TTS audio", async () => {
    const audioBytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02]);
    const request = vi.fn<ElevenLabsRequest>(async (url) => {
      if (url.endsWith("/user/subscription")) {
        return Response.json({
          tier: "creator",
          character_count: 1200,
          character_limit: 100000,
          status: "active",
          currency: "usd",
          secretBillingToken: "should-be-stripped",
        });
      }
      if (url.endsWith("/voices")) {
        return Response.json({
          voices: [
            {
              voice_id: "JBFqnCBsd6RMkjVDRZzb",
              name: "George",
              category: "premade",
              description: "Warm narrator",
              labels: { accent: "british" },
              preview_url: "https://storage.googleapis.com/eleven-public-prod/premade/george.mp3",
            },
            {
              voice_id: "EXAVITQu4vr4xnSDxMaL",
              name: "Sarah",
              category: "cloned",
              description: "Polish assistant",
            },
          ],
        });
      }
      if (url.endsWith("/models")) {
        return Response.json([
          {
            model_id: "eleven_multilingual_v2",
            name: "Eleven Multilingual v2",
            can_do_text_to_speech: true,
            maximum_text_length_per_request: 10000,
            token_cost_factor: 1,
            languages: [{ language_id: "pl", name: "Polish" }],
          },
          {
            model_id: "scribe_v1",
            name: "Scribe STT",
            can_do_text_to_speech: false,
          },
        ]);
      }
      return new Response(audioBytes, {
        status: 200,
        headers: {
          "content-type": "audio/mpeg",
          "request-id": "req_123",
        },
      });
    });

    const client = elevenLabsClient({ "xi-api-key": "sk_test_elevenlabs_key" }, request, "eu");
    const probed = await client.probe();
    expect(probed).toEqual({
      connected: true,
      residency: "eu",
      tier: "creator",
      status: "active",
      characterCount: 1200,
      characterLimit: 100000,
      remainingCharacters: 98800,
    });
    expect(request.mock.calls[0]?.[0]).toBe("https://api.eu.residency.elevenlabs.io/v1/user/subscription");
    expect((request.mock.calls[0]?.[1]?.headers as Record<string, string>)["xi-api-key"]).toBe("sk_test_elevenlabs_key");
    expect(request.mock.calls[0]?.[1]?.redirect).toBe("error");

    const voices = (await client.invoke("elevenlabs_list_voices", { search: "sarah", category: "cloned" })) as {
      voices: Array<Record<string, unknown>>;
      count: number;
    };
    expect(voices.count).toBe(1);
    expect(voices.voices[0]?.voiceId).toBe("EXAVITQu4vr4xnSDxMaL");

    const models = (await client.invoke("elevenlabs_list_models", {})) as {
      models: Array<Record<string, unknown>>;
      count: number;
    };
    expect(models.count).toBe(1);
    expect(models.models[0]?.modelId).toBe("eleven_multilingual_v2");

    const tts = (await client.invoke("elevenlabs_text_to_speech", {
      voiceId: "JBFqnCBsd6RMkjVDRZzb",
      text: "Dzień dobry!",
      languageCode: "pl",
      outputFormat: "mp3_44100_128",
    })) as Record<string, unknown>;
    expect(tts).toEqual({
      voiceId: "JBFqnCBsd6RMkjVDRZzb",
      modelId: "eleven_multilingual_v2",
      outputFormat: "mp3_44100_128",
      contentType: "audio/mpeg",
      byteLength: audioBytes.byteLength,
      characterCount: 12,
      requestId: "req_123",
      audioBase64: audioBytes.toString("base64"),
    });
    expect(request.mock.calls[3]?.[0]).toBe(
      "https://api.eu.residency.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_128",
    );
  });

  it("rejects invalid voice IDs, traversal inputs, missing keys, and never echoes xi-api-key on errors", async () => {
    const canaryKey = "sk_canary_elevenlabs_998877";
    expect(() =>
      elevenLabsClient({}, async () => Response.json({})),
    ).toThrow("Reconnect ElevenLabs to restore its API key.");

    const client = elevenLabsClient(
      { "xi-api-key": canaryKey },
      async () => new Response(`quota exceeded for ${canaryKey}`, { status: 401 }),
    );
    await expect(
      client.invoke("elevenlabs_text_to_speech", { voiceId: "../admin", text: "hi" }),
    ).rejects.toMatchObject({ status: 422, details: { code: "elevenlabs_arguments_invalid" } });

    await expect(
      client.invoke("elevenlabs_text_to_speech", {
        voiceId: "JBFqnCBsd6RMkjVDRZzb",
        text: "hello",
        extraField: true,
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: "elevenlabs_arguments_invalid" } });

    await expect(client.probe()).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(canaryKey) && msg.includes("denied access");
    });
  });

  it("maps paid TTS 408 and 5xx responses to outcome_unknown with credit warning without retrying", async () => {
    for (const status of [408, 500, 503]) {
      const request = vi.fn<ElevenLabsRequest>(async () => new Response("upstream error", { status }));
      const client = elevenLabsClient({ "xi-api-key": "sk_test_elevenlabs_key" }, request);
      await expect(
        client.invoke("elevenlabs_text_to_speech", {
          voiceId: "JBFqnCBsd6RMkjVDRZzb",
          text: "Do not double charge me.",
        }),
      ).rejects.toMatchObject({
        status: 502,
        details: { code: "elevenlabs_outcome_unknown" },
      });
      await expect(
        client.invoke("elevenlabs_text_to_speech", {
          voiceId: "JBFqnCBsd6RMkjVDRZzb",
          text: "Do not double charge me.",
        }),
      ).rejects.toThrow(/check credit usage before retrying/i);
      expect(request).toHaveBeenCalledTimes(2);
    }
  });

  it("enforces request deadlines, stalled stream cancellation, and byte limits without repeating paid synthesis", async () => {
    // 1. Stalled request before response headers arrive
    const stalledRequest = vi.fn<ElevenLabsRequest>(() => new Promise<Response>(() => {}));
    const stalledClient = elevenLabsClient(
      { "xi-api-key": "sk_test_elevenlabs_key" },
      stalledRequest,
      "global",
      new AbortController().signal,
      Date.now() + 25,
    );
    await expect(
      stalledClient.invoke("elevenlabs_text_to_speech", {
        voiceId: "JBFqnCBsd6RMkjVDRZzb",
        text: "Stalled synthesis request",
      }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "elevenlabs_deadline_exceeded" },
    });
    expect(stalledRequest).toHaveBeenCalledTimes(1);

    // 2. Stalled response stream on a read cancels the reader and reports deadline_exceeded
    const cancelReadStall = vi.fn(async () => {});
    const readStallRequest = vi.fn<ElevenLabsRequest>(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        getReader: () => ({
          read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
          cancel: cancelReadStall,
        }),
      } as unknown as ReadableStream<Uint8Array>,
    }) as unknown as Response);
    const readStallClient = elevenLabsClient(
      { "xi-api-key": "sk_test_elevenlabs_key" },
      readStallRequest,
      "global",
      new AbortController().signal,
      Date.now() + 25,
    );
    await expect(readStallClient.invoke("elevenlabs_list_voices", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "elevenlabs_deadline_exceeded" },
    });
    expect(cancelReadStall).toHaveBeenCalledTimes(1);
    expect(readStallRequest).toHaveBeenCalledTimes(1);

    // 3. Oversized response stream on a read (> 2 MiB JSON cap) cancels the reader and reports output_limit
    const cancelReadOversized = vi.fn(async () => {});
    const oversizedJsonChunk = new Uint8Array(2 * 1024 * 1024 + 16);
    const readOversizedRequest = vi.fn<ElevenLabsRequest>(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: oversizedJsonChunk }),
          cancel: cancelReadOversized,
        }),
      } as unknown as ReadableStream<Uint8Array>,
    }) as unknown as Response);
    const readOversizedClient = elevenLabsClient({ "xi-api-key": "sk_test_elevenlabs_key" }, readOversizedRequest);
    await expect(readOversizedClient.invoke("elevenlabs_list_voices", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "elevenlabs_output_limit" },
    });
    expect(cancelReadOversized).toHaveBeenCalledTimes(1);
    expect(readOversizedRequest).toHaveBeenCalledTimes(1);

    // 4. Stalled response stream on paid TTS cancels reader and reports outcome_unknown (no retry)
    const cancelWriteStall = vi.fn(async () => {});
    const writeStallRequest = vi.fn<ElevenLabsRequest>(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "audio/mpeg" }),
      body: {
        getReader: () => ({
          read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
          cancel: cancelWriteStall,
        }),
      } as unknown as ReadableStream<Uint8Array>,
    }) as unknown as Response);
    const writeStallClient = elevenLabsClient(
      { "xi-api-key": "sk_test_elevenlabs_key" },
      writeStallRequest,
      "global",
      new AbortController().signal,
      Date.now() + 25,
    );
    await expect(
      writeStallClient.invoke("elevenlabs_text_to_speech", {
        voiceId: "JBFqnCBsd6RMkjVDRZzb",
        text: "Stalled TTS audio stream",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const httpErr = err as { status?: number; message?: string; details?: { code?: string } };
      return (
        httpErr.status === 502
        && httpErr.details?.code === "elevenlabs_outcome_unknown"
        && /credits may have been consumed/i.test(httpErr.message ?? "")
      );
    });
    expect(cancelWriteStall).toHaveBeenCalledTimes(1);
    expect(writeStallRequest).toHaveBeenCalledTimes(1);

    // 5. Oversized audio stream on paid TTS (> 4 MiB) cancels reader and reports outcome_unknown with credit warning
    const cancelWriteOversized = vi.fn(async () => {});
    const oversizedAudioChunk = new Uint8Array(4 * 1024 * 1024 + 16);
    const writeOversizedRequest = vi.fn<ElevenLabsRequest>(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "audio/mpeg" }),
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: oversizedAudioChunk }),
          cancel: cancelWriteOversized,
        }),
      } as unknown as ReadableStream<Uint8Array>,
    }) as unknown as Response);
    const writeOversizedClient = elevenLabsClient({ "xi-api-key": "sk_test_elevenlabs_key" }, writeOversizedRequest);
    await expect(
      writeOversizedClient.invoke("elevenlabs_text_to_speech", {
        voiceId: "JBFqnCBsd6RMkjVDRZzb",
        text: "Oversized TTS audio stream",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const httpErr = err as { status?: number; message?: string; details?: { code?: string } };
      return (
        httpErr.status === 502
        && httpErr.details?.code === "elevenlabs_outcome_unknown"
        && /credits may have been consumed/i.test(httpErr.message ?? "")
      );
    });
    expect(cancelWriteOversized).toHaveBeenCalledTimes(1);
    expect(writeOversizedRequest).toHaveBeenCalledTimes(1);
  });

  it("derives EU residency from connection URL when methodConfig.residency is omitted and rejects invalid residency", async () => {
    const euConnectionWithoutMethodConfig = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "elevenlabs",
        connectionMethodKey: ELEVENLABS_REST_METHOD,
        url: ELEVENLABS_EU_API_URL,
      },
    };
    expect(isElevenLabsRestConnection(euConnectionWithoutMethodConfig)).toBe(true);
    expect(resolveElevenLabsConnectionResidency(euConnectionWithoutMethodConfig)).toBe(
      "api.eu.residency.elevenlabs.io",
    );

    const request = vi.fn<ElevenLabsRequest>(async () =>
      Response.json({ tier: "creator", character_count: 0, character_limit: 10000, status: "active" }),
    );
    const connector = restConnectorFor(euConnectionWithoutMethodConfig);
    expect(connector?.sourceTemplateKey).toBe("elevenlabs");
    const probed = await connector!
      .client(euConnectionWithoutMethodConfig, { "xi-api-key": "sk_eu_key" }, request)
      .probe();
    expect(probed).toMatchObject({ connected: true, residency: "eu" });
    expect(request.mock.calls[0]?.[0]).toBe(`${ELEVENLABS_EU_API_URL}/user/subscription`);

    const invalidResidencyConnection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "elevenlabs",
        connectionMethodKey: ELEVENLABS_REST_METHOD,
        url: ELEVENLABS_API_URL,
        methodConfig: { residency: "evil.attacker.com" },
      },
    };
    expect(isElevenLabsRestConnection(invalidResidencyConnection)).toBe(false);
    expect(() => resolveElevenLabsConnectionResidency(invalidResidencyConnection)).toThrow(
      "Invalid ElevenLabs data residency configuration.",
    );
  });

  it("rejects empty 200 OK TTS bodies, non-audio 200 OK responses, and whitespace-only TTS text", async () => {
    // 1. Whitespace-only text is rejected before dispatching any HTTP request
    const neverCalled = vi.fn<ElevenLabsRequest>(async () => new Response("unexpected", { status: 200 }));
    const clientNoCall = elevenLabsClient({ "xi-api-key": "sk_test_elevenlabs_key" }, neverCalled);
    await expect(
      clientNoCall.invoke("elevenlabs_text_to_speech", {
        voiceId: "JBFqnCBsd6RMkjVDRZzb",
        text: "   \n\t  ",
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: "elevenlabs_arguments_invalid" } });
    expect(neverCalled).not.toHaveBeenCalled();

    // 2. 200 OK with empty 0-byte body fails with 502 instead of silent success
    const emptyAudioClient = elevenLabsClient(
      { "xi-api-key": "sk_test_elevenlabs_key" },
      async () => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "audio/mpeg" } }),
    );
    await expect(
      emptyAudioClient.invoke("elevenlabs_text_to_speech", {
        voiceId: "JBFqnCBsd6RMkjVDRZzb",
        text: "Hello",
      }),
    ).rejects.toMatchObject({ status: 502, details: { code: "elevenlabs_invalid_response" } });

    // 3. 200 OK with HTML or JSON content-type fails with 502 instead of masquerading as audio
    for (const contentType of ["text/html; charset=utf-8", "application/json"]) {
      const nonAudioClient = elevenLabsClient(
        { "xi-api-key": "sk_test_elevenlabs_key" },
        async () => new Response("<html>challenge</html>", { status: 200, headers: { "content-type": contentType } }),
      );
      await expect(
        nonAudioClient.invoke("elevenlabs_text_to_speech", {
          voiceId: "JBFqnCBsd6RMkjVDRZzb",
          text: "Hello",
        }),
      ).rejects.toMatchObject({ status: 502, details: { code: "elevenlabs_invalid_response" } });
    }
  });

  it("emits elevenlabs_credential_invalid on 401/403 and elevenlabs_quota_exceeded on 402", async () => {
    for (const status of [401, 403]) {
      const client = elevenLabsClient(
        { "xi-api-key": "sk_bad" },
        async () => new Response("denied", { status }),
      );
      await expect(client.probe()).rejects.toMatchObject({
        status,
        details: { code: "elevenlabs_credential_invalid" },
      });
    }
    const quotaClient = elevenLabsClient(
      { "xi-api-key": "sk_empty" },
      async () => new Response("quota", { status: 402 }),
    );
    await expect(quotaClient.probe()).rejects.toMatchObject({
      status: 402,
      details: { code: "elevenlabs_quota_exceeded" },
    });
  });
});
