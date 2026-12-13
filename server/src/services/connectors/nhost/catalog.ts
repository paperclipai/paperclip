import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NHOST_DEFAULT_URL = "https://nhost.run";
export const NHOST_METHOD = "rest-api-key";

export const NHOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function stripGraphqlCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\uFEFF") {
      out += " ";
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i += 1;
      out += " ";
      continue;
    }
    if (ch === "\"") {
      if (source.slice(i, i + 3) === "\"\"\"") {
        i += 3;
        while (i < source.length) {
          if (source[i] === "\\" && source.slice(i, i + 4) === "\\\"\"\"") {
            i += 4;
            continue;
          }
          if (source[i] === "\"\"\"".charAt(0) && source.slice(i, i + 3) === "\"\"\"") {
            i += 3;
            break;
          }
          i += 1;
        }
        out += " ";
        continue;
      }
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "\"") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function extractTopLevelGraphqlKeywords(source: string): Set<string> {
  const cleaned = stripGraphqlCommentsAndStrings(source);
  const keywords = new Set<string>();
  let i = 0;
  const len = cleaned.length;

  const skipIgnored = () => {
    while (i < len && /[\s,]/.test(cleaned[i]!)) i += 1;
  };

  const skipSelectionSet = () => {
    let depth = 0;
    while (i < len) {
      const ch = cleaned[i]!;
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth <= 0) {
          i += 1;
          return;
        }
      }
      i += 1;
    }
  };

  while (i < len) {
    skipIgnored();
    if (i >= len) break;

    if (cleaned[i] === "{") {
      keywords.add("query");
      skipSelectionSet();
      continue;
    }

    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(cleaned.slice(i));
    if (!match) {
      keywords.add("unknown");
      i += 1;
      continue;
    }
    const word = match[0].toLowerCase();
    i += match[0].length;

    if (word === "query" || word === "mutation" || word === "subscription") {
      keywords.add(word);
    } else if (word !== "fragment") {
      keywords.add("unknown");
    }

    // Advance past operation/fragment header (name, variable defs, directives) to its selection set `{ ... }`
    let parenDepth = 0;
    while (i < len) {
      const ch = cleaned[i]!;
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
      } else if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        i += 1;
      } else if (ch === "{" && parenDepth === 0) {
        skipSelectionSet();
        break;
      } else {
        i += 1;
      }
    }
  }

  return keywords;
}

const graphqlDocSchema = z.string().trim().min(1, "GraphQL document is required.").max(32_768, "GraphQL document exceeds 32 KiB limit.");
const operationNameSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Operation name must be a valid GraphQL identifier.").optional();
const variablesSchema = z.record(z.string(), z.unknown()).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: z.ZodType,
) {
  return { name: `nhost_${name}`, title, description, risk, schema };
}

export const nhostOperations = [
  operation(
    "get_version",
    "Get Nhost Hasura version",
    "Return the Hasura GraphQL Engine version and server type for the connected Nhost project.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "introspect_schema",
    "Introspect GraphQL schema",
    "Inspect the connected Nhost project's GraphQL root operation types and paginated non-internal schema types.",
    "read",
    z.object({
      kind: z.enum(["OBJECT", "INPUT_OBJECT", "ENUM", "SCALAR", "INTERFACE", "UNION"]).optional().describe("Optional GraphQL type kind filter."),
      search: z.string().trim().min(1).max(64).optional().describe("Optional case-insensitive type name substring filter."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum types to return (1-100, default 50)."),
    }).strict(),
  ),
  operation(
    "list_tables",
    "List tracked database tables",
    "List tracked tables and role permission summaries from Hasura metadata for the connected Nhost project without exposing database credentials.",
    "read",
    z.object({
      schema: z.string().trim().min(1).max(64).optional().describe("Optional Postgres schema filter (e.g. public, auth, storage)."),
      search: z.string().trim().min(1).max(64).optional().describe("Optional case-insensitive table name filter."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum tables to return (1-100, default 50)."),
    }).strict(),
  ),
  operation(
    "query_graphql",
    "Run read-only GraphQL query",
    "Execute a read-only GraphQL query against the connected Nhost project's Hasura endpoint. Mutations and subscriptions are rejected.",
    "read",
    z.object({
      query: graphqlDocSchema.describe("Read-only GraphQL query document."),
      variables: variablesSchema.describe("Optional GraphQL variables object."),
      operationName: operationNameSchema.describe("Optional GraphQL operation name."),
    }).strict(),
  ),
  operation(
    "mutate_graphql",
    "Run GraphQL mutation",
    "Execute a GraphQL mutation against the connected Nhost project's Hasura endpoint.",
    "write",
    z.object({
      mutation: graphqlDocSchema.describe("GraphQL mutation document."),
      variables: variablesSchema.describe("Optional GraphQL variables object."),
      operationName: operationNameSchema.describe("Optional GraphQL operation name."),
    }).strict(),
  ),
  operation(
    "reload_metadata",
    "Reload Hasura metadata",
    "Reload Hasura metadata and database sources for the connected Nhost project and return consistency status.",
    "write",
    z.object({
      reloadSources: z.boolean().optional().describe("Reload database sources (default true)."),
      reloadRemoteSchemas: z.boolean().optional().describe("Reload remote schemas (default false)."),
    }).strict(),
  ),
] as const;

export type NhostOperationName = (typeof nhostOperations)[number]["name"];

export const nhostOperationByName = new Map<string, (typeof nhostOperations)[number]>(
  nhostOperations.map((op) => [op.name, op]),
);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const NHOST_TOOLS = nhostOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: false,
  },
}));

export function nhostRisk(name: string): "read" | "write" {
  const op = nhostOperationByName.get(name);
  if (!op) {
    throw new Error(`Unknown Nhost tool: ${name}`);
  }
  return op.risk;
}

const HASHES = new Map(
  NHOST_TOOLS.map((tool) => {
    const risk = nhostRisk(tool.name);
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export function isCurrentNhostCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.riskLevel === expected.risk &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash
  );
}
