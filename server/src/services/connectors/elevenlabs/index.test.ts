import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  ELEVENLABS_API_URL,
  ELEVENLABS_EU_API_URL,
  ELEVENLABS_REST_METHOD,
  ELEVENLABS_TOOLS,
  elevenLabsClient,
  elevenLabsRisk,
  isCurrentElevenLabsCatalogEntry,
  isElevenLabsRestConnection,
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
        },
      }),
    ).toBe(true);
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
});
