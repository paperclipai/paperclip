import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it, vi } from "vitest";
import {
  admitToolInputSchema,
  TOOL_INPUT_SCHEMA_CACHE_MAX_BYTES,
  TOOL_INPUT_SCHEMA_CACHE_MAX_ENTRIES,
  TOOL_INPUT_SCHEMA_MAX_BYTES,
  toolInputSchemaBytes,
  toolInputSchemaCacheStats,
} from "./tool-input-schema.js";

type FixtureCase = {
  name: string;
  accepted: boolean;
  reason?: string;
  dialectUri?: string;
  schema: Record<string, unknown>;
  valid?: unknown[];
  invalid?: unknown[];
};

const fixtures = JSON.parse(readFileSync(new URL("../../test/fixtures/tool-input-schema-fixtures.json", import.meta.url), "utf8")) as { cases: FixtureCase[] };

describe("tool input schema admission", () => {
  it.each([Ajv, Ajv2019, Ajv2020].map(compiler => [compiler.name, compiler] as const))("refuses a valid schema over the Runner byte limit before %s compiles it", (_name, compiler) => {
    const compile = vi.spyOn(compiler.prototype, "compile");
    try {
      const $schema = compiler === Ajv ? "http://json-schema.org/draft-07/schema#"
        : compiler === Ajv2019 ? "https://json-schema.org/draft/2019-09/schema" : "https://json-schema.org/draft/2020-12/schema";
      const properties = Object.fromEntries(Array.from({ length: 6_000 }, (_, index) => [`field_${index}`, { type: "string", description: "x".repeat(64) }]));
      const schema = { $schema, type: "object", properties };
      expect(toolInputSchemaBytes(schema)).toBeGreaterThan(TOOL_INPUT_SCHEMA_MAX_BYTES);
      expect(admitToolInputSchema(schema)).toEqual({ ok: false, reason: "oversized" });
      expect(compile).not.toHaveBeenCalled();
      expect(admitToolInputSchema({ $schema, type: "object", properties: { name: { type: "string" } } }).ok).toBe(true);
      expect(compile).toHaveBeenCalledOnce();
    } finally {
      compile.mockRestore();
    }
  });

  it.each(fixtures.cases.map(fixture => [fixture.name, fixture] as const))("matches the shared fixture for %s", (_name, fixture) => {
    const admission = admitToolInputSchema(fixture.schema);
    if (!fixture.accepted) {
      expect(admission).toEqual({ ok: false, reason: fixture.reason });
      return;
    }
    if (!admission.ok) throw new Error(`expected ${fixture.name} to compile`);
    expect(admission.schema.$schema).toBe(fixture.dialectUri);
    for (const input of fixture.valid ?? []) expect(admission.validate(input)).toBe(true);
    for (const input of fixture.invalid ?? []) expect(admission.validate(input)).toBe(false);
  });

  it("compiles every accepted schema independently, including a reused $id", () => {
    const accepted = fixtures.cases.filter(fixture => fixture.accepted);
    const first = accepted.map(fixture => admitToolInputSchema(fixture.schema));
    const second = accepted.map(fixture => admitToolInputSchema(fixture.schema));
    expect([...first, ...second].every(admission => admission.ok)).toBe(true);
  });

  const dialects = [
    "http://json-schema.org/draft-07/schema#",
    "https://json-schema.org/draft/2019-09/schema",
    "https://json-schema.org/draft/2020-12/schema",
  ];

  it.each([
    ...dialects,
    "http://json-schema.org/draft-07/schema",
    "https://json-schema.org/draft/2020-12/schema#",
    "https://json-schema.org/draft/2019-09/meta/core",
    "https://json-schema.org/draft/2020-12/meta/core",
  ])("keeps every compiler usable after a schema that claims the reserved $id %s", reserved => {
    for (const $schema of dialects) admitToolInputSchema({ $schema, $id: reserved, type: "object" });
    for (const $schema of dialects) {
      const admission = admitToolInputSchema({ $schema, title: reserved, type: "object", properties: { name: { type: "string" } }, required: ["name"] });
      if (!admission.ok) throw new Error(`expected ${$schema} to compile after ${reserved}`);
      expect(admission.validate({ name: "site" })).toBe(true);
      expect(admission.validate({})).toBe(false);
    }
  });

  it.each(dialects)("admits schemas with format keywords in %s without emitting unknown-format warnings while preserving validation", $schema => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const admission = admitToolInputSchema({
        $schema,
        type: "object",
        properties: {
          id: { type: "string", format: "uuid", minLength: 1 },
          createdAt: { type: "string", format: "date-time" },
          email: { type: "string", format: "email" },
          homepage: { type: "string", format: "uri" },
        },
        required: ["id"],
        additionalProperties: false,
      });
      if (!admission.ok) throw new Error(`expected ${$schema} schema with formats to compile`);
      expect(warn).not.toHaveBeenCalled();
      expect(admission.validate({ id: "not-a-uuid", createdAt: "2026-12-04", email: "plain", homepage: "relative" })).toBe(true);
      expect(admission.validate({ id: "" })).toBe(false);
      expect(admission.validate({})).toBe(false);
      expect(admitToolInputSchema({ $schema, type: "object", properties: { id: { type: "string", format: 123 } } })).toEqual({ ok: false, reason: "uncompilable" });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("reuses compiled validators across identical schemas with isolated error state and bounded cache size", () => {
    const compile2020 = vi.spyOn(Ajv2020.prototype, "compile");
    const compileDraft7 = vi.spyOn(Ajv.prototype, "compile");
    try {
      const schema2020 = {
        type: "object",
        title: "cached-2020-validator",
        properties: { id: { type: "string", format: "uuid" }, count: { type: "integer" } },
        required: ["id", "count"],
      };
      const first = admitToolInputSchema(schema2020);
      const second = admitToolInputSchema(schema2020);
      if (!first.ok || !second.ok) throw new Error("expected cached schema to compile");
      expect(compile2020).toHaveBeenCalledOnce();
      expect(first.validate({ count: 1 })).toBe(false);
      const firstErrors = first.validate.errors;
      expect(firstErrors).toHaveLength(1);
      expect(second.validate({ id: "abc", count: 1 })).toBe(true);
      expect(second.validate.errors).toBeNull();
      expect(first.validate.errors).toBe(firstErrors);
      first.schema.title = "mutated-by-caller";
      expect(second.schema.title).toBe("cached-2020-validator");
      expect(() => { (first.validate.schema as Record<string, unknown>).title = "mutated"; }).toThrow(TypeError);

      const draft7NoFragment = {
        $schema: "http://json-schema.org/draft-07/schema",
        title: "cached-draft7-alias",
        type: "object",
        properties: { name: { type: "string" } },
      };
      const draft7WithFragment = { ...draft7NoFragment, $schema: "http://json-schema.org/draft-07/schema#" };
      expect(admitToolInputSchema(draft7NoFragment).ok).toBe(true);
      expect(admitToolInputSchema(draft7WithFragment).ok).toBe(true);
      expect(compileDraft7).toHaveBeenCalledOnce();

      const broken = { type: "object", title: "cached-uncompilable", properties: { bad: { type: "text" } } };
      expect(admitToolInputSchema(broken)).toEqual({ ok: false, reason: "uncompilable" });
      expect(admitToolInputSchema(broken)).toEqual({ ok: false, reason: "uncompilable" });
      expect(compile2020).toHaveBeenCalledTimes(2);

      const asyncSchema = { $async: true, type: "object", title: "uncached-async", properties: { ok: { type: "boolean" } } };
      expect(admitToolInputSchema(asyncSchema).ok).toBe(true);
      expect(admitToolInputSchema(asyncSchema).ok).toBe(true);
      expect(compile2020).toHaveBeenCalledTimes(4);
    } finally {
      compile2020.mockRestore();
      compileDraft7.mockRestore();
    }

    for (let index = 0; index < TOOL_INPUT_SCHEMA_CACHE_MAX_ENTRIES + 20; index += 1) {
      const admission = admitToolInputSchema({ type: "object", title: `bounded-schema-${index}`, properties: { v: { type: "string" } } });
      expect(admission.ok).toBe(true);
    }
    const stats = toolInputSchemaCacheStats();
    expect(stats.entries).toBeLessThanOrEqual(TOOL_INPUT_SCHEMA_CACHE_MAX_ENTRIES);
    expect(stats.bytes).toBeLessThanOrEqual(TOOL_INPUT_SCHEMA_CACHE_MAX_BYTES);
  });

  it("supports omitSchema mode with full validation, caching, and rejection semantics", () => {
    const schema = {
      type: "object",
      title: "omit-schema-cached-validator",
      properties: { id: { type: "string" } },
      required: ["id"],
    };
    const first = admitToolInputSchema(schema, { omitSchema: true });
    const second = admitToolInputSchema(schema, { omitSchema: true });
    if (!first.ok || !second.ok) throw new Error("expected omitSchema admission to succeed");
    expect(first.validate({ id: "ok" })).toBe(true);
    expect(first.validate({})).toBe(false);
    expect(second.validate({ id: "ok" })).toBe(true);
    expect(second.validate.errors).toBeNull();
    expect(admitToolInputSchema({ type: "object", properties: { bad: { type: "text" } } }, { omitSchema: true }))
      .toEqual({ ok: false, reason: "uncompilable" });
    expect(admitToolInputSchema({ $schema: "https://example.com/unknown", type: "object" }, { omitSchema: true }))
      .toEqual({ ok: false, reason: "unsupported_dialect" });

    const withId = {
      $id: "https://example.com/schemas/omit-with-id",
      type: "object",
      properties: { token: { type: "string" } },
      required: ["token"],
    };
    const firstId = admitToolInputSchema(withId, { omitSchema: true });
    const secondId = admitToolInputSchema(withId, { omitSchema: true });
    if (!firstId.ok || !secondId.ok) throw new Error("expected $id schema to compile");
    expect(firstId.cacheKey).toBeDefined();
    expect(secondId.cacheKey).toBe(firstId.cacheKey);
    expect(firstId.schema.$id).toBe("https://example.com/schemas/omit-with-id");
    expect(secondId.schema).toBe(firstId.schema);
    expect(Object.isFrozen(firstId.schema)).toBe(true);
  });

  it("defers Ajv compilation until first call in lazyCompile mode while still rejecting invalid schemas upfront", () => {
    const compile2020 = vi.spyOn(Ajv2020.prototype, "compile");
    try {
      const simple = {
        type: "object",
        title: "lazy-compile-simple-schema",
        properties: {
          id: { type: "string", pattern: "^[a-z0-9_-]+$" },
          count: { type: "integer", minimum: 1 },
        },
        required: ["id"],
        additionalProperties: false,
      };
      const admitted = admitToolInputSchema(simple, { omitSchema: true, lazyCompile: true });
      if (!admitted.ok) throw new Error("expected lazy simple schema to be admitted");
      expect(compile2020).not.toHaveBeenCalled();

      // First validation compiles lazily and caches the validator.
      expect(admitted.validate({ id: "task_1", count: 2 })).toBe(true);
      expect(compile2020).toHaveBeenCalledTimes(1);
      expect(admitted.validate({ id: "task_1", count: 0 })).toBe(false);
      expect(admitted.validate.errors).toHaveLength(1);
      expect(compile2020).toHaveBeenCalledTimes(1);

      // Literal data under default/examples/const/enum must not be scanned as schema keywords.
      const withLiteralDefaultPattern = {
        type: "object",
        title: "lazy-literal-default-pattern",
        properties: {
          config: {
            type: "object",
            default: { pattern: "[", $ref: "#/$defs/not-a-ref" },
            examples: [{ pattern: "[" }],
          },
        },
      };
      const literalAdmitted = admitToolInputSchema(withLiteralDefaultPattern, { omitSchema: true, lazyCompile: true });
      if (!literalAdmitted.ok) throw new Error("expected literal default/examples pattern to be admitted");
      expect(literalAdmitted.validate({ config: { pattern: "[" } })).toBe(true);

      // Invalid schema type and invalid regex pattern are still rejected upfront.
      expect(admitToolInputSchema({ type: "object", title: "lazy-bad-type", properties: { a: { type: "text" } } }, { omitSchema: true, lazyCompile: true }))
        .toEqual({ ok: false, reason: "uncompilable" });
      expect(admitToolInputSchema({ type: "object", title: "lazy-bad-pattern", properties: { a: { type: "string", pattern: "[unclosed" } } }, { omitSchema: true, lazyCompile: true }))
        .toEqual({ ok: false, reason: "uncompilable" });

      // $ref schemas fall back to eager compilation so unresolvable refs fail upfront.
      expect(admitToolInputSchema({ type: "object", title: "lazy-bad-ref", properties: { a: { $ref: "#/$defs/missing" } } }, { omitSchema: true, lazyCompile: true }))
        .toEqual({ ok: false, reason: "uncompilable" });
    } finally {
      compile2020.mockRestore();
    }
  });
});
