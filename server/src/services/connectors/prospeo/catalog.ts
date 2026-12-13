import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PROSPEO_API_URL = "https://api.prospeo.io";
export const PROSPEO_METHOD = "rest-api-key";

const nonEmpty = (max = 256) => z.string().trim().min(1).max(max);
const optionalNonEmpty = (max = 256) => nonEmpty(max).optional();

const filterValue = z.union([
  z.string().trim().min(1).max(256),
  z.number(),
  z.boolean(),
  z.array(z.string().trim().min(1).max(256)).max(50),
  z.object({
    include: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
    exclude: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
  }).strict(),
]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `prospeo_${name}`, title, description, risk, schema };
}

export const prospeoOperations = [
  operation(
    "get_account",
    "Get Prospeo account information",
    "Return the connected Prospeo account's current plan, team members, remaining and used credits, and quota renewal date (consumes 0 credits).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "enrich_person",
    "Enrich person profile",
    "Enrich a B2B person profile to retrieve verified work email, optional mobile number, job title, and company firmographics.",
    "read",
    z.object({
      firstName: optionalNonEmpty(120).describe("Person's first name."),
      lastName: optionalNonEmpty(120).describe("Person's last name."),
      fullName: optionalNonEmpty(240).describe("Person's full name."),
      email: z.string().trim().email().max(254).optional().describe("Known work or personal email address."),
      linkedinUrl: optionalNonEmpty(512).describe("Person's LinkedIn profile URL."),
      companyName: optionalNonEmpty(200).describe("Current company name."),
      companyWebsite: optionalNonEmpty(256).describe("Current company website or domain (e.g. 'stripe.com')."),
      companyLinkedinUrl: optionalNonEmpty(512).describe("Current company LinkedIn URL."),
      onlyVerifiedEmail: z.boolean().optional().describe("Return only records with verified email addresses."),
      enrichMobile: z.boolean().optional().describe("Also enrich mobile phone number (consumes additional credits)."),
    }).strict().refine(
      (d) => Boolean(d.email || d.linkedinUrl || ((d.fullName || (d.firstName && d.lastName)) && (d.companyName || d.companyWebsite || d.companyLinkedinUrl))),
      "Provide email, linkedinUrl, or a person name paired with a company identifier.",
    ),
  ),
  operation(
    "enrich_company",
    "Enrich company firmographics",
    "Enrich a company by website, domain, name, or LinkedIn URL to retrieve industry, employee count, funding, technologies, and location.",
    "read",
    z.object({
      companyWebsite: optionalNonEmpty(256).describe("Company website or domain (e.g. 'stripe.com')."),
      companyLinkedinUrl: optionalNonEmpty(512).describe("Company LinkedIn URL."),
      companyName: optionalNonEmpty(200).describe("Company name."),
    }).strict().refine(
      (d) => Boolean(d.companyWebsite || d.companyLinkedinUrl || d.companyName),
      "Provide at least one of companyWebsite, companyLinkedinUrl, or companyName.",
    ),
  ),
  operation(
    "search_person",
    "Search Prospeo people",
    "Search Prospeo's B2B contact database using structured filters (job title, location, industry, headcount, keywords) with page pagination.",
    "read",
    z.object({
      page: z.number().int().min(1).max(1000).optional().describe("Result page number (default 1)."),
      filters: z.record(z.string().min(1).max(80), filterValue).refine(
        (f) => Object.keys(f).length > 0 && Object.keys(f).length <= 25,
        "Provide between 1 and 25 search filters.",
      ).describe("Prospeo person search filters object (e.g. person_job_title, company_industry, person_location_search)."),
    }).strict(),
  ),
  operation(
    "search_company",
    "Search Prospeo companies",
    "Search Prospeo's B2B company database using structured filters (industry, location, headcount, keywords, website) with page pagination.",
    "read",
    z.object({
      page: z.number().int().min(1).max(1000).optional().describe("Result page number (default 1)."),
      filters: z.record(z.string().min(1).max(80), filterValue).refine(
        (f) => Object.keys(f).length > 0 && Object.keys(f).length <= 25,
        "Provide between 1 and 25 search filters.",
      ).describe("Prospeo company search filters object (e.g. company_industry, company_location_search, company_headcount_range)."),
    }).strict(),
  ),
];

export const PROSPEO_TOOLS = prospeoOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function prospeoRisk(name: string): "read" | "write" | "destructive" {
  return prospeoOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(PROSPEO_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, prospeoRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: prospeoRisk(tool.name),
}]));

export function isCurrentProspeoCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isProspeoConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "prospeo"
    && connection.config.connectionMethodKey === PROSPEO_METHOD
    && (connection.config.url === PROSPEO_API_URL || connection.config.url === `${PROSPEO_API_URL}/`);
}
