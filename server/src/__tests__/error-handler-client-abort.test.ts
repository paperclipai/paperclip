import { createServer, request as httpRequest } from "node:http";
import express from "express";
import multer from "multer";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../error-reporter.js", () => ({ reportServerError: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

// The S3 client rejects an aborted GetObject with this error.
function storageAbortError() {
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

/** Routes that cancel their storage read when the response closes. */
function createApp(onReadStarted: () => void, onErrorHandled: (err: unknown) => void = () => {}) {
  const app = express();
  const cancellableRead = (abortError: (signal: AbortSignal) => unknown) =>
    async (_req: express.Request, res: express.Response) => {
      const controller = new AbortController();
      const cancelRead = () => controller.abort();
      res.once("close", cancelRead);
      try {
        await new Promise((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(abortError(controller.signal)));
          onReadStarted();
        });
      } finally {
        res.off("close", cancelRead);
      }
    };
  app.get("/log", cancellableRead(() => storageAbortError()));
  // A reader that rejects with the signal's own reason (a DOMException).
  app.get("/log-reason", cancellableRead((signal) => signal.reason));
  app.get("/failure", async () => {
    throw storageAbortError();
  });
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      errorHandler(err, req, res, next);
    } finally {
      onErrorHandled(err);
    }
  });
  return app;
}

/** An upload route whose multipart parsing failures reach the error handler. */
function createUploadApp(onUploadStarted: () => void, onErrorHandled: (err: unknown) => void) {
  const app = express();
  const upload = multer({ storage: multer.memoryStorage() });
  app.post(
    "/upload",
    (_req, _res, next) => {
      onUploadStarted();
      next();
    },
    upload.single("file"),
    (_req, res) => {
      res.status(201).end();
    },
  );
  // A route that throws the same text while its client is still connected.
  app.post("/upload-failure", () => {
    throw new Error("Request aborted");
  });
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      errorHandler(err, req, res, next);
    } finally {
      onErrorHandled(err);
    }
  });
  return app;
}

/** Starts a multipart upload, sends part of the file, then drops the connection. */
async function abandonUpload(baseUrl: string, uploadStarted: Promise<void>) {
  const boundary = "paperclip-client-abort";
  const head = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="large.bin"',
    "Content-Type: application/octet-stream",
    "",
    "",
  ].join("\r\n");
  const clientRequest = httpRequest(`${baseUrl}/upload`, {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(10 * 1024 * 1024),
    },
  });
  clientRequest.on("error", () => {});
  clientRequest.write(head);
  clientRequest.write(Buffer.alloc(64 * 1024, 1));
  await uploadStarted;
  clientRequest.destroy();
}

async function withServer(app: express.Express, run: (baseUrl: string) => Promise<void>) {
  const server = createServer(app);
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

describe("errorHandler client aborts", () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
  });

  it.each([
    { path: "/log", message: "Request aborted" },
    { path: "/log-reason", message: "This operation was aborted" },
  ])("does not report work cancelled because the client disconnected ($path)", async ({ path, message }) => {
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => { readStarted = resolve; });
    let errorHandled!: (err: unknown) => void;
    const handled = new Promise<unknown>((resolve) => { errorHandled = resolve; });
    await withServer(createApp(() => readStarted(), (err) => errorHandled(err)), async (baseUrl) => {
      const clientRequest = request(baseUrl).get(path);
      const settled = clientRequest.then(() => undefined, () => undefined);
      await started;
      clientRequest.abort();
      await settled;
      // Wait until the route's rejection has passed through the error handler.
      await expect(handled).resolves.toMatchObject({ name: "AbortError", message });
    });

    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("does not report a crash when the client disconnects during JSON body parsing", async () => {
    const app = express();
    let bodyStarted!: () => void;
    const started = new Promise<void>((resolve) => { bodyStarted = resolve; });
    let errorHandled!: (result: { error: unknown; status: number }) => void;
    const handled = new Promise<{ error: unknown; status: number }>((resolve) => {
      errorHandled = resolve;
    });

    app.use((req, _res, next) => {
      req.once("data", bodyStarted);
      next();
    });
    app.use(express.json());
    app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
      try {
        errorHandler(error, req, res, next);
      } finally {
        errorHandled({ error, status: res.statusCode });
      }
    });

    await withServer(app, async (baseUrl) => {
      const client = httpRequest(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": 20 },
      });
      client.on("error", () => {});
      try {
        client.write("{");
        await started;
        client.destroy();
        await expect(handled).resolves.toMatchObject({
          error: { type: "request.aborted", code: "ECONNABORTED", status: 400 },
          status: 499,
        });
      } finally {
        client.destroy();
      }
    });

    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("still reports an AbortError while the client is connected", async () => {
    await withServer(createApp(() => {}), async (baseUrl) => {
      const response = await request(baseUrl).get("/failure");
      expect(response.status).toBe(500);
    });

    expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: "AbortError",
      message: "Request aborted",
    }));
  });

  it("does not report an upload the client abandoned mid-body", async () => {
    let uploadStarted!: () => void;
    const started = new Promise<void>((resolve) => { uploadStarted = resolve; });
    let errorHandled!: (err: unknown) => void;
    const handled = new Promise<unknown>((resolve) => { errorHandled = resolve; });
    await withServer(createUploadApp(() => uploadStarted(), (err) => errorHandled(err)), async (baseUrl) => {
      await abandonUpload(baseUrl, started);
      // multer rejects with a plain Error once Node reports the aborted request.
      await expect(handled).resolves.toMatchObject({ message: expect.stringMatching(/^Request (aborted|closed)$/) });
    });

    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("still reports a request-aborted error while the client is connected", async () => {
    await withServer(createUploadApp(() => {}, () => {}), async (baseUrl) => {
      const response = await request(baseUrl).post("/upload-failure");
      expect(response.status).toBe(500);
    });

    expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({ message: "Request aborted" }));
  });
});
