import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  IMGBB_API_BASE_URL,
  IMGBB_MAX_BASE64_CHARS,
  IMGBB_MAX_RESPONSE_BYTES,
  IMGBB_METHOD,
  IMGBB_TOOLS,
  imgBbClient,
  imgBbRisk,
  isCurrentImgBbCatalogEntry,
  isImgBbConnection,
} from "./index.js";

const SECRET_KEY = "imgbb_secret_key_9876543210";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sampleUploadResponse(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    status: 200,
    data: {
      id: "p6jjCj2Z",
      title: "paperclip-test-item",
      url_viewer: "https://ibb.co/p6jjCj2Z",
      url: "https://i.ibb.co/DPff3f4k/paperclip-test-item.png",
      display_url: "https://i.ibb.co/DPff3f4k/paperclip-test-item.png",
      width: "1",
      height: "1",
      size: "68",
      time: "1797180000",
      expiration: "60",
      delete_url: "https://ibb.co/p6jjCj2Z/super-secret-delete-hash",
      image: {
        filename: "paperclip-test-item.png",
        name: "paperclip-test-item",
        mime: "image/png",
        extension: "png",
        url: "https://i.ibb.co/DPff3f4k/paperclip-test-item.png",
      },
      thumb: {
        url: "https://i.ibb.co/p6jjCj2Z/paperclip-test-item.png",
      },
      ...overrides,
    },
  };
}

describe("imgbb reviewed REST connector", () => {
  it("matches connection shapes, registry lookup, risk levels, and catalog hashes", () => {
    expect(
      isImgBbConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "imgbb",
          connectionMethodKey: IMGBB_METHOD,
          url: IMGBB_API_BASE_URL,
        },
      }),
    ).toBe(true);
    expect(
      isImgBbConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "imgbb",
          methodKey: IMGBB_METHOD,
          serverUrl: `${IMGBB_API_BASE_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isImgBbConnection({
        transport: "mcp",
        config: {
          sourceTemplateKey: "imgbb",
          connectionMethodKey: IMGBB_METHOD,
          url: IMGBB_API_BASE_URL,
        },
      }),
    ).toBe(false);
    expect(
      isImgBbConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "imgbb",
          connectionMethodKey: IMGBB_METHOD,
          url: "https://evil.example.com/1",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "imgbb",
        connectionMethodKey: IMGBB_METHOD,
        url: IMGBB_API_BASE_URL,
      },
    });
    expect(registered?.sourceTemplateKey).toBe("imgbb");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "imgbb_upload_image_base64",
      "imgbb_upload_image_url",
    ]);

    expect(imgBbRisk("imgbb_upload_image_base64")).toBe("write");
    expect(imgBbRisk("imgbb_upload_image_url")).toBe("write");

    for (const tool of IMGBB_TOOLS) {
      const risk = imgBbRisk(tool.name);
      const hash = descriptorHash(tool, risk);
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentImgBbCatalogEntry({
          toolName: tool.name,
          versionHash: hash,
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentImgBbCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("verifies zero-mutation probe, uploads base64 and public URL without Authorization header, omits delete_url, and redacts API key", async () => {
    const seen: Array<{ url: string; auth: string | null; body?: string }> = [];
    const client = imgBbClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        seen.push({
          url,
          auth: headers.get("authorization"),
          body: typeof init.body === "string" ? init.body : undefined,
        });
        const parsed = new URL(url);
        expect(parsed.searchParams.get("key")).toBe(SECRET_KEY);
        expect(parsed.pathname).toBe("/1/upload");

        if (!init.body) {
          return jsonResponse(
            { status_code: 400, error: { message: "Empty upload source.", code: 130 } },
            400,
          );
        }
        return jsonResponse(sampleUploadResponse({ title: `img-${SECRET_KEY}` }));
      },
    );

    expect(await client.probe()).toEqual({ ok: true, workspaceLabel: "ImgBB" });

    const b64Res = (await client.invoke("imgbb_upload_image_base64", {
      imageBase64: `data:image/png;base64,${TINY_PNG_B64}`,
      name: "pixel",
      expiration: 60,
    })) as { upload: Record<string, unknown> };
    expect(b64Res.upload.id).toBe("p6jjCj2Z");
    expect(b64Res.upload.width).toBe(1);
    expect(b64Res.upload).not.toHaveProperty("delete_url");
    expect(JSON.stringify(b64Res)).not.toContain("super-secret-delete-hash");
    expect(JSON.stringify(b64Res)).not.toContain(SECRET_KEY);
    expect(seen[1]?.url).toContain("expiration=60");
    expect(seen[1]?.body).toContain("name=pixel");

    const urlRes = (await client.invoke("imgbb_upload_image_url", {
      imageUrl: "https://example.com/photo.png",
      expiration: 120,
    })) as { upload: Record<string, unknown> };
    expect(urlRes.upload.id).toBe("p6jjCj2Z");
    expect(seen[2]?.body).toContain("image=https%3A%2F%2Fexample.com%2Fphoto.png");
    expect(seen.every((s) => s.auth === null)).toBe(true);
  });

  it("rejects invalid inputs, SSRF URLs, and unknown keys with zero network calls", async () => {
    let calls = 0;
    const client = imgBbClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, unknown]> = [
      ["imgbb_upload_image_base64", { imageBase64: "not!base64$$$" }],
      ["imgbb_upload_image_base64", { imageBase64: "A".repeat(IMGBB_MAX_BASE64_CHARS + 1) }],
      ["imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64, expiration: 30 }],
      ["imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64, name: "../bad" }],
      ["imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64, extra: true }],
      ["imgbb_upload_image_url", { imageUrl: "ftp://example.com/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "https://user:pass@example.com/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "http://localhost/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "http://127.0.0.1/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "http://169.254.169.254/latest" }],
      ["imgbb_upload_image_url", { imageUrl: "http://198.51.100.1/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "http://[2001:db8::1]/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "https://service.internal/a.png" }],
      ["imgbb_upload_image_url", { imageUrl: "https://example.com/a.png", extra: 1 }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "imgbb_invalid_arguments" },
      });
    }
    await expect(client.invoke("imgbb_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "imgbb_unknown_tool" },
    });
    expect(calls).toBe(0);
    expect(() => imgBbClient({}, async () => jsonResponse({}))).toThrow(HttpError);
  });

  it("maps probe auth errors, rejects malformed uploads, enforces 4 MiB cap, and distinguishes pre-aborted vs in-flight write timeouts", async () => {
    const badKeyProbeClient = imgBbClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse(
        { status_code: 400, error: { message: `Invalid API v1 key ${SECRET_KEY}`, code: 100 } },
        400,
      ),
    );
    try {
      await badKeyProbeClient.probe();
      expect.unreachable("expected HttpError");
    } catch (err) {
      expect(err).toMatchObject({ status: 401, details: { code: "imgbb_auth_failed" } });
      expect((err as HttpError).message).not.toContain(SECRET_KEY);
    }

    const emptyClient = imgBbClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({}),
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "imgbb_invalid_response" },
    });
    await expect(
      emptyClient.invoke("imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "imgbb_outcome_unknown" },
    });

    const statusCases: Array<[number, number, string]> = [
      [401, 401, "imgbb_auth_failed"],
      [403, 403, "imgbb_permission_denied"],
      [404, 404, "imgbb_not_found"],
      [429, 429, "imgbb_rate_limited"],
      [500, 502, "imgbb_outcome_unknown"],
    ];
    for (const [upstreamStatus, expectedStatus, expectedCode] of statusCases) {
      const errClient = imgBbClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
        jsonResponse({ error: `echo ${SECRET_KEY}` }, upstreamStatus),
      );
      await expect(
        errClient.invoke("imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64 }),
      ).rejects.toMatchObject({
        status: expectedStatus,
        details: { code: expectedCode },
      });
    }

    const oversized = "x".repeat(IMGBB_MAX_RESPONSE_BYTES + 1024);
    const largeClient = imgBbClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(
      largeClient.invoke("imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "imgbb_outcome_unknown" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedClient = imgBbClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async () => jsonResponse(sampleUploadResponse()),
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("imgbb_upload_image_base64", { imageBase64: TINY_PNG_B64 }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "imgbb_deadline_exceeded" },
    });

    const inFlightController = new AbortController();
    const inFlightClient = imgBbClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          inFlightController.abort();
        }),
      inFlightController.signal,
    );
    await expect(
      inFlightClient.invoke("imgbb_upload_image_url", { imageUrl: "https://example.com/a.png" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "imgbb_outcome_unknown" },
    });
  });
});
