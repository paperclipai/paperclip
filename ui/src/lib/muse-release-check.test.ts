import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verifyMuseRelease } from "./muse-release-check";

const origin = "https://paperclip.example.test";
const directory = origin + "/api/muse/v1/assets/11/";
const files = ["client.py", "detector.sh", "instructions.md"];
const release = new Map(files.map(name => [
  name, readFileSync(new URL(`../../../server/src/services/scripts/v11/${name}`, import.meta.url), "utf8"),
] as const));
const assets = Object.fromEntries([...release].map(([name, bytes]) => [
  name, { sha256: createHash("sha256").update(bytes).digest("hex") },
]));
release.set("manifest.json", JSON.stringify({ version: 1, assetVersion: 11, clientVersion: "11", assets }));
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("location", new URL(origin));
  vi.stubGlobal("fetch", request);
  request.mockImplementation(async url => new Response(release.get(String(url).slice(directory.length))));
});

afterEach(() => {
  request.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("verifies the packaged Muse release from four fixed public paths without sending board credentials", async () => {
  await expect(verifyMuseRelease(origin)).resolves.toBeUndefined();
  expect(request.mock.calls.map(([url]) => url)).toEqual(["manifest.json", ...files].map(name => directory + name));
  for (const [, options] of request.mock.calls) {
    expect(options).toMatchObject({
      mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
    });
    expect(options?.headers).toBeUndefined();
  }
});

it("rejects any other origin and HTTP before fetching", async () => {
  for (const target of ["https://other.example.test", origin + "/", origin + "?ticket=secret"]) {
    await expect(verifyMuseRelease(target)).rejects.toThrow(/HTTPS/);
  }
  const http = new URL("http://paperclip.example.test");
  vi.stubGlobal("location", http);
  await expect(verifyMuseRelease(http.origin)).rejects.toThrow(/HTTPS/);
  expect(request).not.toHaveBeenCalled();
});

it.each(["manifest.json", ...files])("rejects a single changed byte in %s", async name => {
  request.mockImplementation(async url => {
    const file = String(url).slice(directory.length);
    return new Response(release.get(file)! + (name === file ? " " : ""));
  });
  await expect(verifyMuseRelease(origin)).rejects.toThrow(/verify/);
  if (name === "manifest.json") expect(request).toHaveBeenCalledTimes(1);
});

it("rejects a redirect or unsuccessful status even if it returns the pinned manifest", async () => {
  const manifest = release.get("manifest.json");
  const redirected = Object.defineProperty(new Response(manifest), "redirected", { value: true });
  for (const response of [redirected, new Response(manifest, { status: 403 })]) {
    request.mockResolvedValueOnce(response);
    await expect(verifyMuseRelease(origin)).rejects.toThrow(/verify/);
  }
  expect(request).toHaveBeenCalledTimes(2);
});

it("interrupts an oversized streaming response without relying on Content-Length", async () => {
  const cancel = vi.fn();
  request.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel,
  })));
  await expect(verifyMuseRelease(origin)).rejects.toThrow(/verify/);
  expect(cancel).toHaveBeenCalledOnce();
});

it("cancels a stalled release check and hides raw fetch errors", async () => {
  vi.useFakeTimers();
  request.mockImplementationOnce((_, options) => new Promise((_, reject) => {
    options!.signal!.addEventListener("abort", () => reject(new Error("sensitive transport details")));
  }));
  const failure = expect(verifyMuseRelease(origin)).rejects.toThrow(/^Could not verify the Muse v11 files\. .*try again\.$/);
  await vi.advanceTimersByTimeAsync(10_000);
  await failure;
});
