import { describe, expect, it } from "vitest";
import { googleWorkspaceRestMaxResultBytes, remoteResponseTooLargeError } from "../services/tool-gateway.js";

describe("remote MCP response size limit", () => {
  it("names the effective limit and the setting in the error", () => {
    for (const maxBytes of [262_144, 1_000_000, 10_000_000]) {
      const error = remoteResponseTooLargeError(maxBytes);
      expect(error.status).toBe(502);
      expect(error.reasonCode).toBe("mcp_remote_response_too_large");
      expect(error.details).toEqual({ maxBytes });
      expect(error.message).toContain(`size limit of ${maxBytes.toLocaleString("en-US")} bytes`);
      expect(error.message).toContain("smaller page size");
      expect(error.message).toContain("Instance settings > General > Remote MCP response size limit");
    }
  });

  it("keeps the Google Workspace REST result limit equal to the MCP limit less framing", () => {
    expect(googleWorkspaceRestMaxResultBytes(1_000_000)).toBe(999_885);
    expect(googleWorkspaceRestMaxResultBytes(2_000_000)).toBe(1_999_885);
    expect(googleWorkspaceRestMaxResultBytes(10_000_000) - googleWorkspaceRestMaxResultBytes(262_144)).toBe(10_000_000 - 262_144);
  });
});
