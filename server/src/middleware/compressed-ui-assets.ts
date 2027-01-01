import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import type { RequestHandler } from "express";
import { completeIdleReadOnlyResponse } from "./idle-admission.js";

const compress = promisify(brotliCompress);
const COMPRESSIBLE_EXTENSIONS = new Set([".js", ".css", ".svg", ".json"]);
const MIN_BYTES = 1024;

type CompressedAsset = { body: Buffer; etag: string; lastModified: string };

async function readWhole(filename: string): Promise<{ source: Buffer; mtimeMs: number } | null> {
  const file = await open(filename, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < MIN_BYTES) return null;
    const source = Buffer.allocUnsafe(info.size);
    let length = 0;
    while (length < info.size) {
      const { bytesRead } = await file.read(source, length, info.size - length, length);
      if (bytesRead === 0) return null;
      length += bytesRead;
    }
    return { source, mtimeMs: info.mtimeMs };
  } finally {
    await file.close();
  }
}

async function load(filename: string): Promise<CompressedAsset | null> {
  const file = await readWhole(filename);
  if (!file) return null;
  const size = file.source.length;
  const compressed = await compress(file.source, {
    chunkSize: Math.max(size, 64 * 1024),
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 4,
      [constants.BROTLI_PARAM_SIZE_HINT]: size,
    },
  });
  return {
    body: Buffer.from(compressed),
    etag: `"${size.toString(16)}-${Math.floor(file.mtimeMs).toString(16)}-br"`,
    lastModified: new Date(file.mtimeMs).toUTCString(),
  };
}

export function compressedUiAssets(root: string): RequestHandler {
  const directory = path.resolve(root);
  const cache = new Map<string, Promise<CompressedAsset | null>>();

  function assetFile(requestPath: string): string | null {
    let relative: string;
    try {
      relative = decodeURIComponent(requestPath);
    } catch {
      return null;
    }
    if (relative.includes("\0") || relative.split(/[\\/]/).some((part) => part.startsWith("."))) return null;
    const filename = path.join(directory, relative);
    if (!filename.startsWith(directory + path.sep)) return null;
    return COMPRESSIBLE_EXTENSIONS.has(path.extname(filename)) ? filename : null;
  }

  function read(filename: string): Promise<CompressedAsset | null> {
    const cached = cache.get(filename);
    if (cached) return cached;
    const loading = load(filename);
    cache.set(filename, loading);
    loading.then((asset) => { if (!asset) cache.delete(filename); }, () => cache.delete(filename));
    return loading;
  }

  return async (req, res, next) => {
    if (req.method !== "GET" || req.headers.range || !req.acceptsEncodings("br")) return next();
    const filename = assetFile(req.path);
    if (!filename) return next();
    const asset = await read(filename).catch(() => null);
    if (!asset) return next();
    const application = req.app;
    const complete = () => completeIdleReadOnlyResponse(req, application);
    if (res.destroyed) return complete();
    res.once("close", complete);
    res.vary("Accept-Encoding");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("ETag", asset.etag);
    res.set("Last-Modified", asset.lastModified);
    if (req.fresh) {
      res.status(304).end();
      return;
    }
    res.type(path.extname(filename));
    res.set("Content-Encoding", "br");
    res.set("Content-Length", String(asset.body.length));
    res.end(asset.body);
  };
}
