import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const GNEWS_API_URL = "https://gnews.io/api/v4";
export const GNEWS_METHOD = "rest-api-key";

function isValidIsoUtcTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() + 1 === month &&
    dt.getUTCDate() === day &&
    dt.getUTCHours() === hour &&
    dt.getUTCMinutes() === minute &&
    dt.getUTCSeconds() === second
  );
}

const isoUtcSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  .refine(isValidIsoUtcTimestamp, {
    message: "Timestamp must be a valid UTC calendar datetime in YYYY-MM-DDTHH:MM:SSZ format.",
  })
  .describe("UTC ISO-8601 datetime in YYYY-MM-DDTHH:MM:SSZ format.");

const langSchema = z
  .string()
  .trim()
  .regex(/^[a-z]{2}$/)
  .optional()
  .describe("Two-letter ISO-639-1 language code (for example en, fr, de, es).");

const countrySchema = z
  .string()
  .trim()
  .regex(/^[a-z]{2}$/)
  .optional()
  .describe("Two-letter ISO-3166-1 country code (for example us, gb, ca, au).");

const maxSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe("Maximum number of articles to return (1-100; free plan caps at 10).");

const pageSchema = z
  .number()
  .int()
  .min(1)
  .max(1000)
  .optional()
  .describe("1-based result page number.");

const nullableSchema = z
  .array(z.enum(["description", "content", "image"]))
  .min(1)
  .max(3)
  .optional()
  .describe("Article attributes allowed to be null/missing (description, content, image).");

const categorySchema = z
  .enum(["general", "world", "nation", "business", "technology", "entertainment", "sports", "science", "health"])
  .optional()
  .describe("News category (general, world, nation, business, technology, entertainment, sports, science, health).");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `gnews_${name}`, title, description, risk, schema };
}

export const gnewsOperations = [
  operation(
    "search_articles",
    "Search news articles",
    "Search global news articles by keyword query with optional language, country, attribute, date range, and sort filters.",
    "read",
    z.object({
      q: z.string().trim().min(1).max(200).describe("Search keywords or boolean query expression."),
      lang: langSchema,
      country: countrySchema,
      max: maxSchema,
      in: z
        .array(z.enum(["title", "description", "content"]))
        .min(1)
        .max(3)
        .optional()
        .describe("Article attributes to search within (title, description, content)."),
      nullable: nullableSchema,
      from: isoUtcSchema.optional().describe("Filter articles published on or after this UTC timestamp."),
      to: isoUtcSchema.optional().describe("Filter articles published on or before this UTC timestamp."),
      sortby: z.enum(["publishedAt", "relevance"]).optional().describe("Sort order (publishedAt or relevance)."),
      page: pageSchema,
    })
      .strict()
      .refine(v => !v.from || !v.to || v.from <= v.to, {
        message: "from timestamp must be on or before to timestamp.",
        path: ["to"],
      }),
  ),
  operation(
    "top_headlines",
    "Get top headlines",
    "Fetch current top news headlines filtered by category, language, country, optional keyword query, and date range.",
    "read",
    z.object({
      category: categorySchema,
      lang: langSchema,
      country: countrySchema,
      max: maxSchema,
      q: z.string().trim().min(1).max(200).optional().describe("Optional keyword filter on top headlines."),
      nullable: nullableSchema,
      from: isoUtcSchema.optional().describe("Filter headlines published on or after this UTC timestamp."),
      to: isoUtcSchema.optional().describe("Filter headlines published on or before this UTC timestamp."),
      page: pageSchema,
    })
      .strict()
      .refine(v => !v.from || !v.to || v.from <= v.to, {
        message: "from timestamp must be on or before to timestamp.",
        path: ["to"],
      }),
  ),
] as const;

function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export const GNEWS_TOOLS = gnewsOperations.map(entry => ({
  name: entry.name,
  title: entry.title,
  description: entry.description,
  inputSchema: inputSchema(entry.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
}));

const operationsByName = new Map<string, (typeof gnewsOperations)[number]>(
  gnewsOperations.map(entry => [entry.name, entry]),
);

export function gnewsRisk(name: string): "read" | "write" | "destructive" {
  return operationsByName.get(name)?.risk ?? "write";
}

const currentContracts = new Map(GNEWS_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, gnewsRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: gnewsRisk(tool.name),
}]));

export function isCurrentGnewsCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
    && current.versionHash === entry.versionHash
    && current.schemaHash === entry.schemaHash
    && current.riskLevel === entry.riskLevel,
  );
}
