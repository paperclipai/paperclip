import { z } from "zod";
import {
  SCHEMA_NAME_REGEX,
  SCHEMA_REF_REGEX,
  parseSchemaRef,
  type ParsedSchemaRef,
} from "./pure.js";

export {
  SCHEMA_NAME_REGEX,
  SCHEMA_REF_REGEX,
  parseSchemaRef,
  type ParsedSchemaRef,
};

export type JsonSchemaType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "null";

export interface JsonSchemaObject {
  type?: JsonSchemaType | JsonSchemaType[];
  required?: string[];
  properties?: Record<string, JsonSchemaObject>;
  additionalProperties?: boolean | JsonSchemaObject;
  enum?: unknown[];
  items?: JsonSchemaObject | JsonSchemaObject[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  description?: string;
  [key: string]: unknown;
}

export interface JsonSchemaValidationResult {
  valid: boolean;
  errors: string[];
}

const MAX_SCHEMA_REGEX_LENGTH = 512;
const MAX_SCHEMA_REGEX_INPUT_LENGTH = 16_384;

function readQuantifierSpan(pattern: string, start: number): number | null {
  const ch = pattern[start];
  if (ch === "*" || ch === "+" || ch === "?") {
    return pattern[start + 1] === "?" ? 2 : 1;
  }
  if (ch === "{") {
    const rest = pattern.slice(start);
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
    if (match) {
      const len = match[0].length;
      return pattern[start + len] === "?" ? len + 1 : len;
    }
  }
  return null;
}

function isDisjointLiteralAlternation(groupContent: string): boolean {
  const body = groupContent.replace(/^(?:\?[A-Za-z-]*:|\?<[^>]+>)/, "");
  const parts = body.split("|");
  if (parts.length < 2) return false;
  const firstChars = new Set<string>();
  for (const part of parts) {
    if (!part || !/^[A-Za-z0-9_.:/@ -]+$/.test(part)) {
      return false;
    }
    const ch = part[0]!;
    if (firstChars.has(ch)) {
      return false;
    }
    firstChars.add(ch);
  }
  return true;
}

export function assertSafeRegexPattern(pattern: string): void {
  if (typeof pattern !== "string" || pattern.length > MAX_SCHEMA_REGEX_LENGTH) {
    throw new Error(
      `Schema regex pattern exceeds maximum length of ${MAX_SCHEMA_REGEX_LENGTH} characters`,
    );
  }

  // Deterministic single-pass structural scan to reject backtracking bombs before RegExp execution.
  const stack: Array<{
    openIndex: number;
    hasQuantifier: boolean;
    hasAlternation: boolean;
    length: number;
  }> = [{ openIndex: -1, hasQuantifier: false, hasAlternation: false, length: 0 }];
  let inCharClass = false;
  let lastAtomGroupHasQuantifier = false;
  let lastAtomGroupHasAlternation = false;
  let lastAtomGroupContent = "";
  let lastWasQuantifier = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!next) {
        throw new Error("Invalid trailing escape in schema regex pattern");
      }
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        throw new Error("Backreferences are not permitted in schema regex patterns");
      }
      i += 1;
      stack[stack.length - 1]!.length += 2;
      lastAtomGroupHasQuantifier = false;
      lastAtomGroupHasAlternation = false;
      lastAtomGroupContent = "";
      lastWasQuantifier = false;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      stack[stack.length - 1]!.length += 1;
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastAtomGroupHasQuantifier = false;
      lastAtomGroupHasAlternation = false;
      lastAtomGroupContent = "";
      lastWasQuantifier = false;
      stack[stack.length - 1]!.length += 1;
      continue;
    }

    if (ch === "(") {
      const openIndex = i;
      if (pattern[i + 1] === "?") {
        const afterQ = pattern[i + 2];
        const afterLt = pattern[i + 3];
        if (
          afterQ === "=" ||
          afterQ === "!" ||
          (afterQ === "<" && (afterLt === "=" || afterLt === "!"))
        ) {
          throw new Error("Lookahead/lookbehind assertions are not permitted in schema regex patterns");
        }
        if (afterQ === "<") {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle !== -1) {
            i = closeAngle;
          }
        } else {
          // Non-capturing (?:...) or inline flag group (?ims:...) - skip header so '?' is not treated as quantifier.
          const colonIdx = pattern.indexOf(":", i + 2);
          const closeParenIdx = pattern.indexOf(")", i + 2);
          if (colonIdx !== -1 && (closeParenIdx === -1 || colonIdx < closeParenIdx)) {
            i = colonIdx;
          }
        }
      }
      stack.push({ openIndex, hasQuantifier: false, hasAlternation: false, length: 0 });
      lastAtomGroupHasQuantifier = false;
      lastAtomGroupHasAlternation = false;
      lastAtomGroupContent = "";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        const parent = stack[stack.length - 1]!;
        if (closed.hasQuantifier) {
          parent.hasQuantifier = true;
        }
        parent.length += closed.length + 2;
        lastAtomGroupHasQuantifier = closed.hasQuantifier;
        lastAtomGroupHasAlternation = closed.hasAlternation && closed.length > 0;
        lastAtomGroupContent =
          closed.openIndex >= 0 ? pattern.slice(closed.openIndex + 1, i) : "";
      } else {
        lastAtomGroupHasQuantifier = false;
        lastAtomGroupHasAlternation = false;
        lastAtomGroupContent = "";
      }
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "|") {
      stack[stack.length - 1]!.hasAlternation = true;
      lastAtomGroupHasQuantifier = false;
      lastAtomGroupHasAlternation = false;
      lastAtomGroupContent = "";
      lastWasQuantifier = false;
      continue;
    }

    const qSpan = readQuantifierSpan(pattern, i);
    if (qSpan !== null) {
      if (lastWasQuantifier) {
        throw new Error("Adjacent quantifiers are not permitted in schema regex patterns");
      }
      if (lastAtomGroupHasQuantifier) {
        throw new Error(
          "Nested quantifiers are not permitted in schema regex patterns",
        );
      }
      if (
        lastAtomGroupHasAlternation &&
        ch !== "?" &&
        !isDisjointLiteralAlternation(lastAtomGroupContent)
      ) {
        throw new Error(
          "Repeated alternation groups are not permitted in schema regex patterns",
        );
      }
      stack[stack.length - 1]!.hasQuantifier = true;
      lastAtomGroupHasQuantifier = false;
      lastAtomGroupHasAlternation = false;
      lastAtomGroupContent = "";
      lastWasQuantifier = true;
      i += qSpan - 1;
      continue;
    }

    stack[stack.length - 1]!.length += 1;
    lastAtomGroupHasQuantifier = false;
    lastAtomGroupHasAlternation = false;
    lastAtomGroupContent = "";
    lastWasQuantifier = false;
  }

  new RegExp(pattern);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(bObj, k) &&
        deepEqual(aObj[k], bObj[k]),
    );
  }
  return false;
}

function matchesJsonType(value: unknown, expected: JsonSchemaType): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

function describeActualType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
): void {
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? (schema.type as JsonSchemaType[])
      : [schema.type as JsonSchemaType];
    if (!allowedTypes.some((t) => matchesJsonType(value, t))) {
      errors.push(
        `${path}: expected type ${allowedTypes.join(" | ")}, got ${describeActualType(value)}`,
      );
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) => deepEqual(value, candidate));
    if (!matched) {
      errors.push(
        `${path}: expected one of [${schema.enum.map((v) => JSON.stringify(v)).join(", ")}]`,
      );
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(
        `${path}: string length ${value.length} is less than minLength ${schema.minLength}`,
      );
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(
        `${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}`,
      );
    }
    if (typeof schema.pattern === "string") {
      if (value.length > MAX_SCHEMA_REGEX_INPUT_LENGTH) {
        errors.push(
          `${path}: string length ${value.length} exceeds pattern validation limit ${MAX_SCHEMA_REGEX_INPUT_LENGTH}`,
        );
      } else {
        try {
          assertSafeRegexPattern(schema.pattern);
          const re = new RegExp(schema.pattern);
          if (!re.test(value)) {
            errors.push(`${path}: string does not match pattern ${schema.pattern}`);
          }
        } catch (err) {
          errors.push(
            `${path}: invalid or unsafe schema pattern ${schema.pattern}: ${err instanceof Error ? err.message : "invalid pattern"}`,
          );
        }
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: ${value} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: ${value} exceeds maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const itemSchema = schema.items[i];
        if (itemSchema && typeof itemSchema === "object") {
          validateNode(
            itemSchema as Record<string, unknown>,
            value[i],
            `${path}[${i}]`,
            errors,
          );
        }
      }
    } else if (typeof schema.items === "object" && schema.items !== null) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < value.length; i += 1) {
        validateNode(itemSchema, value[i], `${path}[${i}]`, errors);
      }
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props =
      schema.properties &&
      typeof schema.properties === "object" &&
      !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (
          typeof reqKey === "string" &&
          (!Object.prototype.hasOwnProperty.call(obj, reqKey) ||
            obj[reqKey] === undefined)
        ) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }

    for (const [key, propVal] of Object.entries(obj)) {
      if (propVal === undefined) continue;
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        const propSchema = props[key];
        if (propSchema && typeof propSchema === "object") {
          validateNode(propSchema, propVal, `${path}.${key}`, errors);
        }
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property "${key}" is not allowed`);
      } else if (
        typeof schema.additionalProperties === "object" &&
        schema.additionalProperties !== null
      ) {
        validateNode(
          schema.additionalProperties as Record<string, unknown>,
          propVal,
          `${path}.${key}`,
          errors,
        );
      }
    }
  }
}

export function validateAgainstJsonSchema(
  schema: Record<string, unknown>,
  data: unknown,
): JsonSchemaValidationResult {
  const errors: string[] = [];
  validateNode(schema, data, "$", errors);
  return { valid: errors.length === 0, errors };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === "object" && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalizeJsonSchema(schema: Record<string, unknown>): string {
  return JSON.stringify(canonicalizeValue(schema));
}

export const schemaBlockSchema = z
  .object({
    schema: z.string().regex(SCHEMA_NAME_REGEX, "Invalid schema name"),
    version: z.number().int().positive(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

export type SchemaBlock = z.infer<typeof schemaBlockSchema>;

export interface CompanySchemaView {
  id: string;
  companyId: string | null;
  name: string;
  version: number;
  ref: string;
  description: string | null;
  jsonSchema: JsonSchemaObject;
  builtIn: boolean;
  createdAt: string;
}

export const createCompanySchemaInputSchema = z
  .object({
    ref: z
      .string()
      .refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
        message: "Schema ref must match <name>@<positive-integer>",
      })
      .optional(),
    name: z.string().regex(SCHEMA_NAME_REGEX).optional(),
    version: z.number().int().positive().optional(),
    description: z.string().max(1000).nullable().optional(),
    jsonSchema: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.ref && (!val.name || val.version === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Either ref (e.g. finding@1) or both name and version are required",
      });
    }
  });

export type CreateCompanySchemaInput = z.infer<typeof createCompanySchemaInputSchema>;

export const BUILT_IN_COMPANY_SCHEMAS: ReadonlyArray<{
  name: string;
  version: number;
  ref: string;
  description: string;
  jsonSchema: JsonSchemaObject;
}> = [
  {
    name: "git-commit",
    version: 1,
    ref: "git-commit@1",
    description: "Structured git commit reference",
    jsonSchema: {
      type: "object",
      required: ["sha"],
      additionalProperties: true,
      properties: {
        sha: {
          type: "string",
          pattern: "^[0-9a-fA-F]{7,64}$",
        },
        branch: { type: "string", minLength: 1 },
        repo: { type: "string", minLength: 1 },
        message: { type: "string" },
        filesChanged: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "pull-request",
    version: 1,
    ref: "pull-request@1",
    description: "Structured pull request reference",
    jsonSchema: {
      type: "object",
      required: ["url"],
      additionalProperties: true,
      properties: {
        url: { type: "string", pattern: "^https?://" },
        number: { type: "integer", minimum: 1 },
        repo: { type: "string", minLength: 1 },
        title: { type: "string" },
        state: { type: "string", enum: ["open", "draft", "merged", "closed"] },
        branch: { type: "string" },
      },
    },
  },
  {
    name: "test-report",
    version: 1,
    ref: "test-report@1",
    description: "Structured test execution summary",
    jsonSchema: {
      type: "object",
      required: ["passed"],
      additionalProperties: true,
      properties: {
        passed: { type: "boolean" },
        total: { type: "integer", minimum: 0 },
        failed: { type: "integer", minimum: 0 },
        skipped: { type: "integer", minimum: 0 },
        command: { type: "string" },
        summary: { type: "string" },
        failures: {
          type: "array",
          items: {
            type: "object",
            required: ["name"],
            additionalProperties: true,
            properties: {
              name: { type: "string", minLength: 1 },
              message: { type: "string" },
            },
          },
        },
      },
    },
  },
  {
    name: "finding",
    version: 1,
    ref: "finding@1",
    description: "Structured code, security, or audit finding",
    jsonSchema: {
      type: "object",
      required: ["severity", "title"],
      additionalProperties: true,
      properties: {
        severity: {
          type: "string",
          enum: ["critical", "high", "medium", "low", "info"],
        },
        title: { type: "string", minLength: 1, maxLength: 300 },
        summary: { type: "string" },
        path: { type: "string" },
        line: { type: "integer", minimum: 1 },
        category: { type: "string" },
        cve: { type: "string" },
      },
    },
  },
];
