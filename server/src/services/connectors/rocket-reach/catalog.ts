import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ROCKET_REACH_API_URL = "https://api.rocketreach.co/api/v2";
export const ROCKET_REACH_METHOD = "rest-api-key";

const nonEmptyText = z.string().trim().min(1).max(200);
const stringArray = z.array(nonEmptyText).min(1).max(20);
const positiveInt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `rocket_reach_${key}`, title, description, risk, schema };
}

export const rocketReachOperations = [
  operation(
    "get_account",
    "Get RocketReach account",
    "Return the authenticated RocketReach account profile and remaining credit balances (zero credits).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "search_people",
    "Search RocketReach people",
    "Search RocketReach professional profiles by employer, title, name, location, domain, or keyword (zero-credit preview).",
    "read",
    z.object({
      name: stringArray.optional().describe("Person name filters."),
      currentTitle: stringArray.optional().describe("Current job title filters."),
      currentEmployer: stringArray.optional().describe("Current company name filters."),
      companyDomain: stringArray.optional().describe("Current company domain filters (e.g. stripe.com)."),
      location: stringArray.optional().describe("Geographic location filters."),
      keyword: stringArray.optional().describe("Free-text keyword filters."),
      linkedinUrl: stringArray.optional().describe("LinkedIn profile URL filters."),
      start: z.number().int().min(1).max(10000).optional().describe("1-based result offset (default 1)."),
      pageSize: z.number().int().min(1).max(100).optional().describe("Results per page (default 10, max 100)."),
      orderBy: z.enum(["relevance", "popularity"]).optional().describe("Sort order for results."),
    }).strict().refine(
      (value) =>
        Boolean(
          value.name
          || value.currentTitle
          || value.currentEmployer
          || value.companyDomain
          || value.location
          || value.keyword
          || value.linkedinUrl,
        ),
      { message: "Provide at least one person search filter." },
    ),
  ),
  operation(
    "search_companies",
    "Search RocketReach companies",
    "Search RocketReach company records by name, domain, industry, location, keyword, or ticker (zero-credit preview).",
    "read",
    z.object({
      name: stringArray.optional().describe("Company name filters."),
      domain: stringArray.optional().describe("Company website or email domain filters."),
      industry: stringArray.optional().describe("Industry filters."),
      location: stringArray.optional().describe("Geographic location filters."),
      keyword: stringArray.optional().describe("Keyword filters."),
      ticker: stringArray.optional().describe("Stock ticker symbol filters."),
      start: z.number().int().min(1).max(10000).optional().describe("1-based result offset (default 1)."),
      pageSize: z.number().int().min(1).max(100).optional().describe("Results per page (default 10, max 100)."),
    }).strict().refine(
      (value) =>
        Boolean(
          value.name
          || value.domain
          || value.industry
          || value.location
          || value.keyword
          || value.ticker,
        ),
      { message: "Provide at least one company search filter." },
    ),
  ),
  operation(
    "lookup_person",
    "Look up RocketReach person",
    "Enrich a person profile with verified work/personal emails and phone numbers by RocketReach ID, LinkedIn URL, email, or name plus employer (consumes lookup credits).",
    "read",
    z.object({
      id: positiveInt.optional().describe("RocketReach numeric profile ID."),
      linkedinUrl: z.string().trim().url().max(300).optional().describe("LinkedIn profile URL."),
      email: z.string().trim().email().max(200).optional().describe("Known email address."),
      name: nonEmptyText.optional().describe("Person full name (combine with currentEmployer)."),
      currentEmployer: nonEmptyText.optional().describe("Current company name (used with name)."),
      title: nonEmptyText.optional().describe("Optional job title to refine matching."),
    }).strict().refine(
      (value) =>
        Boolean(
          value.id !== undefined
          || value.linkedinUrl
          || value.email
          || (value.name && value.currentEmployer),
        ),
      { message: "Provide id, linkedinUrl, email, or both name and currentEmployer." },
    ),
  ),
  operation(
    "check_person_status",
    "Check RocketReach person lookup status",
    "Poll status and enriched details for previously requested RocketReach person profile IDs (zero credits).",
    "read",
    z.object({
      ids: z.array(positiveInt).min(1).max(20).describe("One to 20 RocketReach numeric profile IDs."),
    }).strict(),
  ),
  operation(
    "lookup_company",
    "Look up RocketReach company",
    "Retrieve firmographics for a specific company by RocketReach company ID, domain, name, LinkedIn URL, or ticker (consumes company export credits).",
    "read",
    z.object({
      id: positiveInt.optional().describe("RocketReach numeric company ID."),
      domain: nonEmptyText.optional().describe("Company domain (e.g. stripe.com)."),
      name: nonEmptyText.optional().describe("Company name."),
      linkedinUrl: z.string().trim().url().max(300).optional().describe("Company LinkedIn URL."),
      ticker: nonEmptyText.optional().describe("Stock ticker symbol."),
    }).strict().refine(
      (value) =>
        Boolean(
          value.id !== undefined
          || value.domain
          || value.name
          || value.linkedinUrl
          || value.ticker,
        ),
      { message: "Provide at least one company identifier (id, domain, name, linkedinUrl, or ticker)." },
    ),
  ),
];

export const ROCKET_REACH_TOOLS = rocketReachOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function rocketReachRisk(name: string): "read" | "write" | "destructive" {
  return rocketReachOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(ROCKET_REACH_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, rocketReachRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: rocketReachRisk(tool.name),
}]));

export function isCurrentRocketReachCatalogEntry(entry: {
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

export function isRocketReachConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "rocket-reach"
    && connection.config.connectionMethodKey === ROCKET_REACH_METHOD
    && (connection.config.url === ROCKET_REACH_API_URL || connection.config.url === `${ROCKET_REACH_API_URL}/`);
}
