import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { transform } from "esbuild";
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { bundleRuntime } from "../../scripts/bundle-runtime.mjs";
import { createS3StorageProvider } from "../storage/s3-provider.js";
import path from "node:path";
import express from "express";
import type { Server } from "node:http";
import pino from "pino";
import sharp from "sharp";
import supertest from "supertest";
import type { Db } from "@paperclipai/db";
import { AGENT_PALETTE_IDS, appearanceForPalette, PAPERCLIP_DARK_AVATAR_BACKGROUND } from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { cloudRuntimeIdentityMiddleware } from "../middleware/cloud-runtime-identity.js";
import { cloudWarmStandbyMiddleware } from "../middleware/cloud-warm-standby.js";
import { idleAdmissionMiddleware } from "../middleware/idle-admission.js";
import { createHttpLogger } from "../middleware/logger.js";
import { privateHostnameGuard } from "../middleware/private-hostname-guard.js";
import { apiServerTiming } from "../middleware/api-server-timing.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { postHogRequestContextMiddleware } from "../services/posthog-direct/request-context.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createAgentAvatarService, avatarCacheKey, type AgentAvatarRequest } from "../services/agent-avatars.js";
import {
  createAgentAvatarPool,
  DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY,
  DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS,
  shouldUseTsxWorkerBootstrap,
} from "../services/agent-avatar-pool.js";
import { agentAvatarRoutes } from "../routes/agent-avatars.js";

const request: AgentAvatarRequest = { appearance: appearanceForPalette("arctic-blue"), size: 24, scale: 2, pose: "rest", muted: false };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

async function storage() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-avatar-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return createLocalDiskStorageProvider(dir);
}

async function serve(service: ReturnType<typeof createAgentAvatarService>) {
  const app = express(); app.use("/api", agentAvatarRoutes(service).router);
  const server = await new Promise<Server>(resolve => { const running = app.listen(0, "127.0.0.1", () => resolve(running)); });
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent-avatars/cap-v1/arctic-blue/rest.png`;
}

describe("on-demand agent avatars", () => {
  it("coalesces cold requests, survives restarts, serves warm hits from memory, and regenerates deleted storage entries after restart", async () => {
    const provider = await storage();
    const headSpy = vi.spyOn(provider, "headObject");
    const getSpy = vi.spyOn(provider, "getObject");
    const render = vi.fn(async () => Buffer.from("png-bytes"));
    const service = createAgentAvatarService(provider, render);
    const results = await Promise.all(Array.from({ length: 10 }, () => service.get(request)));
    // Cold miss probes getObject once (0 headObject, 0 post-render re-download getObject).
    expect(render).toHaveBeenCalledTimes(1);
    expect(headSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(new Set(results.map(result => result.etag)).size).toBe(1);
    for (const result of results) {
      expect(result.bytes).toEqual(Buffer.from("png-bytes"));
    }

    // Warm hit on the same service instance hits memory only (0 new storage calls).
    getSpy.mockClear();
    const warm = await service.get(request);
    expect(warm.bytes).toEqual(Buffer.from("png-bytes"));
    expect(headSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(0);

    // Cold memory cache on a restarted service instance loads in 1 getObject call (0 headObject calls).
    const restartedHit = await createAgentAvatarService(provider, render).get(request);
    expect(restartedHit.bytes).toEqual(Buffer.from("png-bytes"));
    expect(render).toHaveBeenCalledTimes(1);
    expect(headSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);

    // Deleting underlying storage does not break the live in-memory entry,
    // while a subsequent restarted instance regenerates the missing object.
    await provider.deleteObject({ objectKey: avatarCacheKey(request) });
    expect((await service.get(request)).bytes).toEqual(Buffer.from("png-bytes"));
    expect(render).toHaveBeenCalledTimes(1);
    expect((await createAgentAvatarService(provider, render).get(request)).bytes).toEqual(Buffer.from("png-bytes"));
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("serves warm 200, 304, and HEAD HTTP requests with zero storage calls and evicts oldest LRU entries beyond maxCacheBytes", async () => {
    const provider = await storage();
    const headSpy = vi.spyOn(provider, "headObject");
    const getSpy = vi.spyOn(provider, "getObject");
    const render = vi.fn(async (req: AgentAvatarRequest) => Buffer.from(`png-${req.appearance.paletteId}-${req.size}`));
    const service = createAgentAvatarService(provider, render, { maxCacheBytes: 40 });
    const url = await serve(service);

    // Cold HTTP GET probes storage once on miss, renders once, and serves directly from rendered Buffer (no post-putObject re-download).
    const first = await fetch(`${url}?size=24&scale=2`);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag")!;
    const firstBody = Buffer.from(await first.arrayBuffer());
    expect(firstBody).toEqual(Buffer.from("png-arctic-blue-24"));
    expect(render).toHaveBeenCalledTimes(1);
    expect(headSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);
    getSpy.mockClear();

    // Warm 200, 304 If-None-Match, and HEAD do 0 storage calls.
    const second = await fetch(`${url}?size=24&scale=2`);
    expect(second.status).toBe(200);
    expect(Buffer.from(await second.arrayBuffer())).toEqual(firstBody);
    const notModified = await fetch(`${url}?size=24&scale=2`, { headers: { "If-None-Match": etag } });
    expect(notModified.status).toBe(304);
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);
    const head = await fetch(`${url}?size=24&scale=2`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(firstBody.byteLength));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    expect(headSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(0);

    // Byte-bounded LRU: each entry is 18 bytes; maxCacheBytes=40 fits 2 entries (36 bytes).
    const k1: AgentAvatarRequest = { ...request, size: 16 }; // "png-arctic-blue-16" (18B)
    const k2: AgentAvatarRequest = { ...request, size: 20 }; // "png-arctic-blue-20" (18B)
    const k3: AgentAvatarRequest = { ...request, size: 32 }; // "png-arctic-blue-32" (18B)
    const lruService = createAgentAvatarService(provider, render, { maxCacheBytes: 40 });
    await lruService.get(k1);
    await lruService.get(k2);
    getSpy.mockClear();

    // Touch k1 so k2 becomes the least-recently-used entry (0 storage calls).
    await lruService.get(k1);
    expect(getSpy).toHaveBeenCalledTimes(0);

    // Inserting k3 (total 54B > 40B) probes storage once on miss, renders k3, and evicts k2 while keeping k1 in memory.
    await lruService.get(k3);
    expect(getSpy).toHaveBeenCalledTimes(1);
    getSpy.mockClear();
    await lruService.get(k1);
    expect(getSpy).toHaveBeenCalledTimes(0);

    // k2 was evicted from memory, so reading k2 reloads from storage in 1 getObject call (0 headObject, 0 extra renders).
    const renderCountBeforeReload = render.mock.calls.length;
    const reloaded = await lruService.get(k2);
    expect(reloaded.bytes).toEqual(Buffer.from("png-arctic-blue-20"));
    expect(render).toHaveBeenCalledTimes(renderCountBeforeReload);
    expect(headSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("limits cold keys per client while admitting warm hits, joiners and other clients", async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const render = vi.fn(async () => { await blocked; return Buffer.from("png"); });
    const provider = await storage();
    const service = createAgentAvatarService(provider, render);
    const keys = AGENT_PALETTE_IDS.flatMap(palette => ([16, 20, 24] as const).map(size => ({ ...request, appearance: appearanceForPalette(palette), size })));
    const pending = keys.slice(0, 32).map(key => service.get(key, "one"));
    try {
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(32));
      await expect(service.get(keys[32], "one")).rejects.toThrow("Too many cold avatar requests");
      pending.push(service.get(keys[0], "one")); // Same cold key is free.
      pending.push(service.get(keys[32], "two")); // Another client still has room.
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(33));
    } finally { release(); }
    await Promise.all(pending);
    await service.get(keys[0], "one");
    expect(render).toHaveBeenCalledTimes(33);
    await service.get(keys[33], "one"); // Completed renders release slots.
    expect(render).toHaveBeenCalledTimes(34);
  });

  it("returns retryable admission errors without caching them", async () => {
    const service = createAgentAvatarService(await storage(), async () => Buffer.from("png"));
    const { AvatarAdmissionError } = await import("../services/agent-avatars.js");
    vi.spyOn(service, "get").mockRejectedValueOnce(new AvatarAdmissionError(12));
    const url = await serve(service);
    const denied = await fetch(url);
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("12");
    expect(denied.headers.get("cache-control")).toBe("no-store");
    await denied.text();
    const retry = await fetch(url); expect(retry.status).toBe(200); await retry.arrayBuffer();
  });

  it("uses the configured S3 prefix and reuses bytes across service instances", async () => {
    const objects = new Map<string, Buffer>();
    const send = vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: any) => {
      const key = command.input.Key as string;
      expect(command.input.Bucket).toBe("avatar-test");
      expect(key).toMatch(/^paperclip\/generated-agent-avatars\/cap-v1\//);
      if (command instanceof PutObjectCommand) { objects.set(key, Buffer.from(command.input.Body as Uint8Array)); return {}; }
      if (command instanceof DeleteObjectCommand) { objects.delete(key); return {}; }
      const bytes = objects.get(key);
      if (!bytes) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      if (command instanceof HeadObjectCommand) return { ContentLength: bytes.length };
      if (command instanceof GetObjectCommand) return { Body: Readable.from(bytes), ContentLength: bytes.length };
      throw new Error("Unexpected S3 command");
    });
    try {
      const provider = createS3StorageProvider({ bucket: "avatar-test", region: "us-east-1", prefix: "paperclip" });
      const render = vi.fn(async () => Buffer.from("s3-avatar"));
      const firstService = createAgentAvatarService(provider, render);
      const first = await firstService.get(request);
      // Cold miss probes GetObject once (NoSuchKey), writes 1 PNG PutObject, and serves directly from Buffer (0 HeadObject, 0 post-PutObject GetObject).
      expect(send.mock.calls.filter(([cmd]) => cmd instanceof HeadObjectCommand)).toHaveLength(0);
      expect(send.mock.calls.filter(([cmd]) => cmd instanceof GetObjectCommand)).toHaveLength(1);
      expect(send.mock.calls.filter(([cmd]) => cmd instanceof PutObjectCommand)).toHaveLength(1);

      // Warm hit on the same service makes 0 S3 calls.
      const callsAfterCold = send.mock.calls.length;
      const warm = await firstService.get(request);
      expect(warm.bytes).toEqual(Buffer.from("s3-avatar"));
      expect(send.mock.calls).toHaveLength(callsAfterCold);

      // Cold memory cache on a new service instance makes 1 S3 GetObject call and 0 HeadObject calls.
      const second = await createAgentAvatarService(provider, render).get(request);
      expect(second.etag).toEqual(first.etag);
      expect(send.mock.calls.filter(([cmd]) => cmd instanceof HeadObjectCommand)).toHaveLength(0);
      expect(send.mock.calls.filter(([cmd]) => cmd instanceof GetObjectCommand)).toHaveLength(2);
      expect(second.bytes).toEqual(first.bytes);
      expect(render).toHaveBeenCalledTimes(1);
      await provider.deleteObject({ objectKey: avatarCacheKey(request) });
      await createAgentAvatarService(provider, render).get(request);
      expect(render).toHaveBeenCalledTimes(2);
    } finally { send.mockRestore(); }
  });

  it("renders a PNG in an isolated worker without DOM or WebGL", async () => {
    const pool = createAgentAvatarPool({ concurrency: 1 }); cleanups.push(() => pool.close());
    const png = await pool.render(request);
    expect(await sharp(png).metadata()).toMatchObject({ width: 48, height: 48, format: "png", hasAlpha: true });
  }, 20_000);

  it("deep-imports PAPERCLIP_DARK_AVATAR_BACKGROUND and type CharacterPaletteId together from the agent-appearance subpath instead of the root shared barrel", async () => {
    const maxSourceBytes = 16 * 1024;
    const workerUrl = new URL("../services/agent-avatar-worker.ts", import.meta.url);
    const bytes = await buffer(createReadStream(workerUrl, { end: maxSourceBytes }));
    expect(bytes.length).toBeLessThanOrEqual(maxSourceBytes);
    const source = bytes.toString("utf8");
    expect(source).not.toMatch(/["']@paperclipai\/shared["']/);
    expect(source).toMatch(/import\s*\{[^}]*\bPAPERCLIP_DARK_AVATAR_BACKGROUND\b[^}]*\btype\s+CharacterPaletteId\b[^}]*\}\s*from\s*["']@paperclipai\/shared\/agent-appearance["']/);

    const manifest = JSON.parse(await readFile(new URL("../../../packages/shared/package.json", import.meta.url), "utf8")) as {
      exports: Record<string, unknown>;
      publishConfig: { exports: Record<string, unknown> };
    };
    // The subpath is not named explicitly; resolution goes through the wildcard.
    expect(manifest.exports["./*"]).toBe("./src/*.ts");
    expect(manifest.publishConfig.exports["./*"]).toEqual({ types: "./dist/*.d.ts", import: "./dist/*.js" });
    expect(manifest.exports).not.toHaveProperty("./agent-appearance");
    expect(manifest.publishConfig.exports).not.toHaveProperty("./agent-appearance");

    const resolved = import.meta.resolve("@paperclipai/shared/agent-appearance");
    const appearanceBytes = await buffer(createReadStream(new URL(resolved), { end: maxSourceBytes }));
    expect(appearanceBytes.length).toBeLessThanOrEqual(maxSourceBytes);
    const appearanceSource = appearanceBytes.toString("utf8");
    expect(appearanceSource).toContain("export type CharacterPaletteId");
    expect(appearanceSource).toContain("export const PAPERCLIP_DARK_AVATAR_BACKGROUND");
    const appearance = await import("@paperclipai/shared/agent-appearance");
    expect(appearance.PAPERCLIP_DARK_AVATAR_BACKGROUND).toEqual(expect.any(String));
  });

  it("serves angled portraits separately while keeping the default front cache intact", async () => {
    const service = createAgentAvatarService(await storage()); cleanups.push(() => service.close());
    const url = await serve(service);
    const front = await fetch(url + "?size=256&scale=2");
    const portrait = await fetch(url + "?size=256&scale=2&view=portrait");
    expect(portrait.status).toBe(200);
    expect(portrait.headers.get("etag")).not.toBe(front.headers.get("etag"));
    await front.arrayBuffer();
    const bytes = Buffer.from(await portrait.arrayBuffer());
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 512, height: 512, format: "png", hasAlpha: true });
    const explicitFront = await fetch(url + "?size=256&scale=2&view=front");
    expect(explicitFront.headers.get("etag")).toBe(front.headers.get("etag"));
    await explicitFront.arrayBuffer();
    const cached = await fetch(url + "?size=256&scale=2&view=portrait", { headers: { "If-None-Match": portrait.headers.get("etag")! } });
    expect(cached.status).toBe(304);
    expect(avatarCacheKey({ ...request, view: "portrait" })).not.toBe(avatarCacheKey(request));
    expect(avatarCacheKey({ ...request, view: "front" })).toBe(avatarCacheKey(request));
  }, 20_000);

  it("preserves transparent background pixels in ordinary 512px avatars", async () => {
    const pool = createAgentAvatarPool({ concurrency: 1 }); cleanups.push(() => pool.close());
    const png = await pool.render({ ...request, size: 512, scale: 1 });
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 512, height: 512, channels: 4 });
    for (const [x, y] of [[0, 0], [511, 0], [0, 511], [511, 511]]) {
      expect(data[(y * info.width + x) * info.channels + 3]).toBe(0);
    }
    expect(data[(256 * info.width + 256) * info.channels + 3]).toBe(255);
  }, 20_000);

  it("serves Slack exports on the Paperclip dark-mode color in a separate cache", async () => {
    const css = await readFile(new URL("../../../ui/src/index.css", import.meta.url), "utf8");
    const lightness = Number(css.match(/\.dark\s*\{\s*--background:\s*oklch\(([\d.]+) 0 0\)/)?.[1]);
    // Neutral OKLCH converts to equal sRGB channels; PNG rounds to 8-bit color.
    const linear = lightness ** 3;
    const channel = Math.round((linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055) * 255);
    expect(PAPERCLIP_DARK_AVATAR_BACKGROUND).toBe(`#${channel.toString(16).padStart(2, "0").repeat(3)}`);
    const service = createAgentAvatarService(await storage()); cleanups.push(() => service.close());
    const url = await serve(service);
    const clear = await fetch(url + "?size=512&scale=1");
    const dark = await fetch(url + "?size=512&scale=1&background=paperclip-dark");
    expect(dark.status).toBe(200);
    expect(dark.headers.get("etag")).not.toBe(clear.headers.get("etag"));
    const clearPixels = await sharp(Buffer.from(await clear.arrayBuffer())).ensureAlpha().raw().toBuffer();
    const darkPixels = await sharp(Buffer.from(await dark.arrayBuffer())).ensureAlpha().raw().toBuffer();
    expect(Array.from(clearPixels.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(darkPixels.subarray(0, 4))).toEqual([channel, channel, channel, 255]);
    expect(avatarCacheKey({ ...request, background: "paperclip-dark" })).not.toBe(avatarCacheKey(request));
    const invalid = await fetch(url + "?background=white");
    expect(invalid.status).toBe(400); await invalid.text();
  }, 20_000);

  it("serves public images with content ETags and validates the finite request space", async () => {
    const render = vi.fn(async () => Buffer.from("png-bytes"));
    const url = await serve(createAgentAvatarService(await storage(), render));
    const first = await fetch(url + "?size=24&scale=2");
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("image/png");
    expect(first.headers.get("cache-control")).toContain("immutable");
    await first.arrayBuffer();
    const second = await fetch(url + "?size=24&scale=2", { headers: { "If-None-Match": first.headers.get("etag")! } });
    expect(second.status).toBe(304);
    for (const suffix of ["?size=99999", "?scale=3", "?color=red", "?size=24&size=32", "?view=invalid"]) {
      const invalid = await fetch(url + suffix); expect(invalid.status).toBe(400); await invalid.text();
    }
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("does not cache rendering failures and permits retry", async () => {
    const render = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(Buffer.from("png"));
    const url = await serve(createAgentAvatarService(await storage(), render));
    const first = await fetch(url); expect(first.status).toBe(503); expect(first.headers.get("cache-control")).toBe("no-store"); await first.text();
    const retry = await fetch(url); expect(retry.status).toBe(200); await retry.arrayBuffer();
  });

  it("serves through the global request middleware chain without emitting MaxListenersExceededWarning", async () => {
    const service = createAgentAvatarService(await storage(), async () => Buffer.from("png-bytes"));
    const app = express();
    app.use(idleAdmissionMiddleware);
    app.use(createHttpLogger(pino({ level: "silent" })));
    app.use(postHogRequestContextMiddleware());
    app.use(authorizationReadScope);
    app.use("/api", agentAvatarRoutes(service).router);
    const server = await new Promise<Server>(resolve => { const running = app.listen(0, "127.0.0.1", () => resolve(running)); });
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    });
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === "MaxListenersExceededWarning") warnings.push(warning);
    };
    process.on("warning", onWarning);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent-avatars/cap-v1/arctic-blue/rest.png`);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from("png-bytes"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(warnings).toEqual([]);
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("mounts /api/agent-avatars/* pre-auth after hostname and standby guards so session cookies skip actorMiddleware DB lookups", async () => {
    const source = await readFile(new URL("../app.ts", import.meta.url), "utf8");
    const avatarMount = source.indexOf('app.use("/api", agentAvatars.router)');
    expect(avatarMount).toBeGreaterThan(source.indexOf("privateHostnameGuard({"));
    expect(avatarMount).toBeGreaterThan(source.indexOf("app.use(cloudRuntimeIdentityMiddleware(db))"));
    expect(avatarMount).toBeGreaterThan(source.indexOf("app.use(cloudWarmStandbyMiddleware("));
    expect(avatarMount).toBeLessThan(source.indexOf("actorMiddleware(db,"));

    let standby = true;
    const resolveSession = vi.fn(async () => {
      throw new Error("resolveSession must not run for public preset avatars");
    });
    const offlineDb = {
      select: vi.fn(() => { throw new Error("SQL select must not run for public preset avatars"); }),
      execute: vi.fn(async () => { throw new Error("SQL execute must not run for public preset avatars"); }),
    } as unknown as Db;

    const service = createAgentAvatarService(await storage(), async () => Buffer.from("png-bytes"));
    const app = express();
    app.use("/api", apiServerTiming());
    app.use(idleAdmissionMiddleware);
    app.use(privateHostnameGuard({ enabled: true, allowedHostnames: ["127.0.0.1"], bindHost: "127.0.0.1" }));
    app.use(cloudRuntimeIdentityMiddleware(offlineDb));
    app.use(cloudWarmStandbyMiddleware(() => standby, (_req, res) => { res.status(200).json({ ok: true }); }));
    app.use("/api", agentAvatarRoutes(service).router);
    app.use(actorMiddleware(offlineDb, { deploymentMode: "authenticated", resolveSession: resolveSession as never }));
    app.get("/api/private", (req, res) => { res.json({ actor: req.actor }); });

    const server = await new Promise<Server>(resolve => {
      const running = app.listen(0, "127.0.0.1", () => resolve(running));
    });
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Untrusted Host is still rejected by privateHostnameGuard (use supertest since Fetch strips forbidden Host headers).
    const badHost = await supertest(app)
      .get("/api/agent-avatars/cap-v1/arctic-blue/rest.png?size=24&scale=1")
      .set("host", "evil.example")
      .set("cookie", "better-auth.session_token=test-cookie");
    expect(badHost.status).toBe(403);

    // Unclaimed warm standby still gates /api/agent-avatars/* with 503.
    const unclaimed = await fetch(`${baseUrl}/api/agent-avatars/cap-v1/arctic-blue/rest.png?size=24&scale=1`, {
      headers: { cookie: "better-auth.session_token=test-cookie" },
    });
    expect(unclaimed.status).toBe(503);
    await unclaimed.text();

    // Once claimed, avatar requests with session cookies and bearer tokens bypass actorMiddleware and SQL completely.
    standby = false;
    const cold = await fetch(`${baseUrl}/api/agent-avatars/cap-v1/arctic-blue/rest.png?size=24&scale=1`, {
      headers: {
        cookie: "better-auth.session_token=test-cookie",
        authorization: "Bearer pcp_invalid_agent_key",
      },
    });
    expect(cold.status).toBe(200);
    expect(cold.headers.get("server-timing")).toBeTruthy();
    const etag = cold.headers.get("etag")!;
    expect(Buffer.from(await cold.arrayBuffer())).toEqual(Buffer.from("png-bytes"));

    const warm304 = await fetch(`${baseUrl}/api/agent-avatars/cap-v1/arctic-blue/rest.png?size=24&scale=1`, {
      headers: {
        cookie: "better-auth.session_token=test-cookie",
        "If-None-Match": etag,
      },
    });
    expect(warm304.status).toBe(304);
    expect(resolveSession).not.toHaveBeenCalled();
    expect(offlineDb.select).not.toHaveBeenCalled();
    expect(offlineDb.execute).not.toHaveBeenCalled();
  });

  it("uses tsx worker bootstrap only for TypeScript sources without an inherited tsx loader and keeps workers warm for 15 minutes", () => {
    expect(shouldUseTsxWorkerBootstrap({ isTypeScriptSource: false, execArgv: [] })).toBe(false);
    expect(shouldUseTsxWorkerBootstrap({ isTypeScriptSource: false, execArgv: ["--import", "tsx"] })).toBe(false);
    expect(shouldUseTsxWorkerBootstrap({ isTypeScriptSource: true, execArgv: [] })).toBe(true);
    expect(
      shouldUseTsxWorkerBootstrap({
        isTypeScriptSource: true,
        execArgv: ["--import", "file:///node_modules/tsx/dist/loader.mjs"],
      }),
    ).toBe(false);
    expect(DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS).toBe(15 * 60_000);
  });

  it("prewarms one unref'd idle worker on demand and cleans up deterministically on dispose", async () => {
    const pool = createAgentAvatarPool({
      concurrency: 2,
      maxQueue: 64,
      idleTimeoutMs: DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS,
      prewarmOnCreate: true,
    });
    cleanups.push(() => pool.dispose());
    expect(pool.workerCount).toBe(1);
    expect(pool.idleCount).toBe(1);
    // Calling prewarm again while a worker already exists is an idempotent no-op.
    expect(pool.prewarm()).toBe(false);
    expect(pool.workerCount).toBe(1);

    const png = await pool.render(request);
    expect(await sharp(png).metadata()).toMatchObject({ width: 48, height: 48, format: "png", hasAlpha: true });
    expect(pool.workerCount).toBe(1);
    expect(pool.idleCount).toBe(1);

    await pool.dispose();
    expect(pool.workerCount).toBe(0);
    expect(pool.idleCount).toBe(0);
    expect(pool.prewarm()).toBe(false);

    // Verify prewarmed worker + idle timer stay unref'd so a Node process exits cleanly without calling dispose().
    const execFileAsync = promisify(execFile);
    const dir = await mkdtemp(path.join(os.tmpdir(), "agent-avatar-prewarm-unref-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const serverRoot = fileURLToPath(new URL("../..", import.meta.url));
    const poolModuleUrl = new URL("../services/agent-avatar-pool.ts", import.meta.url).href;
    const tsxLoaderUrl = import.meta.resolve("tsx");
    const probePath = path.join(dir, "prewarm-unref-probe.ts");
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(
      probePath,
      [
        `import { createAgentAvatarPool, DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS } from ${JSON.stringify(poolModuleUrl)};`,
        "const pool = createAgentAvatarPool({ concurrency: 1, idleTimeoutMs: DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS, prewarmOnCreate: true });",
        "process.stdout.write(JSON.stringify({ workerCount: pool.workerCount, idleCount: pool.idleCount }));",
      ].join("\n"),
    );
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const { stdout } = await execFileAsync(process.execPath, ["--import", tsxLoaderUrl, probePath], {
      cwd: serverRoot,
      env,
      timeout: 10_000,
    });
    expect(JSON.parse(stdout)).toEqual({ workerCount: 1, idleCount: 1 });
  }, 20_000);

  it("renders PNGs from TypeScript source when Node inherits --import tsx in process.execArgv", async () => {
    const execFileAsync = promisify(execFile);
    const dir = await mkdtemp(path.join(os.tmpdir(), "agent-avatar-inherited-tsx-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const serverRoot = fileURLToPath(new URL("../..", import.meta.url));
    const poolModuleUrl = new URL("../services/agent-avatar-pool.ts", import.meta.url).href;
    const sharedModuleUrl = new URL("../../../packages/shared/src/index.ts", import.meta.url).href;
    const tsxLoaderUrl = import.meta.resolve("tsx");
    const runnerPath = path.join(dir, "inherited-tsx-probe.ts");
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));

    await writeFile(
      runnerPath,
      [
        `import { appearanceForPalette } from ${JSON.stringify(sharedModuleUrl)};`,
        `import { createAgentAvatarPool, shouldUseTsxWorkerBootstrap } from ${JSON.stringify(poolModuleUrl)};`,
        "if (shouldUseTsxWorkerBootstrap({ isTypeScriptSource: true })) {",
        '  throw new Error("Expected inherited tsx loader to disable tsImport eval bootstrap");',
        "}",
        "const pool = createAgentAvatarPool({ concurrency: 1 });",
        'const png = await pool.render({ appearance: appearanceForPalette("arctic-blue"), size: 24, scale: 2, pose: "rest", muted: false });',
        'process.stdout.write(JSON.stringify({ pngBase64: png.toString("base64") }));',
      ].join("\n"),
    );

    const env = { ...process.env };
    delete env.NODE_OPTIONS;

    const { stdout } = await execFileAsync(process.execPath, ["--import", tsxLoaderUrl, runnerPath], {
      cwd: serverRoot,
      env,
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout) as { pngBase64: string };
    const png = Buffer.from(parsed.pngBase64, "base64");
    expect(await sharp(png).metadata()).toMatchObject({ width: 48, height: 48, format: "png", hasAlpha: true });
  }, 20_000);

  it("renders PNGs from the compiled runtime bundle in plain Node without loading tsx and exits cleanly while idle", async () => {
    const execFileAsync = promisify(execFile);
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-avatar-runtime-bundle-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const serverRoot = fileURLToPath(new URL("../..", import.meta.url));
    await symlink(path.join(repoRoot, "node_modules"), path.join(root, "node_modules"), "dir");
    await mkdir(path.join(root, "server", "node_modules", "@paperclipai"), { recursive: true });
    await symlink(
      path.join(repoRoot, "packages", "shared"),
      path.join(root, "server", "node_modules", "@paperclipai", "shared"),
      "dir",
    );
    await symlink(
      path.join(serverRoot, "node_modules", "sharp"),
      path.join(root, "server", "node_modules", "sharp"),
      "dir",
    );
    await mkdir(path.join(root, "server", "node_modules", "tsx"), { recursive: true });
    await writeFile(
      path.join(root, "server", "node_modules", "tsx", "package.json"),
      JSON.stringify({ name: "tsx", type: "module", exports: { "./esm/api": "./poison.mjs" } }),
    );
    await writeFile(
      path.join(root, "server", "node_modules", "tsx", "poison.mjs"),
      'throw new Error("tsx must not load in compiled runtime bundle");\n',
    );
    await writeFile(path.join(root, "server", "package.json"), JSON.stringify({ name: "@paperclipai/server", type: "module" }));

    const distServices = path.join(root, "server", "dist", "services");
    await mkdir(distServices, { recursive: true });
    for (const name of ["agent-avatar-pool", "agent-avatar-worker"]) {
      const tsSource = await readFile(new URL(`../services/${name}.ts`, import.meta.url), "utf8");
      const compiled = await transform(tsSource, { loader: "ts", format: "esm", target: "node24" });
      await writeFile(path.join(distServices, `${name}.js`), compiled.code);
    }

    const entry = path.join(root, "server", "dist", "index.js");
    await writeFile(
      entry,
      [
        'import { appearanceForPalette } from "@paperclipai/shared";',
        'import { createAgentAvatarPool } from "./services/agent-avatar-pool.js";',
        "const pool = createAgentAvatarPool({ concurrency: 1 });",
        'const png = await pool.render({ appearance: appearanceForPalette("arctic-blue"), size: 24, scale: 2, pose: "rest", muted: false });',
        'process.stdout.write(JSON.stringify({ pngBase64: png.toString("base64") }));',
      ].join("\n"),
    );

    const outdir = path.join(root, "server", "dist-runtime");
    const bundled = await bundleRuntime({ entry, outdir });
    const env = { ...process.env };
    delete env.NODE_OPTIONS;

    const { stdout } = await execFileAsync(process.execPath, [bundled.outfile], {
      cwd: path.join(root, "server"),
      env,
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout) as { pngBase64: string };
    const png = Buffer.from(parsed.pngBase64, "base64");
    expect(await sharp(png).metadata()).toMatchObject({ width: 48, height: 48, format: "png", hasAlpha: true });
  }, 20_000);

  it("renders and caches cold default HTTP /api/agent-avatars/cap-v1/* requests in memory without remote storage round-trips", async () => {
    const previousEnv = {
      PAPERCLIP_STORAGE_PROVIDER: process.env.PAPERCLIP_STORAGE_PROVIDER,
      PAPERCLIP_STORAGE_S3_BUCKET: process.env.PAPERCLIP_STORAGE_S3_BUCKET,
      PAPERCLIP_STORAGE_S3_REGION: process.env.PAPERCLIP_STORAGE_S3_REGION,
    };
    process.env.PAPERCLIP_STORAGE_PROVIDER = "s3";
    process.env.PAPERCLIP_STORAGE_S3_BUCKET = "avatar-cold-unreachable-test";
    process.env.PAPERCLIP_STORAGE_S3_REGION = "us-east-1";

    const send = vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => {
      throw new Error("Remote S3 storage must not be called for deterministic cap-v1 avatars");
    });

    try {
      const render = vi.fn(async () => Buffer.from("memory-only-png"));
      const memoryService = createAgentAvatarService(null, render);
      const coalesced = await Promise.all(Array.from({ length: 6 }, () => memoryService.get(request)));
      expect(render).toHaveBeenCalledTimes(1);
      expect(coalesced.every((item) => item.bytes.equals(Buffer.from("memory-only-png")))).toBe(true);
      expect((await memoryService.get(request)).etag).toBe(coalesced[0]!.etag);
      expect(render).toHaveBeenCalledTimes(1);

      const routes = agentAvatarRoutes();
      cleanups.push(() => routes.close());
      const app = express();
      app.use("/api", routes.router);
      const server = await new Promise<Server>((resolve) => {
        const running = app.listen(0, "127.0.0.1", () => resolve(running));
      });
      cleanups.push(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      });
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent-avatars/cap-v1/arctic-blue/rest.png?size=24&scale=2`;

      const coldResponses = await Promise.all(Array.from({ length: 4 }, () => fetch(url)));
      for (const response of coldResponses) {
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toContain("immutable");
        const bytes = Buffer.from(await response.arrayBuffer());
        expect(await sharp(bytes).metadata()).toMatchObject({ width: 48, height: 48, format: "png", hasAlpha: true });
      }
      expect(send).not.toHaveBeenCalled();

      const etag = coldResponses[0]!.headers.get("etag")!;
      const warm304 = await fetch(url, { headers: { "If-None-Match": etag } });
      expect(warm304.status).toBe(304);
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 20_000);

  it("short-circuits matching If-None-Match to 304 on a cold service with 0 renders while still validating invalid params", async () => {
    // First obtain the deterministic strong ETag from one instance.
    const firstRender = vi.fn(async () => Buffer.from("png-bytes"));
    const firstUrl = await serve(createAgentAvatarService(await storage(), firstRender));
    const initial = await fetch(`${firstUrl}?size=24&scale=2`);
    expect(initial.status).toBe(200);
    const etag = initial.headers.get("etag")!;
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    await initial.arrayBuffer();
    expect(firstRender).toHaveBeenCalledTimes(1);

    // On a brand-new cold service (empty memory cache, empty storage), matching If-None-Match
    // returns 304 without ever calling storage or rendering.
    const coldProvider = await storage();
    const coldGetSpy = vi.spyOn(coldProvider, "getObject");
    const coldRender = vi.fn(async () => Buffer.from("should-not-render"));
    const coldService = createAgentAvatarService(coldProvider, coldRender);
    const coldUrl = await serve(coldService);

    const exact304 = await fetch(`${coldUrl}?size=24&scale=2`, { headers: { "If-None-Match": etag } });
    expect(exact304.status).toBe(304);
    expect(exact304.headers.get("etag")).toBe(etag);
    expect(exact304.headers.get("cache-control")).toContain("immutable");

    const weak304 = await fetch(`${coldUrl}?size=24&scale=2`, { headers: { "If-None-Match": `W/${etag}` } });
    expect(weak304.status).toBe(304);

    const wildcard304 = await fetch(`${coldUrl}?size=24&scale=2`, { headers: { "If-None-Match": "*" } });
    expect(wildcard304.status).toBe(304);

    // Invalid params still return 400 even when If-None-Match: * is supplied.
    for (const badUrl of [
      `${coldUrl}?size=99999`,
      `${coldUrl}?scale=3`,
      coldUrl.replace("arctic-blue", "not-a-palette"),
      coldUrl.replace("rest.png", "not-a-pose.png"),
    ]) {
      const invalid = await fetch(badUrl, { headers: { "If-None-Match": "*" } });
      expect(invalid.status).toBe(400);
      expect(invalid.headers.get("cache-control")).toBe("no-store");
      await invalid.text();
    }

    expect(coldRender).not.toHaveBeenCalled();
    expect(coldGetSpy).not.toHaveBeenCalled();
    expect(DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY).toBe(Math.min(4, Math.max(2, os.availableParallelism())));
  });
});
