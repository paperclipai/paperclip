import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CHARTMOGUL_API_URL = "https://api.chartmogul.com/v1";
export const CHARTMOGUL_METHOD = "rest-api-key";

const safeSegment = z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/, "Identifier must be a single safe path segment.");
const nonEmptyText = z.string().trim().min(1).max(200);
const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.");
const cursorParam = z.string().trim().min(1).max(500).optional();
const perPageParam = z.number().int().min(1).max(200).optional();

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `chartmogul_${key}`, title, description, risk, schema };
}

export const chartmogulOperations = [
  operation(
    "list_data_sources",
    "List ChartMogul data sources",
    "List configured billing and custom data sources in the ChartMogul account.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_customers",
    "List ChartMogul customers",
    "List customers in ChartMogul with optional data source filter, status filter, and cursor pagination.",
    "read",
    z.object({
      dataSourceUuid: safeSegment.optional().describe("Filter by data source UUID (e.g. ds_...)."),
      status: z.enum([
        "New Lead",
        "Working Lead",
        "Qualified Lead",
        "Unqualified Lead",
        "Active",
        "Past Due",
        "Cancelled",
      ]).optional().describe("Filter by customer or lead status."),
      cursor: cursorParam.describe("Pagination cursor returned by a previous list_customers call."),
      perPage: perPageParam.describe("Customers per page (default 20, max 200)."),
    }).strict(),
  ),
  operation(
    "get_customer",
    "Get ChartMogul customer",
    "Retrieve full profile, MRR, status, and attributes for a single ChartMogul customer by UUID.",
    "read",
    z.object({
      uuid: safeSegment.describe("ChartMogul customer UUID (e.g. cus_...)."),
    }).strict(),
  ),
  operation(
    "search_customers",
    "Search ChartMogul customers by email",
    "Find ChartMogul customers matching an email address.",
    "read",
    z.object({
      email: z.string().trim().email().max(200).describe("Customer email address to search."),
      cursor: cursorParam.describe("Pagination cursor returned by a previous search_customers call."),
      perPage: perPageParam.describe("Results per page (default 20, max 200)."),
    }).strict(),
  ),
  operation(
    "list_plans",
    "List ChartMogul plans",
    "List subscription plans configured in ChartMogul.",
    "read",
    z.object({
      dataSourceUuid: safeSegment.optional().describe("Filter by data source UUID."),
      cursor: cursorParam.describe("Pagination cursor returned by a previous list_plans call."),
      perPage: perPageParam.describe("Plans per page (default 20, max 200)."),
    }).strict(),
  ),
  operation(
    "get_all_metrics",
    "Get ChartMogul key SaaS metrics",
    "Retrieve time-series SaaS metrics (MRR, ARR, churn rates, LTV, ARPA, ASP, customer count) for a date range.",
    "read",
    z.object({
      startDate: isoDate.describe("Start date in YYYY-MM-DD format."),
      endDate: isoDate.describe("End date in YYYY-MM-DD format."),
      interval: z.enum(["day", "week", "month", "quarter", "year"]).optional().describe("Aggregation interval (default month)."),
      geo: z.string().trim().min(2).max(100).optional().describe("Optional comma-separated ISO 3166-1 alpha-2 country codes."),
      plans: nonEmptyText.optional().describe("Optional comma-separated plan names or UUIDs."),
    }).strict(),
  ),
  operation(
    "create_customer",
    "Create ChartMogul customer",
    "Create a new customer or lead record under a ChartMogul data source.",
    "write",
    z.object({
      dataSourceUuid: safeSegment.describe("Target ChartMogul data source UUID (e.g. ds_...)."),
      externalId: nonEmptyText.describe("Unique external customer identifier within the data source."),
      name: nonEmptyText.describe("Customer or company display name."),
      email: z.string().trim().email().max(200).optional().describe("Customer email address."),
      company: z.string().trim().max(200).optional().describe("Company name."),
      country: z.string().trim().regex(/^[A-Z]{2}$/, "Use 2-letter ISO country code.").optional().describe("2-letter ISO country code (e.g. US)."),
      city: z.string().trim().max(120).optional().describe("City name."),
    }).strict(),
  ),
  operation(
    "add_customer_tags",
    "Add tags to ChartMogul customer",
    "Attach one or more tags to an existing ChartMogul customer by UUID.",
    "write",
    z.object({
      uuid: safeSegment.describe("ChartMogul customer UUID (e.g. cus_...)."),
      tags: z.array(nonEmptyText).min(1).max(50).describe("One to 50 tag labels to add."),
    }).strict(),
  ),
];

export const CHARTMOGUL_TOOLS = chartmogulOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function chartmogulRisk(name: string): "read" | "write" | "destructive" {
  return chartmogulOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(CHARTMOGUL_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, chartmogulRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: chartmogulRisk(tool.name),
}]));

export function isCurrentChartMogulCatalogEntry(entry: {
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

export function isChartMogulConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "chartmogul"
    && connection.config.connectionMethodKey === CHARTMOGUL_METHOD
    && (connection.config.url === CHARTMOGUL_API_URL || connection.config.url === `${CHARTMOGUL_API_URL}/`);
}
