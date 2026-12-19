import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLocalDiskStorageProvider } from "./local-disk-provider.js";

const tempRoot = await mkdtemp(path.join(tmpdir(), "local-disk-provider-"));

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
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
  it("attaches a creation-time error handler so an abort race cannot reach the process", async () => {
    const provider = await putSampleObject("companies/c/race-guard.txt");
    const controller = new AbortController();
    controller.abort();
    const { stream } = await provider.getObject({
      objectKey: "companies/c/race-guard.txt",
      signal: controller.signal,
    });
    expect(stream.listenerCount("error")).toBeGreaterThan(0);
  });

  it("lets a consumer-attached error handler observe an abort raised after attach", async () => {
    const provider = await putSampleObject("companies/c/consumer-observes.txt");
    const controller = new AbortController();
    const { stream } = await provider.getObject({
      objectKey: "companies/c/consumer-observes.txt",
      signal: controller.signal,
    });
    const observed = await new Promise<string>((resolve) => {
      stream.on("error", () => resolve("error"));
      stream.on("close", () => resolve("close"));
      stream.resume();
      controller.abort();
    });
    expect(observed).toBe("error");
  });

  it("consumes an abort-raised stream error when no consumer listener is attached", async () => {
    const provider = await putSampleObject("companies/c/unobserved-abort.txt");
    const controller = new AbortController();
    controller.abort();
    const { stream } = await provider.getObject({
      objectKey: "companies/c/unobserved-abort.txt",
      signal: controller.signal,
    });
    // No consumer error listener here on purpose: without the creation-time
    // guard this abort error would be unhandled and crash the test process.
    await new Promise((resolve) => {
      stream.on("close", resolve);
      stream.resume();
    });
    expect(stream.destroyed).toBe(true);
  });
});
