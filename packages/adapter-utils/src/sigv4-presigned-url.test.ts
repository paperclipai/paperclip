import { describe, expect, it } from "vitest";
import {
  containsSigV4PresignedUrl,
  protectSigV4PresignedUrlParameters,
} from "./sigv4-presigned-url.js";

describe("SigV4 presigned URL candidate delimiters", () => {
  const query = [
    "X-Amz-Algorithm=AWS4-HMAC-SHA256",
    "X-Amz-Credential=AKIAEXAMPLE%2F20261118%2Fus-east-1%2Fs3%2Faws4_request",
    "X-Amz-Date=20261118T063600Z",
    "X-Amz-Expires=900",
    "X-Amz-SignedHeaders=host",
    `X-Amz-Signature=${"a".repeat(64)}`,
  ].join("&");

  it("detects URLs with a long internal delimiter run within one second", () => {
    const input = `https://example.com/${".".repeat(131_072)}x?${query}`;
    const startedAt = performance.now();
    const result = containsSigV4PresignedUrl(input);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(result).toBe(true);
  });

  it("protects URLs with a long internal delimiter run within one second", () => {
    const input = `https://example.com/${".".repeat(131_072)}x?${query}`;
    const startedAt = performance.now();
    const result = protectSigV4PresignedUrlParameters(input, () => false);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(result.text).not.toContain("X-Amz-Credential=");
    expect(result.restore(result.text)).toBe(input);
  });

  it.each(["", ")", "]", "}", ".", ",", ";", ").", ",;)", ")]}.,;", ".".repeat(131_072)])(
    "preserves trailing punctuation for suffix case %#",
    (trailing) => {
      const input = `https://example.com/file?${query}${trailing}`;
      expect(containsSigV4PresignedUrl(input)).toBe(true);
      const result = protectSigV4PresignedUrlParameters(input, () => false);
      expect(result.text).not.toContain("X-Amz-Credential=");
      expect(result.text.endsWith(trailing)).toBe(true);
      expect(result.restore(result.text)).toBe(input);
    },
  );
});
