import { describe, expect, it } from "vitest";
import * as cloudStackJws from "./cloud-stack-jws.js";
import { CloudStackJwsError } from "./cloud-stack-jws.js";

describe("cloud-stack-jws", () => {
  it("preserves CloudStackJwsError fields and retires direct-env HTTP JWS client helpers", () => {
    const err = new CloudStackJwsError(
      "MCP broker plugin rejected the request",
      "CONNECTOR_REQUEST_FAILED",
      429,
      1_700_000_030_000,
      "RATE_LIMITED",
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("CloudStackJwsError");
    expect(err.code).toBe("CONNECTOR_REQUEST_FAILED");
    expect(err.status).toBe(429);
    expect(err.retryAt).toBe(1_700_000_030_000);
    expect(err.brokerReason).toBe("RATE_LIMITED");

    expect("cloudStackAuthConfigFromEnv" in cloudStackJws).toBe(false);
    expect("createCloudStackJwsClient" in cloudStackJws).toBe(false);
    expect("signCloudStackRequest" in cloudStackJws).toBe(false);
    expect("parseEd25519PrivateKey" in cloudStackJws).toBe(false);
  });
});
