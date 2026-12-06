import { describe, expect, it } from "vitest";

import { PAPERCLIP_PROTOCOL_ACTIONS } from "../../protocol-actions/index.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../../semantic-tools/catalog.js";
import { geminiCompatibleToolInputSchema, isGeminiModel } from "./gemini-tool-schema.js";

type Schema = Record<string, unknown>;

// Every schema form Vertex AI rejected for Paperclip's tools, as reported by
// `streamGenerateContent` through OpenCode 1.18.34.
function geminiViolations(node: unknown, path = "#"): string[] {
  if (typeof node !== "object" || node === null) return [];
  if (Array.isArray(node)) return node.flatMap((item, index) => geminiViolations(item, `${path}/${index}`));
  const schema = node as Schema;
  const found: string[] = [];
  if ("const" in schema && typeof schema.const !== "string") found.push(`${path}: non-string const`);
  if (("const" in schema || "enum" in schema) && schema.type === undefined) found.push(`${path}: enum without type`);
  if (Array.isArray(schema.type) && schema.type.includes("null") && schema.type.length === 2) found.push(`${path}: nullable type array`);
  for (const [key, value] of Object.entries(schema)) {
    if (key === "enum" || key === "const" || key === "examples" || key === "default") continue;
    found.push(...geminiViolations(value, `${path}/${key}`));
  }
  return found;
}

function inputSchemas(node: unknown, seen = new Set<unknown>()): Schema[] {
  if (typeof node !== "object" || node === null || seen.has(node)) return [];
  seen.add(node);
  const own = "inputSchema" in node && typeof node.inputSchema === "object" && node.inputSchema !== null ? [node.inputSchema as Schema] : [];
  return [...own, ...Object.values(node).flatMap(value => inputSchemas(value, seen))];
}

describe("isGeminiModel", () => {
  it("matches the providers and model ids OpenCode sanitizes for Gemini", () => {
    expect(isGeminiModel("google-vertex/gemini-3.8-flash")).toBe(true);
    expect(isGeminiModel("google/gemini-4-hydrogen")).toBe(true);
    expect(isGeminiModel("openrouter/google/gemini-3.8-flash")).toBe(true);
    expect(isGeminiModel("anthropic/claude-sonnet-5-5")).toBe(false);
    expect(isGeminiModel("google-vertex-anthropic/claude-sonnet-5-5@default")).toBe(false);
  });
});

describe("geminiCompatibleToolInputSchema", () => {
  it("advertises a non-string const as its type and says which value is required", () => {
    expect(geminiCompatibleToolInputSchema({
      type: "object",
      properties: { customAnswer: { type: "object", required: ["enabled"], properties: { enabled: { const: true } } } },
    })).toEqual({
      type: "object",
      properties: { customAnswer: { type: "object", required: ["enabled"], properties: { enabled: { type: "boolean", description: "Must be true." } } } },
    });
    expect(geminiCompatibleToolInputSchema({ const: 1, description: "Version." })).toEqual({ type: "integer", description: "Version. Must be 1." });
  });

  it("types string constants and untyped enums", () => {
    expect(geminiCompatibleToolInputSchema({ const: "human_only" })).toEqual({ const: "human_only", type: "string" });
    expect(geminiCompatibleToolInputSchema({ enum: ["start", "stop"] })).toEqual({ enum: ["start", "stop"], type: "string" });
    expect(geminiCompatibleToolInputSchema({ enum: [1, "1"] })).toEqual({ enum: ["1"], type: "string" });
    // A mixed enum the original would not accept in string form is left alone.
    expect(geminiCompatibleToolInputSchema({ enum: [1, "two"] })).toEqual({ enum: [1, "two"] });
  });

  it("uses nullable instead of a nullable type array", () => {
    expect(geminiCompatibleToolInputSchema({ type: ["string", "null"], enum: ["folder", null] }))
      .toEqual({ type: "string", nullable: true, enum: ["folder"] });
    expect(geminiCompatibleToolInputSchema({ type: ["string", "number"] })).toEqual({ type: ["string", "number"] });
  });

  it("treats property names as names, not keywords, and leaves the input untouched", () => {
    const input = { type: "object", properties: { const: { type: "string" }, enum: { type: "string" } } };
    const before = structuredClone(input);
    expect(geminiCompatibleToolInputSchema(input)).toEqual(before);
    expect(input).toEqual(before);
  });

  it("leaves no form Vertex rejects in any Paperclip tool schema", () => {
    const schemas = [...inputSchemas(PAPERCLIP_PROTOCOL_ACTIONS), ...inputSchemas(CAPABILITY_SEMANTIC_TOOL_CATALOG)];
    expect(schemas.length).toBeGreaterThan(50);
    // The catalog does contain them before the rewrite (for example request_human_input).
    expect(schemas.flatMap(schema => geminiViolations(schema)).length).toBeGreaterThan(0);
    expect(schemas.flatMap(schema => geminiViolations(geminiCompatibleToolInputSchema(schema)))).toEqual([]);
  });
});
