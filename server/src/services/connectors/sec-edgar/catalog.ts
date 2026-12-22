import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SEC_EDGAR_API_URL = "https://data.sec.gov";
export const SEC_EDGAR_WWW_URL = "https://www.sec.gov";
export const SEC_EDGAR_EFTS_URL = "https://efts.sec.gov";
export const SEC_EDGAR_METHOD = "public-rest";

const cikSchema = z
  .string()
  .trim()
  .regex(/^\d{1,10}$/, "CIK must be 1 to 10 digits");
const taxonomySchema = z.enum(["us-gaap", "ifrs-full", "dei", "srt"]);
const tagSchema = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/, "Invalid XBRL tag");
const conceptUnitSchema = z.string().trim().regex(/^[A-Za-z0-9_/-]{1,32}$/, "Invalid concept unit");
const frameUnitSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,32}$/, "Invalid frame unit");
const periodSchema = z.string().trim().regex(/^CY\d{4}(?:Q[1-4]I?)?$/, "Period must match CY####, CY####Q#, or CY####Q#I");
const formSchema = z.string().trim().regex(/^[A-Za-z0-9/-]{1,20}$/, "Invalid SEC form code");
const isoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, "Invalid calendar date");

export const secEdgarContactEmailSchema = z
  .string()
  .trim()
  .email()
  .max(120)
  .refine((v) => !/[\r\n]/.test(v), "Invalid contact email");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `sec_edgar_${name}`, title, description, risk, schema };
}

export const secEdgarOperations = [
  operation(
    "lookup_ticker",
    "Lookup SEC ticker or company",
    "Search SEC company tickers and titles to resolve a stock ticker or company name to its 10-digit CIK.",
    "read",
    z.object({
      query: z.string().trim().min(1).max(120).describe("Stock ticker (e.g. AAPL) or company name substring."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum matches to return (1-50, default 10)."),
    }).strict(),
  ),
  operation(
    "get_company_submissions",
    "Get SEC company submissions",
    "Retrieve company profile metadata and recent SEC filings (10-K, 10-Q, 8-K, etc.) by CIK.",
    "read",
    z.object({
      cik: cikSchema.describe("SEC Central Index Key (1 to 10 digits, e.g. 0000320193 or 320193)."),
      form: formSchema.optional().describe("Optional SEC form filter (e.g. 10-K, 10-Q, 8-K)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum recent filings to return (1-50, default 15)."),
    }).strict(),
  ),
  operation(
    "get_company_concept",
    "Get SEC XBRL company concept",
    "Retrieve historical XBRL financial facts for a specific company CIK, taxonomy, and concept tag (e.g. us-gaap / Assets).",
    "read",
    z.object({
      cik: cikSchema.describe("SEC Central Index Key (1 to 10 digits)."),
      taxonomy: taxonomySchema.describe("XBRL taxonomy (us-gaap, ifrs-full, dei, or srt)."),
      tag: tagSchema.describe("XBRL concept tag (e.g. Assets, Revenues, NetIncomeLoss)."),
      unit: conceptUnitSchema.optional().describe("Optional unit filter (e.g. USD, shares, USD/shares)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum most-recent facts to return (1-50, default 12)."),
    }).strict(),
  ),
  operation(
    "get_xbrl_frame",
    "Get SEC XBRL cross-company frame",
    "Retrieve cross-company XBRL financial facts for a taxonomy, concept tag, unit, and reporting period (e.g. CY2024Q4I).",
    "read",
    z.object({
      taxonomy: taxonomySchema.describe("XBRL taxonomy (us-gaap, ifrs-full, dei, or srt)."),
      tag: tagSchema.describe("XBRL concept tag (e.g. Assets, Revenues)."),
      unit: frameUnitSchema.describe("Unit of measure path segment (e.g. USD, shares, USD-per-shares)."),
      period: periodSchema.describe("Reporting period (e.g. CY2024, CY2024Q4, CY2024Q4I)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum company entries to return (1-50, default 20)."),
    }).strict(),
  ),
  operation(
    "search_filings",
    "Search SEC EDGAR filings",
    "Run a full-text search across SEC EDGAR filings with optional form and filing date range filters.",
    "read",
    z
      .object({
        query: z.string().trim().min(1).max(200).describe("Full-text search query."),
        forms: z.array(formSchema).min(1).max(10).optional().describe("Optional SEC form filters (e.g. [\"10-K\", \"10-Q\"])."),
        startDate: isoDateSchema.optional().describe("Optional inclusive start filing date (YYYY-MM-DD)."),
        endDate: isoDateSchema.optional().describe("Optional inclusive end filing date (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(25).optional().describe("Maximum search hits to return (1-25, default 10)."),
      })
      .strict()
      .refine(
        (data) => !data.startDate || !data.endDate || data.startDate <= data.endDate,
        "startDate must be on or before endDate",
      ),
  ),
];

export const SEC_EDGAR_TOOLS = secEdgarOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function secEdgarRisk(name: string): "read" | "write" | "destructive" {
  return secEdgarOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  SEC_EDGAR_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, secEdgarRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: secEdgarRisk(tool.name),
    },
  ]),
);

export function isCurrentSecEdgarCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isSecEdgarConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "sec-edgar" &&
    connection.config.connectionMethodKey === SEC_EDGAR_METHOD &&
    (connection.config.url === undefined ||
      connection.config.url === SEC_EDGAR_API_URL ||
      connection.config.url === `${SEC_EDGAR_API_URL}/`)
  );
}
