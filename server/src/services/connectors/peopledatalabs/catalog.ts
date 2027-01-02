import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PEOPLEDATALABS_API_URL = "https://api.peopledatalabs.com/v5";
export const PEOPLEDATALABS_METHOD = "rest-api-key";

const autocompleteField = z.enum([
  "company",
  "country",
  "industry",
  "location",
  "major",
  "region",
  "role",
  "school",
  "skill",
  "sub_role",
  "title",
]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `peopledatalabs_${name}`, title, description, risk, schema };
}

export const peopledatalabsOperations = [
  operation(
    "autocomplete",
    "Autocomplete entity",
    "Suggest canonical People Data Labs values for a field (company, title, skill, location, school, industry, etc.) without consuming enrichment credits.",
    "read",
    z.object({
      field: autocompleteField.describe("Entity field to autocomplete."),
      text: z.string().min(1).max(256).describe("Prefix or partial text to match."),
      size: z.number().int().min(1).max(100).optional().describe("Maximum suggestions to return (1-100)."),
    }).strict(),
  ),
  operation(
    "clean_company",
    "Clean company",
    "Normalize a company name, website, or social profile into a canonical People Data Labs company summary without consuming enrichment credits.",
    "read",
    z.object({
      name: z.string().min(1).max(256).optional().describe("Company name."),
      website: z.string().min(1).max(256).optional().describe("Company website domain or URL."),
      profile: z.string().min(1).max(256).optional().describe("Company social profile URL or handle."),
    }).strict().refine(
      (value) => Boolean(value.name || value.website || value.profile),
      { message: "Provide at least one of name, website, or profile." },
    ),
  ),
  operation(
    "clean_location",
    "Clean location",
    "Normalize a free-text location string into structured locality, region, metro, country, and geo coordinates without consuming enrichment credits.",
    "read",
    z.object({
      location: z.string().min(1).max(256).describe("Location string to normalize."),
    }).strict(),
  ),
  operation(
    "clean_school",
    "Clean school",
    "Normalize a school name, website, or social profile into a canonical People Data Labs school summary without consuming enrichment credits.",
    "read",
    z.object({
      name: z.string().min(1).max(256).optional().describe("School name."),
      website: z.string().min(1).max(256).optional().describe("School website domain or URL."),
      profile: z.string().min(1).max(256).optional().describe("School social profile URL."),
    }).strict().refine(
      (value) => Boolean(value.name || value.website || value.profile),
      { message: "Provide at least one of name, website, or profile." },
    ),
  ),
  operation(
    "enrich_person",
    "Enrich person",
    "Enrich a B2B contact profile by email, social profile, phone, or name with company/location (consumes 1 People Data Labs credit on match).",
    "read",
    z.object({
      email: z.string().email().max(256).optional().describe("Work or personal email address."),
      profile: z.string().min(1).max(256).optional().describe("LinkedIn or social profile URL."),
      phone: z.string().min(3).max(64).optional().describe("Phone number."),
      name: z.string().min(1).max(256).optional().describe("Full name (pair with company or location)."),
      company: z.string().min(1).max(256).optional().describe("Current or past employer name or domain."),
      location: z.string().min(1).max(256).optional().describe("City, region, or country."),
      minLikelihood: z.number().int().min(1).max(10).optional().describe("Minimum match likelihood threshold (1-10)."),
    }).strict().refine(
      (value) => Boolean(value.email || value.profile || value.phone || (value.name && (value.company || value.location))),
      { message: "Provide email, profile, phone, or name together with company or location." },
    ),
  ),
  operation(
    "enrich_company",
    "Enrich company",
    "Enrich a company record by name, website, social profile, or ticker (consumes 1 People Data Labs credit on match).",
    "read",
    z.object({
      name: z.string().min(1).max(256).optional().describe("Company name."),
      website: z.string().min(1).max(256).optional().describe("Company website domain or URL."),
      profile: z.string().min(1).max(256).optional().describe("Company social profile URL."),
      ticker: z.string().min(1).max(32).optional().describe("Stock ticker symbol."),
      minLikelihood: z.number().int().min(1).max(10).optional().describe("Minimum match likelihood threshold (1-10)."),
    }).strict().refine(
      (value) => Boolean(value.name || value.website || value.profile || value.ticker),
      { message: "Provide at least one of name, website, profile, or ticker." },
    ),
  ),
  operation(
    "enrich_job_title",
    "Enrich job title",
    "Return relevant skills and similar job titles for a given job title (consumes 1 People Data Labs credit on match).",
    "read",
    z.object({
      jobTitle: z.string().min(1).max(256).describe("Job title to enrich."),
    }).strict(),
  ),
];

export const PEOPLEDATALABS_TOOLS = peopledatalabsOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function peopledatalabsRisk(name: string): "read" | "write" | "destructive" {
  return peopledatalabsOperations.find(entry => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(PEOPLEDATALABS_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, peopledatalabsRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: peopledatalabsRisk(tool.name),
}]));

export function isCurrentPeopledatalabsCatalogEntry(entry: {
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

export function isPeopledatalabsConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "peopledatalabs"
    && connection.config.connectionMethodKey === PEOPLEDATALABS_METHOD
    && (connection.config.url === PEOPLEDATALABS_API_URL || connection.config.url === `${PEOPLEDATALABS_API_URL}/`);
}
