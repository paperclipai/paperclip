import { badRequest } from "../errors.js";

/**
 * Strictly normalize a target remote path relative to the agent computer's `$HOME`.
 * Accepts `relative/path`, `./relative/path`, or `~/relative/path`.
 * Rejects absolute paths, `..` traversal, `~user/...`, backslashes, control chars,
 * URL schemes, and empty / home-root paths.
 */
export function normalizeComputerRemotePath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    throw badRequest("remotePath must be a string", { code: "invalid_remote_path" });
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw badRequest("remotePath must be between 1 and 4096 characters", {
      code: "invalid_remote_path",
    });
  }
  if (/[\\\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw badRequest("remotePath contains disallowed characters", {
      code: "invalid_remote_path",
    });
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    throw badRequest("remotePath must not be a URI", { code: "invalid_remote_path" });
  }
  if (trimmed.startsWith("/")) {
    throw badRequest("remotePath must be relative to $HOME; absolute paths are not allowed", {
      code: "invalid_remote_path",
    });
  }
  if (trimmed === "~" || (trimmed.startsWith("~") && !trimmed.startsWith("~/"))) {
    throw badRequest("remotePath must target a file inside $HOME", {
      code: "invalid_remote_path",
    });
  }

  let relative = trimmed.startsWith("~/") ? trimmed.slice(2) : trimmed;
  while (relative.startsWith("./")) {
    relative = relative.slice(2);
  }
  if (!relative || relative.endsWith("/")) {
    throw badRequest("remotePath must target a file inside $HOME", {
      code: "invalid_remote_path",
    });
  }

  const segments = relative.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw badRequest("remotePath must not contain path traversal or empty segments", {
      code: "invalid_remote_path",
    });
  }

  return segments.join("/");
}

/**
 * Self-contained Node.js script executed inside the agent's Paperclip Computer.
 * Reads its JSON payload from stdin so short-lived presigned URLs or download
 * bearer tokens never appear in process arguments (`ps` / `/proc/pid/cmdline`).
 */
export const COMPUTER_FILE_INSTALL_SCRIPT = String.raw`
const fs = require("node:fs/promises");
const { createWriteStream } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function ensureConfinedParentDirs(homeReal, segments) {
  let current = homeReal;
  for (const segment of segments) {
    const next = path.join(current, segment);
    let stat = null;
    try {
      stat = await fs.lstat(next);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        await fs.mkdir(next);
        stat = await fs.lstat(next);
      } else {
        throw err;
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw makeError("PATH_TRAVERSAL", "Parent path component is not a real directory inside $HOME");
    }
    const nextReal = await fs.realpath(next);
    if (!isWithin(homeReal, nextReal)) {
      throw makeError("PATH_TRAVERSAL", "Parent directory resolves outside $HOME");
    }
    current = nextReal;
  }
  return current;
}

(async () => {
  const raw = await readStdin();
  const input = JSON.parse(raw);
  const homeReal = await fs.realpath(os.homedir());

  if (
    typeof input.remotePath !== "string" ||
    !input.remotePath ||
    input.remotePath.startsWith("/") ||
    /[\\\u0000-\u001f\u007f]/u.test(input.remotePath)
  ) {
    throw makeError("INVALID_PATH", "Invalid remotePath");
  }
  const segments = input.remotePath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw makeError("PATH_TRAVERSAL", "Path traversal is not allowed");
  }

  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  const parentReal = await ensureConfinedParentDirs(homeReal, parentSegments);
  const targetPath = path.join(parentReal, fileName);
  if (!isWithin(homeReal, targetPath)) {
    throw makeError("PATH_TRAVERSAL", "Target path resolves outside $HOME");
  }

  let existing = null;
  try {
    existing = await fs.lstat(targetPath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (existing) {
    if (existing.isDirectory()) {
      throw makeError("TARGET_IS_DIRECTORY", "Target remotePath is a directory");
    }
    if (!input.overwrite) {
      throw makeError("TARGET_EXISTS", "Target file already exists and overwrite is false");
    }
  }

  const response = await fetch(input.downloadUrl, {
    method: "GET",
    headers: input.downloadHeaders || {},
  });
  if (!response.ok || !response.body) {
    throw makeError("DOWNLOAD_FAILED", "Failed to download staged object (HTTP " + response.status + ")");
  }

  const tempPath = path.join(parentReal, ".paperclip-upload-" + randomUUID() + ".tmp");
  const hash = createHash("sha256");
  let actualBytes = 0;
  const maxBytes = Number(input.maxBytes);
  const expectedSizeBytes = Number(input.expectedSizeBytes);

  const counterAndHasher = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      actualBytes += buf.length;
      if (actualBytes > maxBytes) {
        callback(makeError("SIZE_LIMIT_EXCEEDED", "File exceeds maximum allowed size"));
        return;
      }
      if (actualBytes > expectedSizeBytes) {
        callback(makeError("SIZE_MISMATCH", "File size exceeds declared sizeBytes"));
        return;
      }
      hash.update(buf);
      callback(null, buf);
    },
  });

  try {
    const sourceStream = Readable.fromWeb(response.body);
    const writeStream = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });

    if (input.contentEncoding === "gzip") {
      try {
        await pipeline(sourceStream, zlib.createGunzip(), counterAndHasher, writeStream);
      } catch (err) {
        if (err && (err.code === "SIZE_LIMIT_EXCEEDED" || err.code === "SIZE_MISMATCH")) {
          throw err;
        }
        if (err && typeof err.code === "string" && err.code.startsWith("Z_")) {
          throw makeError("DECOMPRESS_FAILED", "Failed to decompress gzip stream: " + err.message);
        }
        throw err;
      }
    } else {
      await pipeline(sourceStream, counterAndHasher, writeStream);
    }

    if (actualBytes !== expectedSizeBytes) {
      throw makeError(
        "SIZE_MISMATCH",
        "Expected " + expectedSizeBytes + " bytes but received " + actualBytes + " bytes",
      );
    }
    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== String(input.expectedSha256).toLowerCase()) {
      throw makeError(
        "CHECKSUM_MISMATCH",
        "SHA-256 mismatch: expected " + input.expectedSha256 + " but got " + actualSha256,
      );
    }

    if (!input.overwrite) {
      try {
        await fs.link(tempPath, targetPath);
        await fs.unlink(tempPath);
      } catch (err) {
        if (err && err.code === "EEXIST") {
          throw makeError("TARGET_EXISTS", "Target file already exists and overwrite is false");
        }
        if (err && (err.code === "EXDEV" || err.code === "EPERM" || err.code === "ENOTSUP")) {
          try {
            await fs.lstat(targetPath);
            throw makeError("TARGET_EXISTS", "Target file already exists and overwrite is false");
          } catch (statErr) {
            if (!statErr || statErr.code !== "ENOENT") throw statErr;
          }
          await fs.rename(tempPath, targetPath);
        } else {
          throw err;
        }
      }
    } else {
      await fs.rename(tempPath, targetPath);
    }

    process.stdout.write(
      JSON.stringify({
        ok: true,
        remotePath: input.remotePath,
        sizeBytes: actualBytes,
        sha256: actualSha256,
      }),
    );
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
})().catch((err) => {
  const code = err && typeof err.code === "string" ? err.code : "INSTALL_FAILED";
  const message = err && err.message ? String(err.message) : String(err);
  process.stderr.write(JSON.stringify({ ok: false, code, message }));
  process.exit(1);
});
`;
