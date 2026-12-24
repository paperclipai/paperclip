import { describe, expect, it } from "vitest";

import {
  mergeConnectionConfigPatch,
  resolveUpdatedConnectionConfig,
} from "./connection-config-merge.js";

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

  it("returns a result that shares no nested value with either input", () => {
    const stored = { env: { A: "1", B: "2" }, tags: ["x"] };
    const patch = { env: { C: "3" }, tags: ["y"] };
    const result = mergeConnectionConfigPatch(stored, patch);

    expect(result).toEqual({ env: { A: "1", B: "2", C: "3" }, tags: ["y"] });
    // Mutating the result must not write through into the caller's objects.
    (result.env as Record<string, string>).A = "tampered";
    (result.tags as string[]).push("tampered");
    expect(stored).toEqual({ env: { A: "1", B: "2" }, tags: ["x"] });
    expect(patch).toEqual({ env: { C: "3" }, tags: ["y"] });
  });

  it("passes non-plain values through instead of flattening them", () => {
    const at = new Date("2026-12-24T00:00:00.000Z");
    const result = mergeConnectionConfigPatch({}, { declaredAt: at });
    expect(result.declaredAt).toBe(at);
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

// The branch selection `updateConnection` performs (M3, YHF-1177): which of
// the three inputs wins must be pinned here, because a pure merge function
// cannot catch a wiring mistake at the call site.
describe("resolveUpdatedConnectionConfig", () => {
  const stored = { url: "https://mcp.example/rpc", toolTimeoutMs: 180_000 };

  it("key-merges the patch over the stored config when a config patch is present", () => {
    expect(
      resolveUpdatedConnectionConfig(stored, { quarantineNewEntries: true }, undefined),
    ).toEqual({ url: "https://mcp.example/rpc", toolTimeoutMs: 180_000, quarantineNewEntries: true });
  });

  it("writes the transportConfig block verbatim when no config patch is present", () => {
    // Pins the declared scope of YHF-1177: the transportConfig path is still a
    // whole-block write (tracked separately); this test must be updated — not
    // silently kept green — if that path ever gains merge semantics.
    const transport = { endpoint: "https://other.example/rpc" };
    expect(resolveUpdatedConnectionConfig(stored, undefined, transport)).toBe(transport);
  });

  it("keeps the stored config untouched when the request mentions neither block", () => {
    expect(resolveUpdatedConnectionConfig(stored, undefined, undefined)).toEqual(stored);
  });
});
