import { createHash, createHmac } from "node:crypto";

export interface AwsSigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SignAwsSigV4RequestInput {
  method: string;
  url: URL | string;
  region: string;
  service: string;
  credentials: AwsSigV4Credentials;
  headers?: Record<string, string>;
  body?: Uint8Array | Buffer | string;
  now?: Date;
  /** Use `"UNSIGNED-PAYLOAD"` only when explicitly supported (e.g. S3); Bedrock/AgentCore require SHA-256 payload hash. */
  unsignedPayload?: boolean;
  /** AWS S3 uses single-URI encoding; all other AWS REST services (bedrock, bedrock-agentcore, sts) double-encode raw wire path segments. */
  singleEncodePath?: boolean;
}

function sha256Hex(data: Uint8Array | Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/**
 * Computes the SigV4 canonical URI from the wire URL pathname.
 *
 * Non-S3 AWS services (`bedrock`, `bedrock-agentcore`, `sts`) treat percent-encoded
 * characters already present on the wire (such as `arn%3Aaws%3A...` in `/runtimes/{arn}/invocations`
 * or `us.amazon.nova-2-lite-v1%3A0` in `/model/{id}/converse-stream`) as raw segment
 * bytes and RFC-3986 encode them once more (`%3A` -> `%253A`).
 */
export function canonicalizeSigV4Path(
  rawPathname: string,
  singleEncode = false,
): string {
  if (!rawPathname || rawPathname === "/") return "/";
  const segments = rawPathname.split("/");
  const encoded = segments.map((seg) => {
    if (!seg) return "";
    if (singleEncode) {
      try {
        return encodeRfc3986(decodeURIComponent(seg));
      } catch {
        return encodeRfc3986(seg);
      }
    }
    return encodeRfc3986(seg);
  });
  const joined = encoded.join("/");
  return joined.startsWith("/") ? joined : `/${joined}`;
}

export function canonicalizeSigV4Query(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  searchParams.forEach((val, key) => {
    pairs.push([encodeRfc3986(key), encodeRfc3986(val)]);
  });
  pairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

export function signAwsSigV4Request(
  input: SignAwsSigV4RequestInput,
): Record<string, string> {
  const parsedUrl = typeof input.url === "string" ? new URL(input.url) : input.url;
  const method = input.method.toUpperCase();
  const now = input.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = input.unsignedPayload
    ? "UNSIGNED-PAYLOAD"
    : sha256Hex(input.body ?? "");

  const outHeaders: Record<string, string> = {};
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (v === undefined || v === null) continue;
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "host" || lower === "x-amz-date" || lower === "x-amz-security-token" || lower === "x-amz-content-sha256") {
      continue;
    }
    outHeaders[k] = v;
    lowerMap.set(lower, v.trim().replace(/\s+/g, " "));
  }

  const hostHeader = parsedUrl.host;
  lowerMap.set("host", hostHeader);
  outHeaders["x-amz-date"] = amzDate;
  lowerMap.set("x-amz-date", amzDate);
  outHeaders["x-amz-content-sha256"] = payloadHash;
  lowerMap.set("x-amz-content-sha256", payloadHash);

  if (input.credentials.sessionToken) {
    outHeaders["x-amz-security-token"] = input.credentials.sessionToken;
    lowerMap.set("x-amz-security-token", input.credentials.sessionToken);
  }

  const signedHeaderNames = [...lowerMap.keys()].sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${lowerMap.get(name)!}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalUri = canonicalizeSigV4Path(
    parsedUrl.pathname,
    Boolean(input.singleEncodePath),
  );
  const canonicalQuery = canonicalizeSigV4Query(parsedUrl.searchParams);
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  outHeaders.Authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return outHeaders;
}

export interface AwsEventStreamFrame {
  headers: Record<string, string>;
  payload: Buffer;
}

const MAX_EVENTSTREAM_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Streaming decoder for AWS `application/vnd.amazon.eventstream` binary frames
 * returned by Bedrock `InvokeModelWithResponseStream` and `ConverseStream`.
 *
 * Frame layout:
 * - 0..4:   total byte length (uint32 BE, >= 16)
 * - 4..8:   headers byte length (uint32 BE)
 * - 8..12:  prelude CRC32
 * - 12..(12 + headersLen): key/type/value headers
 * - (12 + headersLen)..(totalLen - 4): payload bytes
 * - (totalLen - 4)..totalLen: message CRC32
 */
export class AwsEventStreamDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  hasBufferedBytes(): boolean {
    return this.buffer.length > 0;
  }

  push(chunk: Uint8Array | Buffer): AwsEventStreamFrame[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer =
      this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);

    const frames: AwsEventStreamFrame[] = [];
    while (this.buffer.length >= 12) {
      const totalLen = this.buffer.readUInt32BE(0);
      const headersLen = this.buffer.readUInt32BE(4);
      if (
        totalLen < 16 ||
        totalLen > MAX_EVENTSTREAM_FRAME_BYTES ||
        12 + headersLen > totalLen - 4
      ) {
        throw new Error(`Invalid AWS eventstream frame prelude (totalLen=${totalLen}, headersLen=${headersLen})`);
      }
      if (this.buffer.length < totalLen) break;

      const frameBuf = this.buffer.subarray(0, totalLen);
      this.buffer = this.buffer.subarray(totalLen);

      const headers = parseEventStreamHeaders(
        frameBuf.subarray(12, 12 + headersLen),
      );
      const payload = frameBuf.subarray(12 + headersLen, totalLen - 4);
      frames.push({ headers, payload });
    }
    return frames;
  }
}

function parseEventStreamHeaders(buf: Buffer): Record<string, string> {
  const headers: Record<string, string> = {};
  let offset = 0;
  while (offset < buf.length) {
    const nameLen = buf.readUInt8(offset);
    offset += 1;
    if (offset + nameLen + 1 > buf.length) break;
    const name = buf.subarray(offset, offset + nameLen).toString("utf8");
    offset += nameLen;
    const valueType = buf.readUInt8(offset);
    offset += 1;

    switch (valueType) {
      case 0: // bool true
        headers[name] = "true";
        break;
      case 1: // bool false
        headers[name] = "false";
        break;
      case 2: // byte
        headers[name] = String(buf.readInt8(offset));
        offset += 1;
        break;
      case 3: // short
        headers[name] = String(buf.readInt16BE(offset));
        offset += 2;
        break;
      case 4: // int
        headers[name] = String(buf.readInt32BE(offset));
        offset += 4;
        break;
      case 5: // long / timestamp
      case 8:
        headers[name] = String(buf.readBigInt64BE(offset));
        offset += 8;
        break;
      case 6: // byte array
      case 7: { // string
        if (offset + 2 > buf.length) return headers;
        const valLen = buf.readUInt16BE(offset);
        offset += 2;
        if (offset + valLen > buf.length) return headers;
        const slice = buf.subarray(offset, offset + valLen);
        headers[name] =
          valueType === 7 ? slice.toString("utf8") : slice.toString("base64");
        offset += valLen;
        break;
      }
      case 9: // uuid
        if (offset + 16 > buf.length) return headers;
        headers[name] = buf.subarray(offset, offset + 16).toString("hex");
        offset += 16;
        break;
      default:
        return headers;
    }
  }
  return headers;
}
