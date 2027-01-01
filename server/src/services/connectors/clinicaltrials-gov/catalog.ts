import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CLINICALTRIALS_GOV_API_URL = "https://clinicaltrials.gov/api/v2";
export const CLINICALTRIALS_GOV_METHOD = "rest-public";

export const OVERALL_STATUSES = [
  "ACTIVE_NOT_RECRUITING",
  "COMPLETED",
  "ENROLLING_BY_INVITATION",
  "NOT_YET_RECRUITING",
  "RECRUITING",
  "SUSPENDED",
  "TERMINATED",
  "WITHDRAWN",
  "AVAILABLE",
  "NO_LONGER_AVAILABLE",
  "TEMPORARILY_NOT_AVAILABLE",
  "APPROVED_FOR_MARKETING",
  "WITHHELD",
  "UNKNOWN",
] as const;

export interface ClinicalTrialsGovToolSpec {
  name: string;
  title: string;
  description: string;
  risk: ToolRiskLevel;
  inputSchema: Record<string, unknown>;
}

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const CLINICALTRIALS_GOV_TOOL_SPECS: readonly ClinicalTrialsGovToolSpec[] = [
  {
    name: "clinicaltrials_search_studies",
    title: "Search clinical trials",
    description: "Search ClinicalTrials.gov v2 studies by condition, intervention, keyword term, sponsor, location, or recruitment status.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        condition: { type: "string", description: "Disease or medical condition (maps to query.cond)." },
        intervention: { type: "string", description: "Drug, therapy, or intervention (maps to query.intr)." },
        term: { type: "string", description: "General search term or expression (maps to query.term)." },
        sponsor: { type: "string", description: "Lead sponsor or collaborator name (maps to query.spons)." },
        location: { type: "string", description: "Location term such as city, state, or country (maps to query.locn)." },
        overallStatus: {
          type: "array",
          items: { type: "string", enum: [...OVERALL_STATUSES] },
          description: "Filter by one or more overall study statuses (e.g. RECRUITING, COMPLETED).",
        },
        pageSize: { type: "integer", minimum: 1, maximum: 50, description: "Number of studies to return per page (1-50, default 10)." },
        pageToken: { type: "string", description: "Pagination token from a previous search response." },
        countTotal: { type: "boolean", description: "Include totalCount of matching studies (default true)." },
      },
    },
  },
  {
    name: "clinicaltrials_get_study",
    title: "Get clinical trial protocol",
    description: "Fetch detailed protocol information for a single ClinicalTrials.gov study by NCT ID (for example NCT02710448).",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["nctId"],
      properties: {
        nctId: { type: "string", description: "ClinicalTrials.gov identifier (NCT followed by 8 digits, e.g. NCT02710448)." },
      },
    },
  },
  {
    name: "clinicaltrials_get_study_results",
    title: "Get clinical trial posted results",
    description: "Fetch posted clinical trial results (participant flow, baseline characteristics, outcome measures, adverse events) for a study by NCT ID.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["nctId"],
      properties: {
        nctId: { type: "string", description: "ClinicalTrials.gov identifier (NCT followed by 8 digits, e.g. NCT02710448)." },
      },
    },
  },
  {
    name: "clinicaltrials_get_version",
    title: "Get ClinicalTrials.gov API version",
    description: "Return the ClinicalTrials.gov v2 API version and most recent registry data timestamp.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "clinicaltrials_get_stats_size",
    title: "Get registry size statistics",
    description: "Return ClinicalTrials.gov registry totals, average study size, and largest study entries.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "clinicaltrials_get_field_values",
    title: "Get study field value statistics",
    description: "Return top value counts across ClinicalTrials.gov for one or more study fields (for example OverallStatus, Phase, StudyType).",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["fields"],
      properties: {
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string" },
          description: "One or more ClinicalTrials.gov field names (e.g. ['OverallStatus', 'Phase']).",
        },
        types: {
          type: "array",
          items: { type: "string", enum: ["ENUM", "STRING", "DATE", "INTEGER", "NUMBER", "BOOLEAN"] },
          description: "Optional field data types to include.",
        },
      },
    },
  },
];

export const CLINICALTRIALS_GOV_TOOLS = CLINICALTRIALS_GOV_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: spec.inputSchema,
  annotations: READ_ANNOTATIONS,
}));

const SPEC_BY_NAME = new Map(CLINICALTRIALS_GOV_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function clinicalTrialsGovRisk(toolName: string): ToolRiskLevel {
  return SPEC_BY_NAME.get(toolName)?.risk ?? "write";
}

const currentContracts = new Map(
  CLINICALTRIALS_GOV_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, clinicalTrialsGovRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: clinicalTrialsGovRisk(tool.name),
    },
  ]),
);

export function isCurrentClinicalTrialsGovCatalogEntry(entry: {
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

export function isClinicalTrialsGovConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "clinicaltrials-gov") return false;
  const methodKey = config.connectionMethodKey ?? config.methodKey;
  return methodKey === undefined || methodKey === CLINICALTRIALS_GOV_METHOD;
}
