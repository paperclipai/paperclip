import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TYPEBOT_API_URL, typebotOperations } from "./catalog.js";
export {
  TYPEBOT_API_URL,
  TYPEBOT_METHOD,
  TYPEBOT_TOOLS,
  typebotRisk,
  isCurrentTypebotCatalogEntry,
  isTypebotConnection,
} from "./catalog.js";

export type TypebotRequest = GovernedRestRequest;
const MAX_BYTES = 4 * 1024 * 1024;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const optionalBoolean = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

function expectObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "typebot_invalid_response", "Typebot returned an invalid response.");
  }
  return value;
}

function collection(value: Record<string, unknown>, key: string): unknown[] {
  if (!Array.isArray(value[key])) {
    throw failure(502, "typebot_invalid_response", "Typebot returned an invalid response.");
  }
  return value[key];
}

function summarizeWorkspace(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    icon: optionalString(item.icon),
    plan: optionalString(item.plan),
    isSuspended: optionalBoolean(item.isSuspended),
    isPastDue: optionalBoolean(item.isPastDue),
    isVerified: optionalBoolean(item.isVerified),
    createdAt: optionalString(item.createdAt),
    updatedAt: optionalString(item.updatedAt),
    lastActivityAt: optionalString(item.lastActivityAt),
  };
}

function summarizeTypebotListItem(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    icon: optionalString(item.icon),
    spaceId: optionalString(item.spaceId),
    accessRight: optionalString(item.accessRight),
    createdAt: optionalString(item.createdAt),
  };
}

function summarizeTypebotDetail(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    version: optionalString(item.version),
    workspaceId: optionalString(item.workspaceId),
    folderId: optionalString(item.folderId),
    publicId: optionalString(item.publicId),
    customDomain: optionalString(item.customDomain),
    icon: optionalString(item.icon),
    isArchived: optionalBoolean(item.isArchived),
    isClosed: optionalBoolean(item.isClosed),
    groupCount: Array.isArray(item.groups) ? item.groups.length : null,
    variableCount: Array.isArray(item.variables) ? item.variables.length : null,
    edgeCount: Array.isArray(item.edges) ? item.edges.length : null,
    createdAt: optionalString(item.createdAt),
    updatedAt: optionalString(item.updatedAt),
  };
}

function summarizeResult(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    createdAt: optionalString(item.createdAt),
    isCompleted: optionalBoolean(item.isCompleted),
    hasStarted: optionalBoolean(item.hasStarted),
    lastChatSessionId: optionalString(item.lastChatSessionId),
    variables: Array.isArray(item.variables) ? item.variables : [],
    answers: Array.isArray(item.answers) ? item.answers : [],
  };
}

export function typebotClient(
  headers: Record<string, string>,
  request: TypebotRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TYPEBOT_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Paperclip",
    },
    errors: {
      credentialMissing: {
        code: "typebot_credential_missing",
        message: "Reconnect Typebot to restore its API token.",
      },
      invalidEndpoint: {
        code: "typebot_invalid_endpoint",
        message: "Unexpected Typebot endpoint.",
      },
      deadlineExceeded: {
        code: "typebot_deadline_exceeded",
        message: "The Typebot request timed out. Inspect your workspace before retrying.",
      },
      inputLimit: {
        code: "typebot_input_limit",
        message: "The Typebot request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "typebot_output_limit",
        message: "Typebot's response exceeded 4 MiB. Request a smaller page.",
      },
      outcomeUnknown: {
        code: "typebot_outcome_unknown",
        transportMessage: () =>
          "Typebot did not return a result. A submitted change may still complete; inspect your typebots before retrying.",
        serverErrorMessage:
          "Typebot reported an error after this write. The change may have completed; inspect your typebots before retrying.",
        interruptedMessage:
          "Typebot's response was interrupted. Inspect your typebots before retrying.",
        unparseableWriteMessage:
          "Typebot returned an unreadable response after the write was submitted. Inspect your typebots before retrying.",
      },
      invalidResponse: {
        code: "typebot_invalid_response",
        message: "Typebot returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "typebot_request_failed",
          status === 401 || status === 403
            ? "Typebot denied access. Check the API token and workspace permissions, then reconnect."
            : status === 429
              ? "Typebot rate limited this request. Wait before retrying."
              : status === 404
                ? "Typebot could not find the requested resource."
                : "Typebot could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  async function sendWrite(method: "POST", path: string, jsonBody?: unknown): Promise<Record<string, unknown>> {
    try {
      const res = await transport.send({ method, path, ...(jsonBody !== undefined ? { jsonBody } : {}) });
      if (!isPlainObject(res.body)) {
        throw failure(
          502,
          "typebot_outcome_unknown",
          "Typebot returned a non-object response after the write was submitted. Inspect your typebots before retrying.",
        );
      }
      return res.body;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw failure(
          504,
          "typebot_outcome_unknown",
          "Typebot write timed out before confirmation. Inspect your typebots before retrying.",
        );
      }
      throw err;
    }
  }

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/workspaces" });
      const body = expectObject(transport.sanitize(res.body));
      const workspaces = collection(body, "workspaces");
      return {
        ok: true,
        workspaceCount: workspaces.length,
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = typebotOperations.find((entry) => entry.name === name);
      if (!op) throw failure(404, "typebot_unknown_tool", `Unknown Typebot tool: ${name}`);
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "typebot_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid arguments.");
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "typebot_list_workspaces": {
          const res = await transport.send({ method: "GET", path: "/workspaces" });
          const body = expectObject(res.body);
          const workspaces = collection(body, "workspaces").map(summarizeWorkspace);
          return transport.sanitize({ workspaces });
        }

        case "typebot_get_workspace": {
          const workspaceId = args.workspaceId as string;
          const res = await transport.send({ method: "GET", path: `/workspaces/${encodeURIComponent(workspaceId)}` });
          const body = expectObject(res.body);
          const workspace = expectObject(body.workspace);
          return transport.sanitize({
            workspace: summarizeWorkspace(workspace),
            currentUserMode: optionalString(body.currentUserMode),
          });
        }

        case "typebot_list_typebots": {
          const workspaceId = args.workspaceId as string;
          const folderId = args.folderId as string | undefined;
          const params = new URLSearchParams({ workspaceId });
          if (folderId !== undefined) params.set("folderId", folderId);
          const res = await transport.send({ method: "GET", path: `/typebots?${params.toString()}` });
          const body = expectObject(res.body);
          const typebots = collection(body, "typebots").map(summarizeTypebotListItem);
          return transport.sanitize({ typebots });
        }

        case "typebot_get_typebot": {
          const typebotId = args.typebotId as string;
          const res = await transport.send({ method: "GET", path: `/typebots/${encodeURIComponent(typebotId)}` });
          const body = expectObject(res.body);
          const typebot = expectObject(body.typebot);
          return transport.sanitize({
            typebot: summarizeTypebotDetail(typebot),
            currentUserMode: optionalString(body.currentUserMode),
          });
        }

        case "typebot_list_results": {
          const typebotId = args.typebotId as string;
          const limit = (args.limit as number | undefined) ?? 50;
          const cursor = args.cursor as string | undefined;
          const timeFilter = args.timeFilter as string | undefined;
          const params = new URLSearchParams({ limit: String(limit) });
          if (cursor !== undefined) params.set("cursor", cursor);
          if (timeFilter !== undefined) params.set("timeFilter", timeFilter);
          const res = await transport.send({
            method: "GET",
            path: `/typebots/${encodeURIComponent(typebotId)}/results?${params.toString()}`,
          });
          const body = expectObject(res.body);
          const results = collection(body, "results").map(summarizeResult);
          const nextCursor = optionalString(body.nextCursor);
          return transport.sanitize({
            results,
            nextCursor,
            hasMore: nextCursor !== null,
          });
        }

        case "typebot_get_analytics_stats": {
          const typebotId = args.typebotId as string;
          const timeFilter = args.timeFilter as string | undefined;
          const params = new URLSearchParams();
          if (timeFilter !== undefined) params.set("timeFilter", timeFilter);
          const qs = params.toString();
          const res = await transport.send({
            method: "GET",
            path: `/typebots/${encodeURIComponent(typebotId)}/analytics/stats${qs ? `?${qs}` : ""}`,
          });
          const body = expectObject(res.body);
          const stats = expectObject(body.stats);
          return transport.sanitize({
            totalViews: optionalNumber(stats.totalViews),
            totalStarts: optionalNumber(stats.totalStarts),
            totalCompleted: optionalNumber(stats.totalCompleted),
          });
        }

        case "typebot_create_typebot": {
          const typebotPayload: Record<string, unknown> = {
            name: args.name,
          };
          if (args.folderId) typebotPayload.folderId = args.folderId;
          if (args.icon) typebotPayload.icon = args.icon;
          const body = await sendWrite("POST", "/typebots", {
            workspaceId: args.workspaceId,
            typebot: typebotPayload,
          });
          const created = isPlainObject(body.typebot) ? body.typebot : null;
          const id = created ? optionalString(created.id) : null;
          if (!id) {
            throw failure(
              502,
              "typebot_outcome_unknown",
              "Typebot omitted the created typebot id after write submission. Inspect your workspace before retrying.",
            );
          }
          return transport.sanitize({ typebot: summarizeTypebotDetail(created) });
        }

        case "typebot_publish_typebot": {
          const typebotId = args.typebotId as string;
          const body = await sendWrite("POST", `/typebots/${encodeURIComponent(typebotId)}/publish`);
          const message = optionalString(body.message);
          if (!message && !isPlainObject(body.publishedTypebot)) {
            throw failure(
              502,
              "typebot_outcome_unknown",
              "Typebot did not confirm publication after write submission. Inspect the typebot before retrying.",
            );
          }
          return transport.sanitize({
            typebotId,
            published: true,
            message,
          });
        }

        default:
          throw failure(404, "typebot_unknown_tool", `Unknown Typebot tool: ${name}`);
      }
    },
  };
}
