import { createHash, createHmac } from "node:crypto";
import type { PresignedUrlResult } from "./types.js";

const MAX_PRESIGN_EXPIRES_SECONDS = 604_800; // 7 days (SigV4 limit)
const MIN_PRESIGN_EXPIRES_SECONDS = 1;

export interface S3PresignCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface PresignS3UrlInput {
  method: "PUT" | "GET";
  bucket: string;
  region: string;
  key: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  credentials: S3PresignCredentials;
  expiresInSeconds: number;
  contentType?: string;
  contentLength?: number;
  now?: Date;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function hmacHex(key: Buffer, data: string): string {
  return createHmac("sha256", key).update(data, "utf8").digest("hex");
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeObjectKeyPath(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  const dateStamp = `${year}${month}${day}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${hours}${minutes}${seconds}Z`,
  };
}

function buildTargetUrl(input: {
  bucket: string;
  region: string;
  key: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}): { origin: string; host: string; canonicalUri: string } {
  const encodedKey = encodeObjectKeyPath(input.key);
  const encodedBucket = encodeRfc3986(input.bucket);

  if (input.endpoint) {
    const parsed = new URL(input.endpoint);
    const basePath = parsed.pathname.replace(/\/+$/, "");
    if (input.forcePathStyle) {
      const canonicalUri = `${basePath}/${encodedBucket}/${encodedKey}`;
      return {
        origin: parsed.origin,
        host: parsed.host,
        canonicalUri,
      };
    }
    const virtualHost = `${input.bucket}.${parsed.host}`;
    const canonicalUri = `${basePath}/${encodedKey}`;
    return {
      origin: `${parsed.protocol}//${virtualHost}`,
      host: virtualHost,
      canonicalUri,
    };
  }

  if (input.forcePathStyle) {
    const host = `s3.${input.region}.amazonaws.com`;
    return {
      origin: `https://${host}`,
      host,
      canonicalUri: `/${encodedBucket}/${encodedKey}`,
    };
  }

  const host = `${input.bucket}.s3.${input.region}.amazonaws.com`;
  return {
    origin: `https://${host}`,
    host,
    canonicalUri: `/${encodedKey}`,
  };
}

export function presignS3Url(input: PresignS3UrlInput): PresignedUrlResult {
  const now = input.now ?? new Date();
  const expiresInSeconds = Math.min(
    MAX_PRESIGN_EXPIRES_SECONDS,
    Math.max(MIN_PRESIGN_EXPIRES_SECONDS, Math.trunc(input.expiresInSeconds)),
  );
  const { amzDate, dateStamp } = formatAmzDate(now);
  const credentialScope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const { origin, host, canonicalUri } = buildTargetUrl(input);

  const normalizedContentType =
    input.method === "PUT" && input.contentType?.trim()
      ? input.contentType.trim().toLowerCase()
      : undefined;
  const normalizedContentLength =
    input.method === "PUT" &&
    typeof input.contentLength === "number" &&
    Number.isSafeInteger(input.contentLength) &&
    input.contentLength >= 0
      ? String(input.contentLength)
      : undefined;

  const headerEntries: Array<[string, string]> = [["host", host]];
  const returnHeaders: Record<string, string> = {};
  if (normalizedContentType) {
    headerEntries.push(["content-type", normalizedContentType]);
    returnHeaders["content-type"] = normalizedContentType;
  }
  if (normalizedContentLength !== undefined) {
    headerEntries.push(["content-length", normalizedContentLength]);
    returnHeaders["content-length"] = normalizedContentLength;
  }
  headerEntries.sort(([a], [b]) => a.localeCompare(b));

  const canonicalHeaders = `${headerEntries.map(([k, v]) => `${k}:${v}`).join("\n")}\n`;
  const signedHeaders = headerEntries.map(([k]) => k).join(";");

  const queryParams: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.credentials.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresInSeconds)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  if (input.credentials.sessionToken) {
    queryParams.push(["X-Amz-Security-Token", input.credentials.sessionToken]);
  }

  const encodedQuery = queryParams
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([ka, va], [kb, vb]) => ka.localeCompare(kb) || va.localeCompare(vb));
  const canonicalQueryString = encodedQuery.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmacHex(kSigning, stringToSign);

  const url = `${origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  return {
    url,
    method: input.method,
    headers: returnHeaders,
    expiresAt: new Date(now.getTime() + expiresInSeconds * 1000),
  };
}
