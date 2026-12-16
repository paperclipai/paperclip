import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  PDF4ME_API_URL,
  PDF4ME_METHOD,
  PDF4ME_TOOLS,
  isCurrentPdf4meCatalogEntry,
  pdf4meClient,
  pdf4meRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("PDF4me reviewed REST connector", () => {
  const headers = { Authorization: "Basic pdf4me_test_secret_key_555555" };

  it("registers in REST_CONNECTORS, matches pinned connections, and validates all 5 tool contracts", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "pdf4me",
          connectionMethodKey: PDF4ME_METHOD,
          url: PDF4ME_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("pdf4me");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "pdf4me",
          connectionMethodKey: PDF4ME_METHOD,
          url: "https://evil.example.com/api/v2",
        },
      }),
    ).toBeUndefined();

    expect(PDF4ME_TOOLS).toHaveLength(5);
    expect(PDF4ME_TOOLS.filter((t) => pdf4meRisk(t.name) === "read")).toHaveLength(2);
    expect(PDF4ME_TOOLS.filter((t) => pdf4meRisk(t.name) === "write")).toHaveLength(3);
    expect(pdf4meRisk("pdf4me_unknown")).toBe("destructive");

    for (const tool of PDF4ME_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = pdf4meRisk(tool.name);
      expect(
        isCurrentPdf4meCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes /GetPdfMetadata with Basic auth (zero-credit 400 discrimination) and redacts leaked keys", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = pdf4meClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      if (init.body === "{}") {
        return jsonResponse({ errorMessage: "File is Empty" }, 400);
      }
      return jsonResponse({
        pageCount: 1,
        title: "echo pdf4me_test_secret_key_555555",
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toEqual({ ok: true, authenticated: true });
    expect(seen).toEqual([
      {
        url: `${PDF4ME_API_URL}/GetPdfMetadata`,
        method: "POST",
        auth: "Basic pdf4me_test_secret_key_555555",
      },
    ]);

    const metaRes = await client.invoke("pdf4me_get_pdf_metadata", {
      docContent: "JVBERi0xLjQK",
      docName: "test.pdf",
    });
    expect(JSON.stringify(metaRes)).not.toContain("pdf4me_test_secret_key_555555");
  });

  it("invokes all 5 tools with exact URLs, POST bodies, binary PDF wrapping, and write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = pdf4meClient(headers, async (url, init) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: typeof init.body === "string" ? init.body : null });
      if (url.endsWith("/GetPdfMetadata")) return jsonResponse({ pageCount: 1, pdfVersion: "1.4" });
      if (url.endsWith("/ExtractTextByExpression")) return jsonResponse({ text: ["Paperclip"] });
      if (url.endsWith("/ConvertToPdf")) {
        return new Response(new Uint8Array([37, 80, 68, 70]), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url.endsWith("/CompressPdf")) return jsonResponse({ docContent: "JVBERi0=", fileName: "out.pdf" });
      if (url.endsWith("/Merge")) return jsonResponse({ docContent: "JVBERi0x", fileName: "merged.pdf" });
      return jsonResponse({});
    });

    const meta = (await client.invoke("pdf4me_get_pdf_metadata", {
      docContent: "JVBERi0=",
      docName: "a.pdf",
    })) as { pageCount: number };
    expect(meta.pageCount).toBe(1);

    await client.invoke("pdf4me_extract_text_by_expression", {
      docContent: "JVBERi0=",
      docName: "a.pdf",
      expression: "Paperclip",
      pageSequence: "1",
    });

    const converted = (await client.invoke("pdf4me_convert_to_pdf", {
      docContent: "SGVsbG8=",
      docName: "notes.txt",
    })) as { contentType: string; sizeBytes: number; docContent: string };
    expect(converted).toMatchObject({ contentType: "application/pdf", sizeBytes: 4 });

    const compressed = (await client.invoke("pdf4me_compress_pdf", {
      docContent: "JVBERi0=",
      docName: "a.pdf",
      optimizeProfile: "Web",
    })) as { docContent: string };
    expect(compressed.docContent).toBe("JVBERi0=");

    const merged = (await client.invoke("pdf4me_merge_pdfs", {
      docContents: ["JVBERi0=", "JVBERi0x"],
      docName: "merged.pdf",
    })) as { docContent: string };
    expect(merged.docContent).toBe("JVBERi0x");

    expect(calls).toEqual([
      {
        url: `${PDF4ME_API_URL}/GetPdfMetadata`,
        method: "POST",
        body: JSON.stringify({ docContent: "JVBERi0=", docName: "a.pdf", async: false }),
      },
      {
        url: `${PDF4ME_API_URL}/ExtractTextByExpression`,
        method: "POST",
        body: JSON.stringify({
          docContent: "JVBERi0=",
          docName: "a.pdf",
          expression: "Paperclip",
          async: false,
          pageSequence: "1",
        }),
      },
      {
        url: `${PDF4ME_API_URL}/ConvertToPdf`,
        method: "POST",
        body: JSON.stringify({ docContent: "SGVsbG8=", docName: "notes.txt", async: false }),
      },
      {
        url: `${PDF4ME_API_URL}/CompressPdf`,
        method: "POST",
        body: JSON.stringify({
          docContent: "JVBERi0=",
          docName: "a.pdf",
          async: false,
          optimizeProfile: "Web",
        }),
      },
      {
        url: `${PDF4ME_API_URL}/Merge`,
        method: "POST",
        body: JSON.stringify({
          docContent: ["JVBERi0=", "JVBERi0x"],
          docName: "merged.pdf",
          async: false,
        }),
      },
    ]);
  });

  it("returns pdf4me_outcome_unknown for unconfirmed 2xx writes, supports AbortSignal, and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({}),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
      () => new Response(new Uint8Array([]), { status: 200, headers: { "content-type": "application/pdf" } }),
    ]) {
      const badClient = pdf4meClient(headers, async () => resp());
      await expect(
        badClient.invoke("pdf4me_convert_to_pdf", { docContent: "SGVsbG8=", docName: "a.txt" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "pdf4me_outcome_unknown" } });
    }

    const controller = new AbortController();
    const abortClient = pdf4meClient(
      headers,
      async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("pdf4me_get_pdf_metadata", {
      docContent: "JVBERi0=",
      docName: "a.pdf",
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });

    let streamCancelled = false;
    let chunksPulled = 0;
    const oversizedClient = pdf4meClient(headers, async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          chunksPulled += 1;
          ctrl.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    });
    await expect(
      oversizedClient.invoke("pdf4me_convert_to_pdf", { docContent: "SGVsbG8=", docName: "big.txt" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "pdf4me_output_limit" } });
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(6);

    const client = pdf4meClient(headers, async () => jsonResponse({}));
    await expect(
      client.invoke("pdf4me_get_pdf_metadata", { docContent: "JVBERi0=", docName: "../etc/passwd" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("pdf4me_merge_pdfs", { docContents: ["only_one"], docName: "out.pdf" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("pdf4me_get_pdf_metadata", { docContent: "JVBERi0=", docName: "a.pdf", extra: 1 }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
