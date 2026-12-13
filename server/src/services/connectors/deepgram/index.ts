import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  DEEPGRAM_API_URL,
  DEEPGRAM_METHOD,
  DEEPGRAM_TOOLS,
  deepgramOperations,
  deepgramRisk,
  isCurrentDeepgramCatalogEntry,
  isDeepgramConnection,
} from "./catalog.js";

export {
  DEEPGRAM_API_URL,
  DEEPGRAM_METHOD,
  DEEPGRAM_TOOLS,
  deepgramRisk,
  isCurrentDeepgramCatalogEntry,
  isDeepgramConnection,
};

const MAX_BYTES = 4 * 1024 * 1024;

export type DeepgramRequest = GovernedRestRequest;

function failure(status: number, code: string, message: string) {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractDeepgramToken(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization" || typeof value !== "string") continue;
    const match = /^(?:Token|Bearer) ([^\r\n]+)$/.exec(value);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  throw failure(422, "deepgram_credential_missing", "Reconnect Deepgram to restore its API key.");
}

function deepgramErrors() {
  return {
    credentialMissing: {
      code: "deepgram_credential_missing",
      message: "Reconnect Deepgram to restore its API key.",
    },
    invalidEndpoint: { code: "deepgram_invalid_endpoint", message: "Unexpected Deepgram endpoint." },
    deadlineExceeded: {
      code: "deepgram_deadline_exceeded",
      message: "The Deepgram request timed out. Check request state before retrying.",
    },
    inputLimit: { code: "deepgram_input_limit", message: "The Deepgram request exceeds 4 MiB." },
    outputLimit: { code: "deepgram_output_limit", message: "Deepgram's response exceeded 4 MiB. Narrow your query or page limit." },
    outcomeUnknown: {
      code: "deepgram_outcome_unknown",
      transportMessage: () => "Deepgram did not return a result. Inspect project state before retrying a write.",
      serverErrorMessage: "Deepgram reported a server error after this request. Check state before retrying.",
      interruptedMessage: "Deepgram's response was interrupted. Inspect the operation before retrying.",
      unparseableWriteMessage: "Deepgram returned an unreadable response. Check state before retrying.",
    },
    invalidResponse: { code: "deepgram_invalid_response", message: "Deepgram returned an invalid response." },
    httpError: (responseStatus: number) => {
      const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
      return failure(
        status,
        "deepgram_request_failed",
        status === 401 || status === 403
          ? "Deepgram denied access. Verify your API key and its project role scopes (Member vs Admin/Owner) and reconnect."
          : status === 429
            ? "Deepgram rate limited this request. Wait before retrying."
            : status === 404
              ? "Deepgram could not find the requested project or resource."
              : "Deepgram could not complete this operation. Check the arguments before retrying.",
      );
    },
  };
}

export function deepgramClient(
  headers: Record<string, string>,
  request: DeepgramRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const token = extractDeepgramToken(headers);
  const authHeaders = { Authorization: `Bearer ${token}` };

  function makeTransport(forcePostOnReadOnly = false) {
    return createGovernedRestTransport({
      headers: authHeaders,
      request: async (url, init) => {
        const wireHeaders = new Headers(init.headers);
        wireHeaders.set("Authorization", `Token ${token}`);
        return request(url, {
          ...init,
          method: forcePostOnReadOnly ? "POST" : init.method,
          headers: wireHeaders,
        });
      },
      baseUrl: DEEPGRAM_API_URL,
      maxBytes: MAX_BYTES,
      signal,
      deadlineAt,
      defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
      errors: deepgramErrors(),
    });
  }

  const transport = makeTransport(false);
  const readPostTransport = makeTransport(true);

  async function probe() {
    const data = record((await transport.send({ path: "/projects", method: "GET" })).body);
    if (!Array.isArray(data.projects)) {
      throw failure(502, "deepgram_invalid_response", "Invalid Deepgram project list.");
    }
    return transport.sanitize({
      projectCount: data.projects.length,
      projects: data.projects.map((p) => {
        const proj = record(p);
        return { projectId: proj.project_id ?? null, name: proj.name ?? null };
      }),
    });
  }

  async function invoke(name: string, parameters: Record<string, unknown>) {
    const operation = deepgramOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "deepgram_tool_not_found", "Deepgram action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "deepgram_arguments_invalid", "Invalid Deepgram action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "deepgram_list_projects": {
        const data = record((await transport.send({ path: "/projects", method: "GET" })).body);
        if (!Array.isArray(data.projects)) {
          throw failure(502, "deepgram_invalid_response", "Invalid Deepgram project list.");
        }
        result = {
          projects: data.projects.map((p) => {
            const proj = record(p);
            return {
              projectId: proj.project_id ?? null,
              name: proj.name ?? null,
              company: proj.company ?? null,
              mipOptOut: typeof proj.mip_opt_out === "boolean" ? proj.mip_opt_out : null,
            };
          }),
        };
        break;
      }
      case "deepgram_list_models": {
        const data = record(
          (
            await transport.send({
              path: "/models",
              method: "GET",
              query: { include_outdated: args.includeOutdated },
            })
          ).body,
        );
        const stt = Array.isArray(data.stt) ? data.stt : [];
        const tts = Array.isArray(data.tts) ? data.tts : [];
        result = {
          sttCount: stt.length,
          ttsCount: tts.length,
          stt: stt.map((m) => {
            const item = record(m);
            return {
              name: item.name ?? null,
              canonicalName: item.canonical_name ?? null,
              architecture: item.architecture ?? null,
              languages: Array.isArray(item.languages) ? item.languages : [],
              batch: typeof item.batch === "boolean" ? item.batch : null,
              streaming: typeof item.streaming === "boolean" ? item.streaming : null,
            };
          }),
          tts: tts.map((m) => {
            const item = record(m);
            return {
              name: item.name ?? null,
              canonicalName: item.canonical_name ?? null,
              architecture: item.architecture ?? null,
              languages: Array.isArray(item.languages) ? item.languages : [],
            };
          }),
        };
        break;
      }
      case "deepgram_get_project_balances": {
        const pid = encodeURIComponent(String(args.projectId));
        const data = record((await transport.send({ path: `/projects/${pid}/balances`, method: "GET" })).body);
        if (!Array.isArray(data.balances)) {
          throw failure(502, "deepgram_invalid_response", "Invalid Deepgram balances list.");
        }
        result = {
          projectId: args.projectId,
          balances: data.balances.map((b) => {
            const bal = record(b);
            return {
              balanceId: bal.balance_id ?? null,
              amount: typeof bal.amount === "number" ? bal.amount : null,
              units: bal.units ?? null,
            };
          }),
        };
        break;
      }
      case "deepgram_get_project_usage": {
        const pid = encodeURIComponent(String(args.projectId));
        const data = record(
          (
            await transport.send({
              path: `/projects/${pid}/usage`,
              method: "GET",
              query: { start: args.start, end: args.end },
            })
          ).body,
        );
        result = {
          projectId: args.projectId,
          start: data.start ?? null,
          end: data.end ?? null,
          resolution: data.resolution ?? null,
          results: Array.isArray(data.results) ? data.results : [],
        };
        break;
      }
      case "deepgram_list_requests": {
        const pid = encodeURIComponent(String(args.projectId));
        const data = record(
          (
            await transport.send({
              path: `/projects/${pid}/requests`,
              method: "GET",
              query: {
                start: args.start,
                end: args.end,
                limit: args.limit ?? 20,
                status: args.status,
              },
            })
          ).body,
        );
        if (!Array.isArray(data.requests)) {
          throw failure(502, "deepgram_invalid_response", "Invalid Deepgram requests list.");
        }
        result = {
          projectId: args.projectId,
          page: typeof data.page === "number" ? data.page : null,
          limit: typeof data.limit === "number" ? data.limit : null,
          requests: data.requests.map((r) => {
            const req = record(r);
            return {
              requestId: req.request_id ?? null,
              created: req.created ?? null,
              path: req.path ?? null,
              code: typeof req.code === "number" ? req.code : null,
            };
          }),
        };
        break;
      }
      case "deepgram_analyze_text": {
        const data = record(
          (
            await readPostTransport.send({
              path: "/read",
              method: "GET",
              query: {
                language: args.language ?? "en",
                summarize: args.summarize ? "true" : undefined,
                sentiment: args.sentiment ? "true" : undefined,
                topics: args.topics ? "true" : undefined,
                intents: args.intents ? "true" : undefined,
              },
              jsonBody: { text: args.text },
            })
          ).body,
        );
        const metadata = record(data.metadata);
        const results = record(data.results);
        result = {
          requestId: metadata.request_id ?? null,
          language: metadata.language ?? null,
          summary: record(results.summary).text ?? null,
          sentiments: results.sentiments ?? null,
          topics: results.topics ?? null,
          intents: results.intents ?? null,
        };
        break;
      }
      case "deepgram_transcribe_url": {
        const data = record(
          (
            await transport.send({
              path: "/listen",
              method: "POST",
              query: {
                model: args.model ?? "nova-3",
                language: args.language,
                smart_format: args.smartFormat ?? true,
                diarize: args.diarize,
                summarize: args.summarize,
              },
              jsonBody: { url: args.url },
            })
          ).body,
        );
        const metadata = record(data.metadata);
        const results = record(data.results);
        const channels = Array.isArray(results.channels) ? results.channels : [];
        const firstChannel = record(channels[0]);
        const alts = Array.isArray(firstChannel.alternatives) ? firstChannel.alternatives : [];
        const firstAlt = record(alts[0]);
        const words = Array.isArray(firstAlt.words)
          ? firstAlt.words.map((w) => {
              const item = record(w);
              return {
                word: item.punctuated_word ?? item.word ?? null,
                speaker: typeof item.speaker === "number" ? item.speaker : null,
                start: typeof item.start === "number" ? item.start : null,
                end: typeof item.end === "number" ? item.end : null,
                confidence: typeof item.confidence === "number" ? item.confidence : null,
              };
            })
          : [];
        const paragraphs = firstAlt.paragraphs ?? null;
        result = {
          requestId: metadata.request_id ?? null,
          duration: typeof metadata.duration === "number" ? metadata.duration : null,
          transcript: typeof firstAlt.transcript === "string" ? firstAlt.transcript : "",
          confidence: typeof firstAlt.confidence === "number" ? firstAlt.confidence : null,
          summary: record(results.summary).short ?? null,
          words,
          paragraphs,
        };
        break;
      }
      case "deepgram_update_project": {
        const pid = encodeURIComponent(String(args.projectId));
        const payload: Record<string, unknown> = {};
        if (typeof args.name === "string") payload.name = args.name;
        if (typeof args.company === "string") payload.company = args.company;
        const data = record((await transport.send({ path: `/projects/${pid}`, method: "PATCH", jsonBody: payload })).body);
        result = {
          projectId: args.projectId,
          message: data.message ?? "Updated",
          updated: true,
        };
        break;
      }
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
