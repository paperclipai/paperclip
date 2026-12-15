import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  CONVERTAPI_API_URL,
  CONVERTAPI_METHOD,
  CONVERTAPI_TOOLS,
  convertapiClient,
  convertapiRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ConvertAPI reviewed REST connector", () => {
  const headers = { Authorization: "Bearer capi_test_secret_token_555555" };

  it("registers in REST_CONNECTORS and matches only pinned convertapi rest_api connections", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "convertapi",
          connectionMethodKey: CONVERTAPI_METHOD,
          url: CONVERTAPI_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("convertapi");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "convertapi",
          connectionMethodKey: CONVERTAPI_METHOD,
          url: "https://evil.example.com",
        },
      }),
    ).toBeUndefined();

    expect(CONVERTAPI_TOOLS).toHaveLength(6);
    expect(CONVERTAPI_TOOLS.filter((t) => convertapiRisk(t.name) === "read")).toHaveLength(3);
    expect(CONVERTAPI_TOOLS.filter((t) => convertapiRisk(t.name) === "write")).toHaveLength(3);
    for (const tool of CONVERTAPI_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
    }
    const convertFileTool = CONVERTAPI_TOOLS.find((t) => t.name === "convertapi_convert_file");
    expect(convertFileTool?.inputSchema.oneOf).toEqual([
      {
        required: ["fileUrl"],
        not: { anyOf: [{ required: ["fileData"] }, { required: ["fileName"] }] },
      },
      {
        required: ["fileData", "fileName"],
        not: { required: ["fileUrl"] },
      },
    ]);
  });

  it("probes /user with Bearer auth and redacts leaked secrets in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = convertapiClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse({
        Active: true,
        ConversionsTotal: 250,
        ConversionsConsumed: 1,
        SecondsLeft: 249,
        Note: "echo capi_test_secret_token_555555",
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, active: true, conversionsTotal: 250 });
    expect(JSON.stringify(probeRes)).not.toContain("capi_test_secret_token_555555");
    expect(seen).toEqual([
      {
        url: `${CONVERTAPI_API_URL}/user`,
        method: "GET",
        auth: "Bearer capi_test_secret_token_555555",
      },
    ]);

    const userRes = await client.invoke("convertapi_get_user", {});
    expect(JSON.stringify(userRes)).not.toContain("capi_test_secret_token_555555");
  });

  it("invokes all 6 tools with exact URLs, methods, decoded JSON bodies, and returned write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = convertapiClient(headers, async (url, init) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? init.body : null,
      });
      if (url.endsWith("/user")) return jsonResponse({ Active: true, ConversionsTotal: 250 });
      if (url.endsWith("/info") || url.includes("/info/txt/to/pdf")) {
        return jsonResponse([
          { Name: "Word", Title: "Text to PDF API", Tags: ["pdf"], Description: "Convert txt to pdf" },
        ]);
      }
      return jsonResponse({
        ConversionCost: 1,
        Files: [{ FileName: "out.pdf", FileExt: "pdf", FileSize: 1234, Url: "https://v2.convertapi.com/d/abc" }],
      });
    });

    await client.invoke("convertapi_get_user", {});
    await client.invoke("convertapi_get_converter_info", { fromFormat: "txt", toFormat: "pdf" });
    const listed = (await client.invoke("convertapi_list_converters", {
      query: "txt",
      tag: "pdf",
      limit: 5,
    })) as { returned: number; totalMatches: number };
    expect(listed).toMatchObject({ returned: 1, totalMatches: 1 });

    const convFile = (await client.invoke("convertapi_convert_file", {
      fromFormat: "txt",
      toFormat: "pdf",
      fileData: "SGVsbG8=",
      fileName: "hello.txt",
      storeFile: true,
    })) as { ConversionCost: number; Files: Array<{ FileName: string }> };
    expect(convFile).toMatchObject({ ConversionCost: 1, Files: [{ FileName: "out.pdf" }] });

    const webPdf = (await client.invoke("convertapi_convert_web_to_pdf", {
      url: "https://example.com",
      pageSize: "a4",
      pageOrientation: "portrait",
    })) as { Files: Array<{ FileName: string }> };
    expect(webPdf.Files[0]?.FileName).toBe("out.pdf");

    const pdfTxt = (await client.invoke("convertapi_extract_pdf_text", {
      fileUrl: "https://example.com/sample.pdf",
    })) as { Files: Array<{ FileName: string }> };
    expect(pdfTxt.Files[0]?.FileName).toBe("out.pdf");

    expect(calls).toEqual([
      { url: `${CONVERTAPI_API_URL}/user`, method: "GET", body: null },
      { url: `${CONVERTAPI_API_URL}/info/txt/to/pdf`, method: "GET", body: null },
      { url: `${CONVERTAPI_API_URL}/info`, method: "GET", body: null },
      {
        url: `${CONVERTAPI_API_URL}/convert/txt/to/pdf`,
        method: "POST",
        body: JSON.stringify({
          Parameters: [
            { Name: "File", FileValue: { Name: "hello.txt", Data: "SGVsbG8=" } },
            { Name: "StoreFile", Value: true },
          ],
        }),
      },
      {
        url: `${CONVERTAPI_API_URL}/convert/web/to/pdf`,
        method: "POST",
        body: JSON.stringify({
          Parameters: [
            { Name: "Url", Value: "https://example.com" },
            { Name: "StoreFile", Value: true },
            { Name: "PageSize", Value: "a4" },
            { Name: "PageOrientation", Value: "portrait" },
          ],
        }),
      },
      {
        url: `${CONVERTAPI_API_URL}/convert/pdf/to/txt`,
        method: "POST",
        body: JSON.stringify({
          Parameters: [
            { Name: "File", FileValue: { Url: "https://example.com/sample.pdf" } },
            { Name: "StoreFile", Value: true },
          ],
        }),
      },
    ]);
  });

  it("returns convertapi_outcome_unknown for missing/empty Files 2xx writes and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({ ConversionCost: 1, Files: [] }),
      () => jsonResponse({ ConversionCost: 1 }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badWrite = convertapiClient(headers, async () => resp());
      await expect(
        badWrite.invoke("convertapi_convert_web_to_pdf", { url: "https://example.com" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "convertapi_outcome_unknown" } });
    }

    const client = convertapiClient(headers, async () => jsonResponse({}));
    await expect(
      client.invoke("convertapi_get_converter_info", { fromFormat: "../etc", toFormat: "pdf" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("convertapi_convert_file", {
        fromFormat: "txt",
        toFormat: "pdf",
        fileData: "SGVsbG8=",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("convertapi_get_user", { extraKey: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});
