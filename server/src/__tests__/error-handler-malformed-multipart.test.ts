import { createServer, request as httpRequest } from "node:http";
import express from "express";
import multer from "multer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());
const trackErrorHandlerCrashMock = vi.hoisted(() => vi.fn());
const telemetryClient = vi.hoisted(() => ({ track: vi.fn() }));

vi.mock("../error-reporter.js", () => ({ reportServerError: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => telemetryClient }));
vi.mock("@paperclipai/shared/telemetry", () => ({ trackErrorHandlerCrash: trackErrorHandlerCrashMock }));

const BOUNDARY = "paperclip-malformed-multipart";

function createUploadApp() {
  const app = express();
  const upload = multer({ storage: multer.memoryStorage() });
  app.post("/upload", upload.single("file"), (_req, res) => {
    res.status(201).json({ ok: true });
  });
  app.post("/same-text", () => {
    throw new Error("Unexpected end of form");
  });
  app.use(errorHandler);
  return app;
}

async function post(baseUrl: string, path: string, contentType: string | null, body: string) {
  return await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const headers: Record<string, string> = { "content-length": String(Buffer.byteLength(body)) };
    if (contentType) headers["content-type"] = contentType;
    const req = httpRequest(`${baseUrl}${path}`, { method: "POST", headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const server = createServer(createUploadApp());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP port");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const filePart = [
  `--${BOUNDARY}`,
  'Content-Disposition: form-data; name="file"; filename="note.txt"',
  "Content-Type: text/plain",
  "",
  "hello",
].join("\r\n");

describe("errorHandler malformed multipart bodies", () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
    trackErrorHandlerCrashMock.mockReset();
  });

  it.each([
    {
      name: "a body that ends before the closing boundary",
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
      body: filePart,
    },
    {
      name: "a body that never contains the declared boundary",
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
      body: '{"file":"not multipart"}',
    },
    {
      name: "an empty body",
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
      body: "",
    },
    {
      name: "a multipart content type without a boundary",
      contentType: "multipart/form-data",
      body: filePart,
    },
    {
      name: "a part with a malformed header block",
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
      body: `--${BOUNDARY}\r\n${"x".repeat(100 * 1024)}`,
    },
  ])("answers 400 without reporting a crash for $name", async ({ contentType, body }) => {
    await withServer(async (baseUrl) => {
      const response = await post(baseUrl, "/upload", contentType, body);
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ error: "Malformed multipart body" });
    });

    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(trackErrorHandlerCrashMock).not.toHaveBeenCalled();
  });

  it("still accepts a well-formed upload", async () => {
    await withServer(async (baseUrl) => {
      const response = await post(
        baseUrl,
        "/upload",
        `multipart/form-data; boundary=${BOUNDARY}`,
        `${filePart}\r\n--${BOUNDARY}--\r\n`,
      );
      expect(response.status).toBe(201);
    });
  });

  it("still reports the same text from a request that is not multipart", async () => {
    await withServer(async (baseUrl) => {
      const response = await post(baseUrl, "/same-text", "application/json", "{}");
      expect(response.status).toBe(500);
    });

    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Unexpected end of form" }),
    );
    expect(trackErrorHandlerCrashMock).toHaveBeenCalledWith(telemetryClient, { errorCode: "Error" });
  });
});
