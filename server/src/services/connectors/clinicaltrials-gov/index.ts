import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { CLINICALTRIALS_GOV_API_URL, OVERALL_STATUSES } from "./catalog.js";

export {
  CLINICALTRIALS_GOV_API_URL,
  CLINICALTRIALS_GOV_METHOD,
  CLINICALTRIALS_GOV_TOOLS,
  clinicalTrialsGovRisk,
  isCurrentClinicalTrialsGovCatalogEntry,
  isClinicalTrialsGovConnection,
} from "./catalog.js";

export type ClinicalTrialsGovRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const PUBLIC_SENTINEL = "paperclip-public-clinicaltrials-no-auth-sentinel";
const NCT_ID_RE = /^NCT\d{8}$/;
const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const STATUS_SET = new Set<string>(OVERALL_STATUSES);
const FIELD_TYPE_SET = new Set(["ENUM", "STRING", "DATE", "INTEGER", "NUMBER", "BOOLEAN"]);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "clinicaltrials_invalid_input", "Tool parameters must be an object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "clinicaltrials_invalid_input", `Unexpected parameter: ${key}`);
    }
  }
  return obj;
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw failure(422, "clinicaltrials_invalid_input", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function requireNctId(value: unknown): string {
  if (typeof value !== "string") {
    throw failure(422, "clinicaltrials_invalid_input", "nctId must be a string (e.g. NCT02710448).");
  }
  const normalized = value.trim().toUpperCase();
  if (!NCT_ID_RE.test(normalized)) {
    throw failure(422, "clinicaltrials_invalid_input", "nctId must match NCT followed by 8 digits (e.g. NCT02710448).");
  }
  return normalized;
}

function summarizeStudy(study: unknown) {
  const s = record(study);
  const proto = record(s.protocolSection);
  const id = record(proto.identificationModule);
  const status = record(proto.statusModule);
  const design = record(proto.designModule);
  const conditions = record(proto.conditionsModule);
  const arms = record(proto.armsInterventionsModule);
  const sponsor = record(proto.sponsorCollaboratorsModule);
  const contacts = record(proto.contactsLocationsModule);
  const enrollment = record(design.enrollmentInfo);
  const leadSponsor = record(sponsor.leadSponsor);
  const interventions = Array.isArray(arms.interventions)
    ? arms.interventions.map((i) => {
        const item = record(i);
        return {
          type: typeof item.type === "string" ? item.type : null,
          name: typeof item.name === "string" ? item.name : null,
        };
      })
    : [];
  const locations = Array.isArray(contacts.locations) ? contacts.locations : [];

  return {
    nctId: typeof id.nctId === "string" ? id.nctId : null,
    briefTitle: typeof id.briefTitle === "string" ? id.briefTitle : null,
    officialTitle: typeof id.officialTitle === "string" ? id.officialTitle : null,
    overallStatus: typeof status.overallStatus === "string" ? status.overallStatus : null,
    studyType: typeof design.studyType === "string" ? design.studyType : null,
    phases: Array.isArray(design.phases) ? design.phases : [],
    conditions: Array.isArray(conditions.conditions) ? conditions.conditions : [],
    interventions,
    leadSponsor: typeof leadSponsor.name === "string" ? leadSponsor.name : null,
    enrollmentCount: typeof enrollment.count === "number" ? enrollment.count : null,
    startDate: typeof record(status.startDateStruct).date === "string" ? record(status.startDateStruct).date : null,
    primaryCompletionDate:
      typeof record(status.primaryCompletionDateStruct).date === "string"
        ? record(status.primaryCompletionDateStruct).date
        : null,
    locationsCount: locations.length,
    hasResults: s.hasResults === true,
    url: typeof id.nctId === "string" ? `https://clinicaltrials.gov/study/${id.nctId}` : null,
  };
}

export function clinicalTrialsGovClient(
  _headers: Record<string, string>,
  request: ClinicalTrialsGovRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const publicRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoingHeaders[k] = v;
      }
    }
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${PUBLIC_SENTINEL}` },
    request: publicRequest,
    baseUrl: CLINICALTRIALS_GOV_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "clinicaltrials_credential_error",
        message: "ClinicalTrials.gov transport initialization failed.",
      },
      invalidEndpoint: {
        code: "clinicaltrials_invalid_endpoint",
        message: "Unexpected ClinicalTrials.gov endpoint.",
      },
      deadlineExceeded: {
        code: "clinicaltrials_deadline_exceeded",
        message: "The ClinicalTrials.gov request timed out.",
      },
      inputLimit: {
        code: "clinicaltrials_input_limit",
        message: "The ClinicalTrials.gov request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "clinicaltrials_output_limit",
        message: "ClinicalTrials.gov response exceeded 4 MiB. Pass a smaller pageSize.",
      },
      outcomeUnknown: {
        code: "clinicaltrials_outcome_unknown",
        transportMessage: () => "ClinicalTrials.gov did not return a result.",
        serverErrorMessage: "ClinicalTrials.gov reported a server error.",
        interruptedMessage: "ClinicalTrials.gov response was interrupted.",
        unparseableWriteMessage: "ClinicalTrials.gov returned an unreadable response.",
      },
      invalidResponse: {
        code: "clinicaltrials_invalid_response",
        message: "ClinicalTrials.gov returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 404) return failure(404, "clinicaltrials_not_found", "ClinicalTrials.gov resource was not found.");
        if (status === 429) return failure(429, "clinicaltrials_rate_limited", "ClinicalTrials.gov rate limit exceeded.");
        if (status === 400) return failure(400, "clinicaltrials_bad_request", "ClinicalTrials.gov rejected the query parameters.");
        return failure(status >= 500 ? 502 : status, "clinicaltrials_http_error", `ClinicalTrials.gov returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const data = record((await transport.send({ path: "/version", method: "GET" })).body);
    if (typeof data.apiVersion !== "string" || data.apiVersion.length === 0) {
      throw failure(502, "clinicaltrials_invalid_response", "Invalid ClinicalTrials.gov version response.");
    }
    return transport.sanitize({
      apiVersion: data.apiVersion,
      dataTimestamp: typeof data.dataTimestamp === "string" ? data.dataTimestamp : null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "clinicaltrials_search_studies": {
        const args = assertPlainObject(parameters, [
          "condition",
          "intervention",
          "term",
          "sponsor",
          "location",
          "overallStatus",
          "pageSize",
          "pageToken",
          "countTotal",
        ]);
        const condition = optionalNonEmptyString(args.condition, "condition");
        const intervention = optionalNonEmptyString(args.intervention, "intervention");
        const term = optionalNonEmptyString(args.term, "term");
        const sponsor = optionalNonEmptyString(args.sponsor, "sponsor");
        const location = optionalNonEmptyString(args.location, "location");
        const pageToken = optionalNonEmptyString(args.pageToken, "pageToken");

        let overallStatusParam: string | undefined;
        if (args.overallStatus !== undefined) {
          if (!Array.isArray(args.overallStatus) || args.overallStatus.length === 0) {
            throw failure(422, "clinicaltrials_invalid_input", "overallStatus must be a non-empty array of valid status values.");
          }
          const validated: string[] = [];
          for (const item of args.overallStatus) {
            if (typeof item !== "string" || !STATUS_SET.has(item)) {
              throw failure(422, "clinicaltrials_invalid_input", `Invalid overallStatus value: ${String(item)}`);
            }
            validated.push(item);
          }
          overallStatusParam = validated.join(",");
        }

        let pageSize = 10;
        if (args.pageSize !== undefined) {
          if (typeof args.pageSize !== "number" || !Number.isInteger(args.pageSize) || args.pageSize < 1 || args.pageSize > 50) {
            throw failure(422, "clinicaltrials_invalid_input", "pageSize must be an integer between 1 and 50.");
          }
          pageSize = args.pageSize;
        }

        let countTotal = true;
        if (args.countTotal !== undefined) {
          if (typeof args.countTotal !== "boolean") {
            throw failure(422, "clinicaltrials_invalid_input", "countTotal must be a boolean.");
          }
          countTotal = args.countTotal;
        }

        const data = record(
          (
            await transport.send({
              path: "/studies",
              method: "GET",
              query: {
                "query.cond": condition,
                "query.intr": intervention,
                "query.term": term,
                "query.spons": sponsor,
                "query.locn": location,
                "filter.overallStatus": overallStatusParam,
                pageSize,
                pageToken,
                countTotal: countTotal ? "true" : "false",
              },
            })
          ).body,
        );
        if (!Array.isArray(data.studies)) {
          throw failure(502, "clinicaltrials_invalid_response", "Invalid ClinicalTrials.gov studies list.");
        }
        result = {
          totalCount: typeof data.totalCount === "number" ? data.totalCount : null,
          nextPageToken: typeof data.nextPageToken === "string" ? data.nextPageToken : null,
          studies: data.studies.map(summarizeStudy),
        };
        break;
      }

      case "clinicaltrials_get_study": {
        const args = assertPlainObject(parameters, ["nctId"]);
        const nctId = requireNctId(args.nctId);
        const data = record((await transport.send({ path: `/studies/${encodeURIComponent(nctId)}`, method: "GET" })).body);
        const proto = record(data.protocolSection);
        const id = record(proto.identificationModule);
        if (typeof id.nctId !== "string") {
          throw failure(502, "clinicaltrials_invalid_response", "Invalid ClinicalTrials.gov study payload.");
        }
        const status = record(proto.statusModule);
        const description = record(proto.descriptionModule);
        const conditions = record(proto.conditionsModule);
        const design = record(proto.designModule);
        const arms = record(proto.armsInterventionsModule);
        const eligibility = record(proto.eligibilityModule);
        const outcomes = record(proto.outcomesModule);
        const sponsor = record(proto.sponsorCollaboratorsModule);
        const contacts = record(proto.contactsLocationsModule);

        result = {
          nctId: id.nctId,
          url: `https://clinicaltrials.gov/study/${id.nctId}`,
          briefTitle: id.briefTitle ?? null,
          officialTitle: id.officialTitle ?? null,
          acronym: id.acronym ?? null,
          organization: record(id.organization).fullName ?? null,
          overallStatus: status.overallStatus ?? null,
          startDate: record(status.startDateStruct).date ?? null,
          primaryCompletionDate: record(status.primaryCompletionDateStruct).date ?? null,
          completionDate: record(status.completionDateStruct).date ?? null,
          lastUpdatePostDate: record(status.lastUpdatePostDateStruct).date ?? null,
          briefSummary: description.briefSummary ?? null,
          detailedDescription: description.detailedDescription ?? null,
          conditions: Array.isArray(conditions.conditions) ? conditions.conditions : [],
          keywords: Array.isArray(conditions.keywords) ? conditions.keywords : [],
          studyType: design.studyType ?? null,
          phases: Array.isArray(design.phases) ? design.phases : [],
          enrollmentInfo: design.enrollmentInfo ?? null,
          armGroups: Array.isArray(arms.armGroups) ? arms.armGroups : [],
          interventions: Array.isArray(arms.interventions) ? arms.interventions : [],
          eligibility: {
            criteria: eligibility.eligibilityCriteria ?? null,
            sex: eligibility.sex ?? null,
            minimumAge: eligibility.minimumAge ?? null,
            maximumAge: eligibility.maximumAge ?? null,
            healthyVolunteers: eligibility.healthyVolunteers ?? null,
          },
          primaryOutcomes: Array.isArray(outcomes.primaryOutcomes) ? outcomes.primaryOutcomes : [],
          secondaryOutcomes: Array.isArray(outcomes.secondaryOutcomes) ? outcomes.secondaryOutcomes : [],
          leadSponsor: sponsor.leadSponsor ?? null,
          collaborators: Array.isArray(sponsor.collaborators) ? sponsor.collaborators : [],
          locationsCount: Array.isArray(contacts.locations) ? contacts.locations.length : 0,
          locations: Array.isArray(contacts.locations) ? contacts.locations : [],
          hasResults: data.hasResults === true,
        };
        break;
      }

      case "clinicaltrials_get_study_results": {
        const args = assertPlainObject(parameters, ["nctId"]);
        const nctId = requireNctId(args.nctId);
        const data = record((await transport.send({ path: `/studies/${encodeURIComponent(nctId)}`, method: "GET" })).body);
        const proto = record(data.protocolSection);
        const id = record(proto.identificationModule);
        if (typeof id.nctId !== "string") {
          throw failure(502, "clinicaltrials_invalid_response", "Invalid ClinicalTrials.gov study payload.");
        }
        const resultsSection = data.resultsSection && typeof data.resultsSection === "object" ? record(data.resultsSection) : null;
        result = {
          nctId: id.nctId,
          url: `https://clinicaltrials.gov/study/${id.nctId}?tab=results`,
          briefTitle: id.briefTitle ?? null,
          hasResults: data.hasResults === true && resultsSection !== null,
          participantFlow: resultsSection?.participantFlowModule ?? null,
          baselineCharacteristics: resultsSection?.baselineCharacteristicsModule ?? null,
          outcomeMeasures: resultsSection?.outcomeMeasuresModule ?? null,
          adverseEvents: resultsSection?.adverseEventsModule ?? null,
        };
        break;
      }

      case "clinicaltrials_get_version": {
        assertPlainObject(parameters, []);
        return probe();
      }

      case "clinicaltrials_get_stats_size": {
        assertPlainObject(parameters, []);
        const data = record((await transport.send({ path: "/stats/size", method: "GET" })).body);
        if (typeof data.totalStudies !== "number") {
          throw failure(502, "clinicaltrials_invalid_response", "Invalid ClinicalTrials.gov size statistics response.");
        }
        result = {
          totalStudies: data.totalStudies,
          averageSizeBytes: typeof data.averageSizeBytes === "number" ? data.averageSizeBytes : null,
          percentiles: data.percentiles ?? null,
          largestStudies: Array.isArray(data.largestStudies) ? data.largestStudies : [],
        };
        break;
      }

      case "clinicaltrials_get_field_values": {
        const args = assertPlainObject(parameters, ["fields", "types"]);
        if (!Array.isArray(args.fields) || args.fields.length < 1 || args.fields.length > 10) {
          throw failure(422, "clinicaltrials_invalid_input", "fields must be an array of 1 to 10 field names.");
        }
        const fields: string[] = [];
        for (const f of args.fields) {
          if (typeof f !== "string" || !FIELD_NAME_RE.test(f.trim())) {
            throw failure(422, "clinicaltrials_invalid_input", `Invalid field name: ${String(f)}`);
          }
          fields.push(f.trim());
        }
        let typesParam: string | undefined;
        if (args.types !== undefined) {
          if (!Array.isArray(args.types) || args.types.length === 0) {
            throw failure(422, "clinicaltrials_invalid_input", "types must be a non-empty array of valid field types.");
          }
          const types: string[] = [];
          for (const t of args.types) {
            if (typeof t !== "string" || !FIELD_TYPE_SET.has(t)) {
              throw failure(422, "clinicaltrials_invalid_input", `Invalid field type: ${String(t)}`);
            }
            types.push(t);
          }
          typesParam = types.join(",");
        }

        const body = (
          await transport.send({
            path: "/stats/field/values",
            method: "GET",
            query: {
              fields: fields.join(","),
              types: typesParam,
            },
          })
        ).body;
        if (!Array.isArray(body)) {
          throw failure(502, "clinicaltrials_invalid_response", "Invalid ClinicalTrials.gov field values response.");
        }
        result = {
          fields: body.map((entry) => {
            const item = record(entry);
            return {
              field: item.field ?? null,
              piece: item.piece ?? null,
              type: item.type ?? null,
              missingStudiesCount: typeof item.missingStudiesCount === "number" ? item.missingStudiesCount : null,
              uniqueValuesCount: typeof item.uniqueValuesCount === "number" ? item.uniqueValuesCount : null,
              topValues: Array.isArray(item.topValues) ? item.topValues : [],
            };
          }),
        };
        break;
      }

      default:
        throw failure(404, "clinicaltrials_unknown_tool", `Unknown ClinicalTrials.gov tool: ${name}`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
