import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertSemanticInputJsonBounds,
  MAX_ENVELOPE_CANONICAL_JSON_DEPTH,
  MAX_SEMANTIC_INPUT_JSON_DEPTH,
  MAX_SEMANTIC_INPUT_JSON_NODES,
  SEMANTIC_INPUT_ENVELOPE_WRAPPER_DEPTH_HEADROOM,
} from "./semantic-input-bounds.js";

describe("semantic input bounds contract", () => {
  it("matches Rust durable state canonical JSON depth and node limits", () => {
    const rustStateSource = readFileSync(
      new URL("../../runner/crates/runner-core/src/durable/state.rs", import.meta.url),
      "utf8",
    );
    const rustDepthMatch = rustStateSource.match(
      /const MAX_SEMANTIC_INPUT_JSON_DEPTH:\s*usize\s*=\s*(\d+);/,
    );
    const rustNodesMatch = rustStateSource.match(
      /const MAX_SEMANTIC_INPUT_JSON_NODES:\s*usize\s*=\s*([\d_]+);/,
    );
    expect(Number(rustDepthMatch?.[1])).toBe(MAX_SEMANTIC_INPUT_JSON_DEPTH);
    expect(Number(rustNodesMatch?.[1]?.replaceAll("_", ""))).toBe(
      MAX_SEMANTIC_INPUT_JSON_NODES,
    );
    expect(MAX_ENVELOPE_CANONICAL_JSON_DEPTH).toBe(
      MAX_SEMANTIC_INPUT_JSON_DEPTH + SEMANTIC_INPUT_ENVELOPE_WRAPPER_DEPTH_HEADROOM,
    );
  });

  it("enforces depth and node bounds iteratively", () => {
    let validDepth: unknown = { leaf: 1 };
    for (let depth = 0; depth < MAX_SEMANTIC_INPUT_JSON_DEPTH - 1; depth += 1) {
      validDepth = { nested: validDepth };
    }
    expect(() => assertSemanticInputJsonBounds(validDepth, "Test input")).not.toThrow();

    const overDepth = { nested: validDepth };
    expect(() => assertSemanticInputJsonBounds(overDepth, "Test input")).toThrow(
      `Test input exceed the ${MAX_SEMANTIC_INPUT_JSON_DEPTH}-level canonical JSON depth limit`,
    );
  });
});
