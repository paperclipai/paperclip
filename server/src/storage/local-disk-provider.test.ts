import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AssetCacheClientAbortedError, readBoundedStreamBuffer } from "../services/asset-content-cache.js";
import { createLocalDiskStorageProvider } from "./local-disk-provider.js";

const tempRoot = await mkdtemp(path.join(tmpdir(), "local-disk-provider-"));

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function putSampleObject(objectKey: string) {
  const provider = createLocalDiskStorageProvider(tempRoot);
  const body = Buffer.from("hello");
  await provider.putObject({
    objectKey,
    body,
    contentType: "text/plain",
    contentLength: body.byteLength,
  });
  return provider;
}

describe("local disk storage provider", () => {
  it("rejects getObject immediately when the signal is already aborted", async () => {
    const provider = await putSampleObject("companies/c/pre-aborted.txt");
    const controller = new AbortController();
    const reason = new AssetCacheClientAbortedError();
    controller.abort(reason);

    await expect(
      provider.getObject({
        objectKey: "companies/c/pre-aborted.txt",
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
  });

  it("consumes an abort error silently when no consumer error listener is attached", async () => {
    const provider = await putSampleObject("companies/c/unobserved-abort.txt");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    const { stream } = await provider.getObject({
      objectKey: "companies/c/unobserved-abort.txt",
      signal: controller.signal,
    });
    expect(stream.listenerCount("error")).toBeGreaterThan(0);

    const closed = new Promise<void>((resolve) => {
      stream.once("close", () => resolve());
    });
    controller.abort(new AssetCacheClientAbortedError());
    await closed;

    expect(stream.destroyed).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("logs a warning for an unobserved non-abort read error even when a signal is supplied", async () => {
    const provider = await putSampleObject("companies/c/unobserved-signal-read-error.txt");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    const { stream } = await provider.getObject({
      objectKey: "companies/c/unobserved-signal-read-error.txt",
      signal: controller.signal,
    });

    const failure = new Error("simulated disk read failure with signal");
    const closed = new Promise<void>((resolve) => {
      stream.once("close", () => resolve());
    });
    stream.destroy(failure);
    await closed;

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "[storage] unobserved local-disk read error for companies/c/unobserved-signal-read-error.txt",
      failure,
    );
  });

  it("lets a consumer error listener observe an abort error without logging a warning", async () => {
    const provider = await putSampleObject("companies/c/consumer-observes-abort.txt");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    const { stream } = await provider.getObject({
      objectKey: "companies/c/consumer-observes-abort.txt",
      signal: controller.signal,
    });

    const observed = await new Promise<Error>((resolve) => {
      stream.on("error", (error) => resolve(error));
      controller.abort(new AssetCacheClientAbortedError());
    });

    expect((observed as NodeJS.ErrnoException).code).toBe("ABORT_ERR");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("logs a warning for an unobserved non-abort read error instead of crashing", async () => {
    const provider = await putSampleObject("companies/c/unobserved-read-error.txt");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { stream } = await provider.getObject({
      objectKey: "companies/c/unobserved-read-error.txt",
    });

    const failure = new Error("simulated disk read failure");
    const closed = new Promise<void>((resolve) => {
      stream.once("close", () => resolve());
    });
    stream.destroy(failure);
    await closed;

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "[storage] unobserved local-disk read error for companies/c/unobserved-read-error.txt",
      failure,
    );
  });

  it("suppresses the warning for a non-abort read error when a consumer error listener is attached", async () => {
    const provider = await putSampleObject("companies/c/consumer-observes-read-error.txt");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { stream } = await provider.getObject({
      objectKey: "companies/c/consumer-observes-read-error.txt",
    });

    const failure = new Error("simulated handled read failure");
    const observed = await new Promise<Error>((resolve) => {
      stream.on("error", (error) => resolve(error));
      stream.destroy(failure);
    });

    expect(observed).toBe(failure);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("keeps readBoundedStreamBuffer safe when an abort destroys a signal-bound stream", async () => {
    const controller = new AbortController();
    const stream = addAbortSignal(
      controller.signal,
      new Readable({
        read() {},
      }),
    );

    const readPromise = readBoundedStreamBuffer(stream, 1024, controller.signal);
    const reason = new AssetCacheClientAbortedError();
    controller.abort(reason);

    await expect(readPromise).rejects.toBe(reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stream.destroyed).toBe(true);
  });

  it("rejects readBoundedStreamBuffer immediately when called with an already-aborted signal", async () => {
    const controller = new AbortController();
    const reason = new AssetCacheClientAbortedError();
    controller.abort(reason);
    const stream = new Readable({
      read() {},
    });

    await expect(readBoundedStreamBuffer(stream, 1024, controller.signal)).rejects.toBe(reason);
    expect(stream.destroyed).toBe(true);
  });

  it("rejects readBoundedStreamBuffer immediately for an already-errored or destroyed stream", async () => {
    const erroredStream = new Readable({ read() {} });
    erroredStream.on("error", () => {});
    const failure = new Error("pre-errored stream");
    erroredStream.destroy(failure);
    await new Promise<void>((resolve) => erroredStream.once("close", () => resolve()));

    await expect(readBoundedStreamBuffer(erroredStream, 1024)).rejects.toBe(failure);

    const destroyedStream = new Readable({ read() {} });
    destroyedStream.destroy();
    await expect(readBoundedStreamBuffer(destroyedStream, 1024)).rejects.toThrow(
      "Asset stream closed before completion",
    );
  });
});
