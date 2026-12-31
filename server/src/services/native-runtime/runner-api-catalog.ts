import { createHash } from "node:crypto";
import { z } from "zod";
import { buildOpenApiDocument } from "../../routes/openapi.js";
import { badRequest, notFound } from "../../errors.js";
import { runnerApiReference } from "./runner-api-reference.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../../vendor/paperclip-runner/index.js";

type Json = Record<string, any>;
export interface RunnerApiOperation {
  operationId: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  parameters: Json[];
  requestBody?: Json;
  responses: Json;
  authorization: Json;
  transport: "rest" | "protocol";
  dedicatedTools: string[];
  allowedModes: string[];
  skillReference?: { section: string; description?: string; examples?: { body: unknown }[] };
  dedicatedToolGuidance: string;
  dedicatedToolCapabilities?: { name: string; description: string; supportedParameters: string[] }[];
  runnerRestrictions?: string[];
  callPolicy: "rest" | "protocol";
}

const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const SYNONYMS: Record<string, string> = {
  task: "issue", tasks: "issues", employee: "agent", employees: "agents",
  hire: "agent", hiring: "agents", expense: "cost", expenses: "costs",
  cron: "routines", schedule: "routines", recurring: "routines",
  blocker: "dependencies", blockers: "dependencies", files: "attachments",
};

// Function words carry no resource meaning; scoring them let any summary that
// happens to say "for" or "the" outrank the operation a query names.
const SEARCH_FUNCTION_WORDS = new Set(["a", "an", "the", "for", "of", "to", "in", "on", "at", "by", "with", "and", "or", "from"]);

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 0 && !SEARCH_FUNCTION_WORDS.has(word))
    .flatMap((word) => [word, ...(SYNONYMS[word] ? [SYNONYMS[word]] : [])])
    .map((word) => word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word);
}

function dedicatedTools(method: string, path: string): string[] {
  if (/\/companies\/\{[^}]+\}\/record-databases$/.test(path)) return method === "GET" ? ["list_record_databases"] : method === "POST" ? ["create_record_database"] : [];
  if (/\/companies\/\{[^}]+\}\/record-databases\/folders\/rename$/.test(path) && method === "POST") return ["update_record_database"];
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}$/.test(path)) return method === "GET" ? ["get_record_database"] : method === "PATCH" ? ["update_record_database"] : [];
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}\/(columns|views|permissions)(\/\{[^}]+\})?$/.test(path)) {
    return method === "GET" ? ["get_record_database"] : ["update_record_database"];
  }
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}\/records$/.test(path)) return method === "GET" ? ["query_records"] : [];
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}\/records\/query$/.test(path)) return ["query_records"];
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}\/records\/upsert$/.test(path)) return ["upsert_record"];
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}\/records\/\{[^}]+\}$/.test(path) && method === "GET") return ["get_record"];
  if (/\/companies\/\{[^}]+\}\/records\/\{[^}]+\}$/.test(path)) return method === "GET" ? ["get_record"] : ["update_record"];
  if (/\/companies\/\{[^}]+\}\/records\/\{[^}]+\}\/(document|relations|issues)(\/\{[^}]+\})?$/.test(path)) return ["update_record"];
  if (/\/companies\/\{[^}]+\}\/records\/\{[^}]+\}\/attachments(\/\{[^}]+\})?$/.test(path)) return method === "POST" ? ["attach_record_file"] : ["update_record"];
  if (/\/companies\/\{[^}]+\}\/requirements(\/\{[^}]+\})?$/.test(path)) return method === "GET" ? ["inspect_work_frontier"] : ["upsert_requirement"];
  if (/\/companies\/\{[^}]+\}\/record-databases\/\{[^}]+\}\/requirement-rules$/.test(path)) return method === "GET" ? ["inspect_work_frontier"] : ["upsert_requirement"];
  if (/\/companies\/\{[^}]+\}\/records\/\{[^}]+\}\/requirements$/.test(path)) return method === "GET" ? ["inspect_work_frontier"] : ["set_record_requirements"];
  if (/\/companies\/\{[^}]+\}\/records\/\{[^}]+\}\/reviews\/request$/.test(path)) return ["set_record_requirements"];
  if (/\/companies\/\{[^}]+\}\/record-requirements\/\{[^}]+\}\/review-decision$/.test(path)) return ["set_record_requirements"];
  if (/\/companies\/\{[^}]+\}\/coordination\/frontier$/.test(path)) return ["inspect_work_frontier"];
  if (/\/companies\/\{[^}]+\}\/coordination\/tasks$/.test(path)) return ["create_coordinated_tasks"];
  if (/\/issues\/\{[^}]+\}\/records$/.test(path) && method === "GET") return ["query_records"];
  if (method === "POST" && path === "/api/agents/me/chat/messages") return ["send_chat_message"];
  if (/\/issues\/\{[^}]+\}\/title$/.test(path) && method === "PUT") return ["set_task_title"];
  if (/\/agents\/\{[^}]+\}\/instructions-bundle\/file$/.test(path)) return method === "GET" ? ["read_agent_instructions"] : method === "PUT" ? ["update_agent_instructions"] : [];
  if (/\/agents\/\{[^}]+\}\/instructions-bundle\/history$/.test(path) && method === "GET") return ["get_agent_instruction_history"];
  if (/\/agents\/\{[^}]+\}\/instructions-bundle\/revision\/\{[^}]+\}$/.test(path) && method === "GET") return ["read_agent_instructions"];
  if (/\/agents\/\{[^}]+\}\/instructions-bundle\/restore$/.test(path) && method === "POST") return ["restore_agent_instructions"];
  if (/\/companies\/\{[^}]+\}\/skills$/.test(path) && method === "POST") return ["create_skill"];
  if (/\/companies\/\{[^}]+\}\/skills\/\{[^}]+\}\/files$/.test(path) && method === "PATCH") return ["update_skill"];
  if (/\/companies\/\{[^}]+\}\/skills\/\{[^}]+\}$/.test(path) && method === "PATCH") return ["update_skill_details"];
  if (/\/companies\/\{[^}]+\}\/agent-hires$/.test(path) && method === "POST") return ["hire_agent"];
  if (/\/projects$/.test(path)) return method === "GET" ? ["list_projects"] : method === "POST" ? ["create_project"] : [];
  if (/\/project-repositories$/.test(path) && method === "GET") return ["list_project_repositories"];
  if (/\/companies\/\{[^}]+\}\/routines$/.test(path) && method === "GET") return ["list_routines"];
  if (/\/companies\/\{[^}]+\}\/routine-templates$/.test(path)) {
    return method === "GET" ? ["search_routine_templates"] : method === "POST" ? ["create_routine_template"] : [];
  }
  if (/\/companies\/\{[^}]+\}\/routine-templates\/\{[^}]+\}$/.test(path) && method === "GET") return ["get_routine_template"];
  if (/\/issues\/\{[^}]+\}\/routine-template-offers$/.test(path) && method === "POST") return ["recommend_routine_template"];
  if (/\/routines\/\{[^}]+\}$/.test(path) && method === "PATCH") return ["update_routine"];
  if (/\/routines\/\{[^}]+\}\/triggers$/.test(path) && method === "POST") return ["update_routine"];
  if (/\/routines\/\{[^}]+\}\/event-triggers(\/\{[^}]+\})?$/.test(path)) return method === "GET" ? ["list_routines"] : ["update_routine"];
  if (/\/routine-triggers\/\{[^}]+\}$/.test(path) && method === "PATCH") return ["update_routine"];
  if (/\/companies\/\{[^}]+\}\/responsibilities$/.test(path)) return method === "GET" ? ["list_responsibilities"] : method === "POST" ? ["create_responsibility"] : [];
  if (/\/companies\/\{[^}]+\}\/responsibility-areas$/.test(path)) return method === "GET" ? ["list_responsibilities"] : method === "POST" ? ["create_area"] : [];
  if (/\/responsibility-areas\/\{[^}]+\}$/.test(path)) return method === "PATCH" ? ["update_area"] : method === "DELETE" ? ["delete_area"] : [];
  if (/\/responsibilities\/\{[^}]+\}$/.test(path)) {
    return method === "GET" ? ["get_responsibility"] : method === "PATCH" ? ["update_responsibility"] : method === "DELETE" ? ["delete_responsibility"] : [];
  }
  if (/\/responsibilities\/\{[^}]+\}\/coordination$/.test(path) && method === "GET") return ["get_responsibility", "inspect_work_frontier"];
  if (/\/responsibilities\/\{[^}]+\}\/(standards|permissions)$/.test(path)) return method === "GET" ? ["get_responsibility"] : ["update_responsibility"];
  if (/\/responsibilities\/\{[^}]+\}\/databases\/\{[^}]+\}$/.test(path)) return method === "PUT" || method === "POST" ? ["file_under_responsibility"] : method === "DELETE" ? ["remove_from_responsibility"] : [];
  if (/\/responsibilities\/\{[^}]+\}\/(file|links)$/.test(path) && method === "POST") return ["file_under_responsibility"];
  if (/\/responsibilities\/\{[^}]+\}\/(unfile|links\/\{[^}]+\})$/.test(path)) return method === "POST" || method === "DELETE" ? ["remove_from_responsibility"] : [];
  if (/\/responsibility-links\/lookup$/.test(path) && method === "GET") return ["find_responsibilities_for"];
  if (/\/issues\/\{[^}]+\}\/comments$/.test(path)) return method === "GET" ? ["get_task_history"] : ["report_progress"];
  if (/\/issues\/\{[^}]+\}\/documents/.test(path)) return method === "DELETE" ? [] : method === "GET" ? ["list_documents", "read_document", "list_document_revisions"] : ["write_document"];
  if (/\/issues$/.test(path)) return method === "GET" ? ["search_tasks"] : ["create_task"];
  if (/\/issues\/\{[^}]+\}$/.test(path)) return method === "GET" ? ["get_task_context"] : ["reassign_task", "set_dependencies", "finish_task", "block_task", "request_review"];
  if (/\/agents$/.test(path) && method === "GET") return ["list_agents"];
  if (/\/agents\/(me|\{[^}]+\})$/.test(path) && method === "GET") return ["get_agent"];
  if (/\/approvals$/.test(path) && method === "GET") return ["list_approvals"];
  if (/\/approvals\/\{[^}]+\}/.test(path) && method === "GET") return ["get_approval", "get_approval_context"];
  return [];
}

// Descriptions and schemas are documentation, never authorization. Routes remain
// authoritative, including conditional role, company and resource checks.
export function buildRunnerApiCatalog(document: Json = buildOpenApiDocument()): RunnerApiOperation[] {
  function dereference(value: any, seen = new Set<string>()): any {
    if (Array.isArray(value)) return value.map((entry) => dereference(entry, seen));
    if (!value || typeof value !== "object") return value;
    if (typeof value.$ref === "string" && value.$ref.startsWith("#/")) {
      if (seen.has(value.$ref)) return { description: `Recursive schema: ${value.$ref}` };
      const target = value.$ref.slice(2).split("/").reduce((node: any, key: string) => node?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], document);
      if (!target) throw new Error(`Unresolved API schema: ${value.$ref}`);
      return dereference(target, new Set([...seen, value.$ref]));
    }
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, dereference(entry, seen)]));
  }
  const result: RunnerApiOperation[] = [];
  for (const [path, item] of Object.entries<Json>(document.paths)) {
    for (const [verb, operation] of Object.entries<Json>(item)) {
      if (!METHODS.has(verb)) continue;
      const method = verb.toUpperCase();
      const conversationalConfirmation = method === "POST"
        && /^\/api\/issues\/\{[^}]+\}\/interactions\/\{[^}]+\}\/resolve-from-comment$/.test(path);
      const taskTitleUpdate = method === "PUT" && /^\/api\/issues\/\{[^}]+\}\/title$/.test(path);
      // Computes an install plan without saving it, so read-only modes may call it.
      const readOnlyPreview = method === "POST" && path === "/api/companies/{companyId}/teams/catalog/{catalogId}/preview";
      const skillReference = runnerApiReference[`${method} ${path.replace(/\{[^}]+\}/g, "{}")}`];
      const protocol = operation["x-paperclip-transport"] === "protocol" || (operation["x-paperclip-transport"] !== "rest" && (!path.startsWith("/api/") || /\/(oauth|auth|runtime-tools|mcp|ws)(\/|$)/.test(path)
        || /\/(claude-login|login-sessions|start-authorization|finalize-oauth-access)(\/|$)/.test(path)
        || /event-stream|websocket/i.test(JSON.stringify(operation.responses))));
      result.push({
        operationId: `${method} ${path}`, method, path,
        summary: operation.summary ?? `${method} ${path}`,
        description: operation.description ?? "",
        parameters: dereference([...(item.parameters ?? []), ...(operation.parameters ?? [])]),
        ...(operation.requestBody ? { requestBody: dereference(operation.requestBody) } : {}),
        responses: dereference(operation.responses ?? {}),
        authorization: operation["x-paperclip-authorization"] ?? { actor: "board_or_agent" },
        transport: protocol ? "protocol" : "rest",
        callPolicy: protocol ? "protocol" : "rest",
        dedicatedTools: dedicatedTools(method, path),
        dedicatedToolCapabilities: dedicatedTools(method, path).flatMap(name => {
          const descriptor = CAPABILITY_SEMANTIC_TOOL_CATALOG.find(tool => tool.operationId === name);
          return descriptor ? [{ name, description: descriptor.description, supportedParameters: Object.keys((descriptor.inputSchema as Json).properties ?? {}) }] : [];
        }),
        runnerRestrictions: ["Active run and assignment must remain authorized.",
          conversationalConfirmation
            ? "This records an ordinary conversational confirmation under existing resolver permissions. It cannot decide governed approvals or impersonate the user."
            : "The HTTP route enforces the same endpoint, payload, company, resource and approval permissions as agent REST access."],
        dedicatedToolGuidance: dedicatedTools(method, path).includes("hire_agent")
          ? "Prefer hire_agent for native teammate identity and persona fields. It fixes the reportsTo and source task context and inherits the caller's native runtime. Additional API fields use the route's existing agent permissions."
          : "Prefer an available dedicated tool for its supported fields. call_api supports the route's other operations and fields under the same agent permissions.",
        allowedModes: operation["x-paperclip-connection-management"] ? (method === "GET" ? ["standard", "ask", "planning"] : ["standard"])
          : method === "GET" || method === "HEAD" || taskTitleUpdate || readOnlyPreview ? ["standard", "ask", "planning", "skill_test"]
          : conversationalConfirmation ? ["standard", "planning", "skill_test"] : ["standard", "skill_test"],
        ...(skillReference ? { skillReference } : {}),
      });
    }
  }
  for (const [path, summary, actor] of [
    ["/api/companies/{companyId}/events/ws", "Live company events WebSocket; use the existing event client", "board_or_agent"],
    ["/api/runner/v1/connect/{runId}", "Authenticated runner PRP WebSocket; runner-owned transport", "runner"],
    ["/api/environment-custom-image-setup-sessions/{sessionId}/terminal/ws", "Image setup terminal WebSocket; use the existing terminal client", "board"],
  ]) {
    if (result.some(operation => operation.path === path)) continue;
    result.push({ operationId: `GET ${path}`, method: "GET", path, summary,
      description: "WebSocket upgrade. Not callable through call_api.",
      parameters: [...path.matchAll(/\{([^}]+)\}/g)].map(match => ({ in: "path", name: match[1], required: true, schema: { type: "string" } })),
      responses: { "101": { description: "Switching Protocols" } }, authorization: { actor },
      transport: "protocol", callPolicy: "protocol", dedicatedTools: [], dedicatedToolGuidance: "Use the existing protocol client.", allowedModes: [],
    });
  }
  return result.sort((a, b) => a.operationId.localeCompare(b.operationId));
}

let cached: RunnerApiOperation[] | undefined;
let cachedDigest: string | undefined;
export function runnerApiCatalog(): RunnerApiOperation[] { return cached ??= buildRunnerApiCatalog(); }
export function runnerApiOperation(id: string): RunnerApiOperation {
  const operation = runnerApiCatalog().find((entry) => entry.operationId === id);
  if (!operation) throw notFound("Unknown API operation; use search_api to discover its exact operationId");
  return operation;
}

/**
 * Catalog text names company pages as /<prefix>/...; a model can copy that
 * placeholder verbatim into a link. When the caller's company prefix is known,
 * hand back real paths. Returns a copy; the shared catalog is never mutated.
 */
export function withCompanyPagePaths<T>(value: T, prefix: string | null | undefined): T {
  if (!prefix || !/^[A-Za-z0-9]+$/.test(prefix)) return value;
  return JSON.parse(JSON.stringify(value).replaceAll("/<prefix>/", `/${prefix}/`)) as T;
}

export const runnerApiSearchSchema = z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(10).default(5), cursor: z.string().max(200).optional() }).strict();
export function searchRunnerApi(value: unknown) {
  const parsed = runnerApiSearchSchema.safeParse(value);
  if (!parsed.success) throw badRequest("Invalid API search query or limit");
  const input = parsed.data;
  const { query, limit } = input;
  const catalog = runnerApiCatalog();
  cachedDigest ??= createHash("sha256").update(JSON.stringify(catalog)).digest("hex");
  const fingerprint = createHash("sha256").update(cachedDigest).update(query).digest("hex").slice(0, 16);
  let offset = 0;
  if (input.cursor) {
    const match = /^([a-f0-9]{16}):(\d+)$/.exec(input.cursor);
    if (!match || match[1] !== fingerprint) throw badRequest("Search cursor belongs to a different query or catalog");
    offset = Number(match[2]);
    if (!Number.isSafeInteger(offset)) throw badRequest("Invalid search cursor");
  }
  const exact = catalog.find((entry) => entry.operationId.toLowerCase() === query.trim().toLowerCase());
  const terms = [...new Set(words(query))];
  const matches = exact ? [exact] : catalog.map((entry) => {
    const title = new Set(words(`${entry.method} ${entry.path} ${entry.summary}`));
    const description = new Set(words(`${entry.description} ${entry.skillReference?.description ?? ""} ${entry.skillReference?.section ?? ""}`));
    return { entry, score: terms.reduce((sum, word) => sum + (title.has(word) ? 5 : description.has(word) ? 1 : 0), 0) };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || a.entry.operationId.localeCompare(b.entry.operationId)).map(({ entry }) => entry);
  const results = matches.slice(offset, offset + limit);
  return {
    results, total: matches.length,
    nextCursor: offset + limit < matches.length ? `${fingerprint}:${offset + limit}` : null,
    guidance: "Prefer an available dedicated tool when it supports the required operation and parameters. API permissions still apply. Protocol endpoints require their existing clients. Ask and Plan permit reads and active-task title updates; Plan also permits conversational confirmation recording. Check each operation's allowedModes.",
  };
}
