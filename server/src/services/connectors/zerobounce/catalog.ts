import { isIP } from "node:net";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ZEROBOUNCE_API_URL = "https://api.zerobounce.net/v2";
export const ZEROBOUNCE_METHOD = "rest-api-key";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

export function isValidCalendarDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const dateStringSchema = z.string().trim().regex(ISO_DATE_RE, "Expected YYYY-MM-DD date").refine(
  isValidCalendarDate,
  "Invalid YYYY-MM-DD calendar date",
);
const emailSchema = z.string().trim().min(3).max(320).regex(EMAIL_RE, "Invalid email address");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `zerobounce_${name}`, title, description, risk, schema };
}

export const zerobounceOperations = [
  operation(
    "get_credits",
    "Get ZeroBounce credits",
    "Check the remaining email validation credit balance on the connected ZeroBounce account (0 credits consumed).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_api_usage",
    "Get ZeroBounce API usage",
    "Retrieve ZeroBounce API validation usage totals and status breakdowns for a YYYY-MM-DD date range (0 credits consumed).",
    "read",
    z.object({
      startDate: dateStringSchema.describe("Start date in YYYY-MM-DD format."),
      endDate: dateStringSchema.describe("End date in YYYY-MM-DD format."),
    }).strict(),
  ),
  operation(
    "validate_email",
    "Validate email address",
    "Validate an email address with ZeroBounce and return deliverability status, sub-status, MX records, and domain metadata. Sandbox addresses like valid@example.com are free.",
    "read",
    z.object({
      email: emailSchema.describe("Email address to validate."),
      ipAddress: z
        .string()
        .trim()
        .refine((value) => isIP(value) !== 0, "Invalid IP address")
        .optional()
        .describe("Optional IPv4/IPv6 address associated with the email signup."),
      timeout: z.number().int().min(3).max(60).optional().describe("Optional validation timeout in seconds (3-60)."),
    }).strict(),
  ),
  operation(
    "guess_email_format",
    "Find email or domain format",
    "Identify a domain's email naming pattern or find a person's work email address given a domain and optional name.",
    "read",
    z.object({
      domain: z.string().trim().regex(DOMAIN_RE, "Invalid domain name").describe("Company domain name (for example, example.com)."),
      firstName: z.string().trim().min(1).max(120).optional().describe("Optional first name of the person."),
      middleName: z.string().trim().min(1).max(120).optional().describe("Optional middle name or initial."),
      lastName: z.string().trim().min(1).max(120).optional().describe("Optional last name of the person."),
    }).strict(),
  ),
  operation(
    "get_email_activity",
    "Get email activity data",
    "Check recent inbox engagement activity (opens, clicks, forwards, unsubscribes) for an email address over the past 30-365 days.",
    "read",
    z.object({
      email: emailSchema.describe("Email address to inspect for recent activity."),
    }).strict(),
  ),
  operation(
    "score_email",
    "Score email deliverability (AI)",
    "Run ZeroBounce AI scoring (0-10) on an email address to estimate deliverability, especially for catch-all domains.",
    "read",
    z.object({
      email: emailSchema.describe("Email address to score."),
    }).strict(),
  ),
];

export const ZEROBOUNCE_TOOLS = zerobounceOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function zerobounceRisk(name: string): "read" | "write" | "destructive" {
  return zerobounceOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  ZEROBOUNCE_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, zerobounceRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: zerobounceRisk(tool.name),
    },
  ]),
);

export function isCurrentZeroBounceCatalogEntry(entry: {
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

export function isZeroBounceConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "zerobounce" &&
    connection.config.connectionMethodKey === ZEROBOUNCE_METHOD &&
    (connection.config.url === ZEROBOUNCE_API_URL || connection.config.url === `${ZEROBOUNCE_API_URL}/`)
  );
}
