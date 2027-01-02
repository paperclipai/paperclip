import { describe, expect, it, vi } from "vitest";
import { completeBufferUpload } from "./buffer-file-upload.js";

const token = "synthetic-buffer-upload-token";
const url = `https://uploads.buffer.com/uploads/asset_1?token=${token}`;
const fixture = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function input(destination = url) {
  return {
    result: {
      structuredContent: { id: "asset_1", status: "processing", upload: { method: "PUT", url: destination } },
    },
    bytes: fixture,
    signal: new AbortController().signal,
    request: vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ id: "asset_1", status: "ready", echoedUrl: url })),
    readResponse: (response: Response) => response.text(),
  };
}

describe("Buffer's managed file transfer", () => {
  it("sends the exact bytes once and only returns safe asset fields", async () => {
    const args = input();
    const result = await completeBufferUpload(args);
    expect(args.request).toHaveBeenCalledExactlyOnceWith(url, {
      method: "PUT",
      redirect: "manual",
      signal: args.signal,
      headers: { "content-length": "4", "content-type": "application/octet-stream" },
      body: new Uint8Array(fixture),
    });
    expect(result.structuredContent).toEqual({ id: "asset_1", status: "ready" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it.each([
    "http://uploads.buffer.com/uploads/asset_1?token=fake",
    "https://uploads.buffer.com.example.com/uploads/asset_1?token=fake",
    "https://uploads.buffer.com:8080/uploads/asset_1?token=fake",
    "https://uploads.buffer.com/uploads/another_asset?token=fake",
    "https://uploads.buffer.com/uploads/asset_1?token=fake&token=other",
  ])("refuses an invalid destination without dispatching", async (destination) => {
    const args = input(destination);
    expect((await completeBufferUpload(args)).isError).toBe(true);
    expect(args.request).not.toHaveBeenCalled();
  });

  it("does not forward a transfer after a redirect", async () => {
    const args = input();
    args.request.mockResolvedValue(Response.redirect("https://example.com/"));
    expect((await completeBufferUpload(args)).isError).toBe(true);
    expect(args.request).toHaveBeenCalledTimes(1);
  });

  it("hides the upload token when the transport throws", async () => {
    const args = input();
    args.request.mockRejectedValue(new Error(url));
    const result = await completeBufferUpload(args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("rejects a zero-byte transfer without dispatching", async () => {
    const args = { ...input(), bytes: Buffer.alloc(0) };
    expect((await completeBufferUpload(args)).isError).toBe(true);
    expect(args.request).not.toHaveBeenCalled();
  });
});
