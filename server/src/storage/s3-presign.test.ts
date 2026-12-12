import { describe, expect, it } from "vitest";
import { presignS3Url } from "./s3-presign.js";

describe("presignS3Url", () => {
  it("matches the official AWS S3 SigV4 presigned GET query-string example", () => {
    // Official AWS SigV4 documentation example:
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    // Note: The official example uses host `examplebucket.s3.amazonaws.com` (legacy us-east-1 endpoint).
    // Verify with custom endpoint matching that exact host so signature matches byte-for-byte.
    const result = presignS3Url({
      method: "GET",
      bucket: "examplebucket",
      region: "us-east-1",
      key: "test.txt",
      endpoint: "https://s3.amazonaws.com",
      forcePathStyle: false,
      credentials: {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      expiresInSeconds: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
    });

    expect(result.method).toBe("GET");
    expect(result.headers).toEqual({});
    expect(result.url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt" +
        "?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z" +
        "&X-Amz-Expires=86400" +
        "&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("signs PUT requests with content-type, sessionToken, and forcePathStyle endpoint", () => {
    const result = presignS3Url({
      method: "PUT",
      bucket: "paperclip-staging",
      region: "us-west-2",
      key: "company-1/computer-uploads/transfer-1/data.sqlite",
      endpoint: "http://127.0.0.1:9000",
      forcePathStyle: true,
      credentials: {
        accessKeyId: "minioadmin",
        secretAccessKey: "miniosecret",
        sessionToken: "temp-token-123",
      },
      expiresInSeconds: 900,
      contentType: "application/octet-stream",
      contentLength: 524288000,
      now: new Date("2026-04-01T12:00:00Z"),
    });

    expect(result.method).toBe("PUT");
    expect(result.headers).toEqual({
      "content-type": "application/octet-stream",
      "content-length": "524288000",
    });
    expect(result.expiresAt.toISOString()).toBe("2026-04-01T12:15:00.000Z");

    const parsed = new URL(result.url);
    expect(parsed.origin).toBe("http://127.0.0.1:9000");
    expect(parsed.pathname).toBe("/paperclip-staging/company-1/computer-uploads/transfer-1/data.sqlite");
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(parsed.searchParams.get("X-Amz-Security-Token")).toBe("temp-token-123");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(parsed.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});
