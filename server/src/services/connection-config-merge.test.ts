import { describe, expect, it } from "vitest";

import { mergeConnectionConfigPatch } from "./connection-config-merge.js";

describe("mergeConnectionConfigPatch", () => {
  it("keeps a declared toolTimeoutMs when a patch mentions other keys", () => {
    const stored = { url: "https://mcp.example/rpc", toolTimeoutMs: 180_000 };
    expect(mergeConnectionConfigPatch(stored, { quarantineNewEntries: true }))
      .toEqual({ url: "https://mcp.example/rpc", toolTimeoutMs: 180_000, quarantineNewEntries: true });
  });

  it("lets the patch overwrite a key it does mention", () => {
    expect(mergeConnectionConfigPatch({ toolTimeoutMs: 180_000 }, { toolTimeoutMs: 300_000 }))
      .toEqual({ toolTimeoutMs: 300_000 });
  });

  it("deletes a key only when the patch sets it to null", () => {
    const stored = { url: "https://mcp.example/rpc", toolTimeoutMs: 180_000 };
    expect(mergeConnectionConfigPatch(stored, { toolTimeoutMs: null })).toEqual({ url: "https://mcp.example/rpc" });
    expect(mergeConnectionConfigPatch(stored, { toolTimeoutMs: undefined as unknown as null })).toEqual(stored);
  });

  it("merges nested objects so an edit to one field keeps its siblings", () => {
    const stored = { env: { A: "1", B: "2", TOOL_TIMEOUT: "180000" } };
    expect(mergeConnectionConfigPatch(stored, { env: { A: "9" } }))
      .toEqual({ env: { A: "9", B: "2", TOOL_TIMEOUT: "180000" } });
  });

  it("replaces arrays wholesale rather than merging index by index", () => {
    const stored = { allowedSpreadsheetIds: ["a", "b", "c"] };
    expect(mergeConnectionConfigPatch(stored, { allowedSpreadsheetIds: ["z"] }))
      .toEqual({ allowedSpreadsheetIds: ["z"] });
  });

  it("tolerates missing stored config and does not mutate its inputs", () => {
    const stored = { toolTimeoutMs: 180_000 };
    const patch = { url: "https://mcp.example/rpc" };
    expect(mergeConnectionConfigPatch(undefined, patch)).toEqual({ url: "https://mcp.example/rpc" });
    expect(mergeConnectionConfigPatch(null, patch)).toEqual({ url: "https://mcp.example/rpc" });
    expect(mergeConnectionConfigPatch(stored, undefined)).toEqual({ toolTimeoutMs: 180_000 });
    expect(stored).toEqual({ toolTimeoutMs: 180_000 });
    expect(patch).toEqual({ url: "https://mcp.example/rpc" });
  });
});