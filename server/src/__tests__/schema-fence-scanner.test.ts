import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  dedupeSchemaBlocks,
  scanSchemaFences,
} from "../services/schema-fence-scanner.js";

describe("scanSchemaFences (linear O(N) CommonMark scanner)", () => {
  it("completes 5,000 repeated unterminated ```json lines in under 50ms without quadratic rescanning", () => {
    const adversarial = "```json\n".repeat(5_000);
    // Warm up JIT once so timing reflects steady-state scanner complexity
    scanSchemaFences("```json\n```");

    const start = performance.now();
    const blocks = scanSchemaFences(adversarial, { strict: true });
    const elapsedMs = performance.now() - start;

    expect(blocks).toEqual([]);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("extracts backtick and tilde schema fences while ignoring nested example fences", () => {
    const markdown = [
      "Summary before deliverable:",
      "",
      "```json schema=finding@1",
      '{ "severity": "high", "title": "SQL injection in filter" }',
      "```",
      "",
      "~~~~markdown",
      "Example that should not be parsed:",
      "```json schema=finding@1",
      '{ "severity": "critical", "title": "Ignored nested block" }',
      "```",
      "~~~~",
      "",
      "~~~json   schema=Test-Report@1",
      '{ "passed": true, "total": 18 }',
      "~~~",
    ].join("\n");

    const blocks = scanSchemaFences(markdown, { strict: true });
    expect(blocks).toEqual([
      {
        schema: "finding",
        version: 1,
        data: { severity: "high", title: "SQL injection in filter" },
      },
      {
        schema: "test-report",
        version: 1,
        data: { passed: true, total: 18 },
      },
    ]);
  });

  it("rejects malformed schema refs, invalid JSON, non-object JSON, and unclosed schema fences in strict mode", () => {
    expect(() =>
      scanSchemaFences("```json schema=bad_ref\n{}\n```", { strict: true }),
    ).toThrow(/Invalid schema reference/);

    expect(() =>
      scanSchemaFences("```json schema=finding@1\n{not-json}\n```", { strict: true }),
    ).toThrow(/invalid JSON/);

    expect(() =>
      scanSchemaFences("```json schema=finding@1\n[1, 2, 3]\n```", { strict: true }),
    ).toThrow(/must be a JSON object/);

    expect(() =>
      scanSchemaFences("```json schema=finding@1\n{\"a\":1}\n", { strict: true }),
    ).toThrow(/Unterminated fenced JSON block/);

    // Non-strict mode skips malformed historical fences cleanly
    expect(
      scanSchemaFences("```json schema=finding@1\n{not-json}\n```", { strict: false }),
    ).toEqual([]);
  });

  it("deduplicates semantically identical schema blocks regardless of key order", () => {
    const deduped = dedupeSchemaBlocks([
      { schema: "finding", version: 1, data: { title: "A", severity: "high" } },
      { schema: "finding", version: 1, data: { severity: "high", title: "A" } },
      { schema: "finding", version: 1, data: { severity: "low", title: "B" } },
    ]);
    expect(deduped).toHaveLength(2);
  });

  it("rejects oversized markdown (> 512 KiB) in strict mode instead of silently dropping trailing fences", () => {
    const oversized =
      "a".repeat(512 * 1024 + 16) +
      "\n```json schema=finding@1\n{\"severity\":\"high\",\"title\":\"Tail\"}\n```";
    expect(() => scanSchemaFences(oversized, { strict: true })).toThrow(
      /exceeds maximum schema-fence scan size/,
    );
    expect(scanSchemaFences(oversized, { strict: false })).toEqual([]);
  });
});
