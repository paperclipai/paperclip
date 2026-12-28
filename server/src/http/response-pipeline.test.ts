import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { pipelineToResponse } from "./response-pipeline.js";

async function collectMaxListenerWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: Error[] }> {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => {
    if (warning.name === "MaxListenersExceededWarning") {
      warnings.push(warning);
    }
  };
  process.on("warning", onWarning);
  try {
    const result = await run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { result, warnings };
  } finally {
    process.off("warning", onWarning);
  }
}

async function withServer(
  handler: http.RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("pipelineToResponse", () => {
  it("streams to a ServerResponse with pre-attached close and finish listeners without emitting MaxListenersExceededWarning", async () => {
    const { warnings } = await collectMaxListenerWarnings(async () => {
      await withServer(
        async (_req, res) => {
          for (let index = 0; index < 5; index += 1) {
            res.once("close", () => {});
            res.once("finish", () => {});
          }
          res.statusCode = 200;
          res.setHeader("content-type", "text/plain");
          await pipelineToResponse(Readable.from(["streamed payload"]), res);
        },
        async (baseUrl) => {
          const response = await fetch(baseUrl);
          expect(response.status).toBe(200);
          expect(await response.text()).toBe("streamed payload");
        },
      );
    });

    expect(warnings).toEqual([]);
  });

  it("still emits MaxListenersExceededWarning when extra close listeners leak in a loop", async () => {
    const { warnings } = await collectMaxListenerWarnings(async () => {
      await withServer(
        async (_req, res) => {
          for (let index = 0; index < 4; index += 1) {
            res.once("close", () => {});
          }
          const source = new Readable({
            read() {
              for (let index = 0; index < 15; index += 1) {
                res.on("close", () => {});
              }
              this.push("leaked");
              this.push(null);
            },
          });
          await pipelineToResponse(source, res);
        },
        async (baseUrl) => {
          const response = await fetch(baseUrl);
          expect(response.status).toBe(200);
          expect(await response.text()).toBe("leaked");
        },
      );
    });

    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]?.message).toContain("ServerResponse");
  });

  it("does not ratchet maxListeners across repeated pipelineToResponse calls on the same response", async () => {
    const { warnings } = await collectMaxListenerWarnings(async () => {
      await withServer(
        async (_req, res) => {
          for (let index = 0; index < 4; index += 1) {
            res.once("close", () => {});
          }
          await pipelineToResponse(Readable.from(["part-1"]), res, { end: false });
          await pipelineToResponse(Readable.from(["part-2"]), res);
        },
        async (baseUrl) => {
          const response = await fetch(baseUrl);
          expect(response.status).toBe(200);
          expect(await response.text()).toBe("part-1part-2");
        },
      );
    });

    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]?.message).toContain("ServerResponse");
  });

  it("preserves an explicit unlimited maxListeners setting on the response", async () => {
    let observedMax = -1;
    await withServer(
      async (_req, res) => {
        res.setMaxListeners(0);
        for (let index = 0; index < 5; index += 1) {
          res.once("close", () => {});
        }
        await pipelineToResponse(Readable.from(["ok"]), res);
        observedMax = res.getMaxListeners();
      },
      async (baseUrl) => {
        const response = await fetch(baseUrl);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("ok");
      },
    );

    expect(observedMax).toBe(0);
  });

  it("propagates AbortSignal cancellation and source errors", async () => {
    let abortError: unknown = null;
    let pendingDestroyed = false;
    await withServer(
      async (_req, res) => {
        const controller = new AbortController();
        const pending = new Readable({ read() {} });
        setImmediate(() => controller.abort());
        try {
          await pipelineToResponse(pending, res, { signal: controller.signal });
        } catch (error) {
          abortError = error;
          pendingDestroyed = pending.destroyed;
          if (!res.destroyed) res.destroy();
        }
      },
      async (baseUrl) => {
        await fetch(baseUrl).catch(() => {});
      },
    );

    expect(pendingDestroyed).toBe(true);
    expect(["ABORT_ERR", "ERR_STREAM_PREMATURE_CLOSE"]).toContain(
      (abortError as { code?: string } | null)?.code,
    );

    let sourceError: unknown = null;
    await withServer(
      async (_req, res) => {
        const failing = new Readable({
          read() {
            this.destroy(new Error("source_stream_failed"));
          },
        });
        try {
          await pipelineToResponse(failing, res);
        } catch (error) {
          sourceError = error;
          if (!res.destroyed) res.destroy();
        }
      },
      async (baseUrl) => {
        await fetch(baseUrl).catch(() => {});
      },
    );

    expect((sourceError as Error | null)?.message).toBe("source_stream_failed");
  });
});
