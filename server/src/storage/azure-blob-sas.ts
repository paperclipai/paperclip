import { createHmac } from "node:crypto";
import { unprocessable } from "../errors.js";

export const AZURE_STORAGE_API_VERSION = "2023-11-03";
const AZURE_BLOB_HOST_PATTERN = /^([a-z0-9]{3,24})\.blob\.core\.windows\.net$/i;

export interface ParsedAzureContainerEndpoint {
  origin: string;
  serviceBasePath: string;
  basePath: string;
  accountName: string;
  containerName: string;
  isLoopbackTest: boolean;
}

export function parseValidatedAzureContainerUrl(input: {
  containerUrl: string;
  accountName?: string;
  containerName?: string;
  allowInsecureLoopbackForTest?: boolean;
}): ParsedAzureContainerEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(input.containerUrl.trim());
  } catch {
    throw unprocessable("Azure Blob containerUrl must be a valid URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw unprocessable(
      "Azure Blob containerUrl must not embed credentials, query parameters, or fragments",
    );
  }

  const allowLoopback =
    input.allowInsecureLoopbackForTest === true && process.env.NODE_ENV !== "production";
  const isLoopbackHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";

  if (parsed.protocol !== "https:") {
    if (!(allowLoopback && parsed.protocol === "http:" && isLoopbackHost)) {
      throw unprocessable("Azure Blob containerUrl must use HTTPS");
    }
  }

  const segments = parsed.pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowLoopback && isLoopbackHost) {
    const accountName = (input.accountName ?? segments[0] ?? "").toLowerCase();
    const containerName = (
      input.containerName ?? (segments.length >= 2 ? segments[1] : segments[0]) ?? ""
    ).toLowerCase();
    if (!/^[a-z0-9]{3,24}$/.test(accountName)) {
      throw unprocessable("Azure Storage accountName must be 3-24 lowercase alphanumeric characters");
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(containerName)) {
      throw unprocessable("Azure Blob containerName is invalid");
    }
    const hasAccountPrefix =
      segments.length >= 2 && segments[0]?.toLowerCase() === accountName;
    const basePath = hasAccountPrefix
      ? `/${accountName}/${containerName}`
      : `/${containerName}`;
    return {
      origin: parsed.origin,
      serviceBasePath: hasAccountPrefix ? `/${accountName}` : "",
      basePath,
      accountName,
      containerName,
      isLoopbackTest: true,
    };
  }

  const hostMatch = AZURE_BLOB_HOST_PATTERN.exec(parsed.hostname);
  if (!hostMatch) {
    throw unprocessable(
      "Azure Blob containerUrl host must match <account>.blob.core.windows.net",
    );
  }
  const hostAccount = hostMatch[1]!.toLowerCase();
  if (input.accountName && input.accountName.trim().toLowerCase() !== hostAccount) {
    throw unprocessable("Azure Storage accountName does not match containerUrl host");
  }
  if (segments.length !== 1) {
    throw unprocessable(
      "Azure Blob containerUrl path must name exactly one container (/<container>)",
    );
  }
  const containerName = segments[0]!.toLowerCase();
  if (input.containerName && input.containerName.trim().toLowerCase() !== containerName) {
    throw unprocessable("Azure Blob containerName does not match containerUrl path");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(containerName)) {
    throw unprocessable("Azure Blob containerName is invalid");
  }

  return {
    origin: parsed.origin,
    serviceBasePath: "",
    basePath: `/${containerName}`,
    accountName: hostAccount,
    containerName,
    isLoopbackTest: false,
  };
}

function buildCanonicalizedHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .filter(([name]) => name.toLowerCase().startsWith("x-ms-"))
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}:${value}\n`)
    .join("");
}

function buildCanonicalizedResource(
  accountName: string,
  url: URL,
  hasAccountPathPrefix: boolean,
): string {
  const pathPrefix = `/${accountName}/`;
  const resourcePath =
    hasAccountPathPrefix && (url.pathname === `/${accountName}` || url.pathname.startsWith(pathPrefix))
      ? url.pathname
      : `/${accountName}${url.pathname}`;

  const groupedParams = new Map<string, string[]>();
  for (const [key, value] of url.searchParams.entries()) {
    const lower = key.toLowerCase();
    const list = groupedParams.get(lower);
    if (list) list.push(value);
    else groupedParams.set(lower, [value]);
  }
  const queryLines = [...groupedParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, values]) => `\n${key}:${values.sort().join(",")}`)
    .join("");

  return `${resourcePath}${queryLines}`;
}

export function signSharedKeyAuthorization(input: {
  accountName: string;
  accountKeyBytes: Buffer;
  method: string;
  url: URL;
  headers: Record<string, string>;
  hasAccountPathPrefix?: boolean;
}): string {
  const getHeader = (target: string): string => {
    const found = Object.entries(input.headers).find(
      ([k]) => k.toLowerCase() === target.toLowerCase(),
    );
    return found ? found[1].trim() : "";
  };
  const rawLength = getHeader("content-length");
  const contentLengthForSig = rawLength === "" || rawLength === "0" ? "" : rawLength;

  const stringToSign = [
    input.method.toUpperCase(),
    getHeader("content-encoding"),
    getHeader("content-language"),
    contentLengthForSig,
    getHeader("content-md5"),
    getHeader("content-type"),
    getHeader("date"),
    getHeader("if-modified-since"),
    getHeader("if-match"),
    getHeader("if-none-match"),
    getHeader("if-unmodified-since"),
    getHeader("range"),
    `${buildCanonicalizedHeaders(input.headers)}${buildCanonicalizedResource(input.accountName, input.url, Boolean(input.hasAccountPathPrefix))}`,
  ].join("\n");

  const signature = createHmac("sha256", input.accountKeyBytes)
    .update(stringToSign, "utf8")
    .digest("base64");
  return `SharedKey ${input.accountName}:${signature}`;
}

export interface AzureUserDelegationKey {
  signedOid: string;
  signedTid: string;
  signedStart: string;
  signedExpiry: string;
  signedService: string;
  signedVersion: string;
  keyBytes: Buffer;
  expiresAtMs: number;
}

export function formatAzureSasUtc(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function extractXmlTag(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  const value = match?.[1]?.trim();
  if (!value) {
    throw new Error(`Azure UserDelegationKey response is missing <${tag}>`);
  }
  return decodeXmlEntities(value);
}

export function buildUserDelegationKeyRequestXml(startsAt: Date, expiresAt: Date): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="utf-8"?><KeyInfo><Start>${formatAzureSasUtc(startsAt)}</Start><Expiry>${formatAzureSasUtc(expiresAt)}</Expiry></KeyInfo>`,
    "utf8",
  );
}

export function parseUserDelegationKeyXml(xml: string): AzureUserDelegationKey {
  const signedOid = extractXmlTag(xml, "SignedOid");
  const signedTid = extractXmlTag(xml, "SignedTid");
  const signedStart = extractXmlTag(xml, "SignedStart");
  const signedExpiry = extractXmlTag(xml, "SignedExpiry");
  const signedService = extractXmlTag(xml, "SignedService");
  const signedVersion = extractXmlTag(xml, "SignedVersion");
  const rawValue = extractXmlTag(xml, "Value");
  const keyBytes = Buffer.from(rawValue, "base64");
  if (keyBytes.length === 0) {
    throw new Error("Azure UserDelegationKey Value is not valid base64");
  }
  const expiresAtMs = Date.parse(signedExpiry);
  if (!Number.isFinite(expiresAtMs)) {
    throw new Error("Azure UserDelegationKey SignedExpiry is not a valid timestamp");
  }
  return {
    signedOid,
    signedTid,
    signedStart,
    signedExpiry,
    signedService,
    signedVersion,
    keyBytes,
    expiresAtMs,
  };
}

export function createBlobServiceSasQuery(input: {
  accountName: string;
  containerName: string;
  blobKey: string;
  accountKeyBytes: Buffer;
  permissions: "r" | "cw";
  expiresAt: Date;
  startsAt: Date;
  allowHttpForLoopback: boolean;
}): string {
  const sv = AZURE_STORAGE_API_VERSION;
  const spr = input.allowHttpForLoopback ? "https,http" : "https";
  const st = formatAzureSasUtc(input.startsAt);
  const se = formatAzureSasUtc(input.expiresAt);
  const sr = "b";
  const sp = input.permissions;
  const canonicalizedResource = `/blob/${input.accountName}/${input.containerName}/${input.blobKey}`;

  // Azure Blob Service SAS StringToSign for version 2020-12-06+ (including 2023-11-03)
  const stringToSign = [
    sp, // signedPermissions
    st, // signedStart
    se, // signedExpiry
    canonicalizedResource,
    "", // signedIdentifier
    "", // signedIP
    spr, // signedProtocol
    sv, // signedVersion
    sr, // signedResource
    "", // signedSnapshotTime
    "", // signedEncryptionScope
    "", // rscc
    "", // rscd
    "", // rsce
    "", // rscl
    "", // rsct
  ].join("\n");

  const sig = createHmac("sha256", input.accountKeyBytes)
    .update(stringToSign, "utf8")
    .digest("base64");

  return new URLSearchParams({
    sv,
    spr,
    st,
    se,
    sr,
    sp,
    sig,
  }).toString();
}

export function createBlobUserDelegationSasQuery(input: {
  accountName: string;
  containerName: string;
  blobKey: string;
  delegationKey: AzureUserDelegationKey;
  permissions: "r" | "cw";
  expiresAt: Date;
  startsAt: Date;
  allowHttpForLoopback: boolean;
}): string {
  const sv = AZURE_STORAGE_API_VERSION;
  const spr = input.allowHttpForLoopback ? "https,http" : "https";
  const st = formatAzureSasUtc(input.startsAt);
  const se = formatAzureSasUtc(input.expiresAt);
  const sr = "b";
  const sp = input.permissions;
  const canonicalizedResource = `/blob/${input.accountName}/${input.containerName}/${input.blobKey}`;
  const { delegationKey } = input;

  // Azure Blob User Delegation SAS StringToSign for version 2020-12-06+ (24 fields).
  // Scoped strictly to this single blob resource (`sr=b`), method permissions (`sp`), and expiry (`se`).
  const stringToSign = [
    sp, // signedPermissions
    st, // signedStart
    se, // signedExpiry
    canonicalizedResource,
    delegationKey.signedOid, // skoid
    delegationKey.signedTid, // sktid
    delegationKey.signedStart, // skt
    delegationKey.signedExpiry, // ske
    delegationKey.signedService, // sks
    delegationKey.signedVersion, // skv
    "", // saoid (signedAuthorizedUserObjectId)
    "", // suoid (signedUnauthorizedUserObjectId)
    "", // scid (signedCorrelationId)
    "", // signedIP
    spr, // signedProtocol
    sv, // signedVersion
    sr, // signedResource
    "", // signedSnapshotTime
    "", // signedEncryptionScope
    "", // rscc
    "", // rscd
    "", // rsce
    "", // rscl
    "", // rsct
  ].join("\n");

  const sig = createHmac("sha256", delegationKey.keyBytes)
    .update(stringToSign, "utf8")
    .digest("base64");

  return new URLSearchParams({
    sv,
    spr,
    st,
    se,
    sr,
    sp,
    skoid: delegationKey.signedOid,
    sktid: delegationKey.signedTid,
    skt: delegationKey.signedStart,
    ske: delegationKey.signedExpiry,
    sks: delegationKey.signedService,
    skv: delegationKey.signedVersion,
    sig,
  }).toString();
}
