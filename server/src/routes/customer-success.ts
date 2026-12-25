import { and, eq } from "drizzle-orm";
import { Router, type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  canonicalJson,
  inspectionReadPath,
  parseInspectionQuery,
  INSPECTION_EXTENDED_READ_PATH,
  INSPECTION_READ_PATH,
  INSPECTION_SEARCH_READ_PATH,
  type InspectionQuery,
} from "@paperclipai/shared";
import type { StorageService } from "../storage/types.js";
import { agentRunWritesRevoked } from "../agent-run-cancellation.js";
import { readCustomerSuccessResource, type CustomerSuccessInspectionOptions } from "../services/customer-success-inspection.js";
import {
  createInspectionAuthorityPluginClient,
  extractInspectionRequestHeaders,
  InspectionResponseTooLargeError,
  resolveInspectionAuthorityCandidates,
  selectInspectionAuthorityPluginForCompany,
} from "../services/inspection-authority-plugin.js";
import { logger } from "../middleware/logger.js";
import { forbidden, HttpError, unauthorized, unprocessable } from "../errors.js";

export interface RunLivenessQuestion {
  companyId: string;
  agentId: string;
  runId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseRunLivenessBody(value: unknown): RunLivenessQuestion | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 3 || keys[0] !== "agentId" || keys[1] !== "companyId" || keys[2] !== "runId") {
    return null;
  }
  const companyId = record.companyId;
  const agentId = record.agentId;
  const runId = record.runId;
  if (
    typeof companyId !== "string" || !UUID.test(companyId) ||
    typeof agentId !== "string" || !UUID.test(agentId) ||
    typeof runId !== "string" || !UUID.test(runId)
  ) {
    return null;
  }
  return { companyId, agentId, runId };
}

function isActiveAgentRun(
  agent: { status: string } | undefined,
  run: (typeof heartbeatRuns.$inferSelect) | undefined,
): run is typeof heartbeatRuns.$inferSelect {
  return Boolean(
    agent &&
      ["idle", "running", "active"].includes(agent.status) &&
      run &&
      run.status === "running" &&
      !run.finishedAt &&
      !agentRunWritesRevoked(run),
  );
}

/**
 * Read-only run liveness check for inspection authority: determines whether
 * one run of one agent in one company is active right now without creating
 * any actor, session, activity, or key state.
 */
async function checkInspectionRunLiveness(
  db: Db,
  question: RunLivenessQuestion,
): Promise<boolean> {
  return db.transaction(
    async (tx) => {
      const [agent] = await tx
        .select({ status: agents.status })
        .from(agents)
        .where(and(eq(agents.id, question.agentId), eq(agents.companyId, question.companyId)));
      const [run] = await tx
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, question.runId),
            eq(heartbeatRuns.agentId, question.agentId),
            eq(heartbeatRuns.companyId, question.companyId),
          ),
        );
      return isActiveAgentRun(agent, run);
    },
    { accessMode: "read only" },
  );
}

export const MAX_INSPECTION_RESPONSE_BYTES = 2 * 1024 * 1024;

export function fitInspectionResponse(
  result: unknown,
  operation: InspectionQuery["operation"],
  offset: number,
  maxBytes = MAX_INSPECTION_RESPONSE_BYTES,
): string | null {
  const body = JSON.stringify(result);
  if (Buffer.byteLength(body) <= maxBytes) return body;
  if (operation !== "list") return null;
  const page = result as { items?: unknown; nextOffset?: unknown } | null;
  if (!page || !Array.isArray(page.items) || page.items.length < 2) return null;
  const items = page.items;
  let low = 0;
  let high = items.length - 1;
  let fitted: string | null = null;
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    const candidate = JSON.stringify({ ...page, items: items.slice(0, count), nextOffset: offset + count });
    if (Buffer.byteLength(candidate) <= maxBytes) {
      low = count;
      fitted = candidate;
    } else {
      high = count - 1;
    }
  }
  return fitted;
}

/**
 * Mounted before actor middleware: none of these reads creates tenant state.
 * Authorization is delegated exclusively to an operator-trusted plugin
 * declaring `"inspection.authority.provide"`; requests fail closed when no
 * authority plugin is active, enabled, or available.
 */
export function customerSuccessRoutes(db: Db, storage: StorageService, options: CustomerSuccessInspectionOptions = {}) {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // `/read` serves the original query features; `/read-v2` also serves
  // count, order and view; `/read-v3` also serves `runs.search` and stack-wide
  // counts. Callers pick the path from the query, so an older instance without
  // the path answers 404 and fails closed.
  const read = async (req: ExpressRequest, res: ExpressResponse) => {
    const pluginCandidates = await resolveInspectionAuthorityCandidates(db, {
      method: "authorizeInspectionRead",
      workerManager: options.pluginWorkerManager,
      env: options.inspectionAuthorityEnv,
    });
    if (pluginCandidates.status === "unavailable") {
      logger.warn(
        {
          pluginKey: pluginCandidates.pluginKey,
          requestPath: req.path,
          allowed: false,
          code: "PLUGIN_UNAVAILABLE",
        },
        "Inspection read denied: authority plugin unavailable",
      );
      throw new HttpError(503, "Inspection authority is unavailable");
    }
    if (pluginCandidates.status === "excluded") {
      logger.warn(
        {
          pluginKey: pluginCandidates.pluginKey,
          requestPath: req.path,
          allowed: false,
          code: "PLUGIN_DISABLED",
        },
        "Inspection read denied: authority plugin disabled",
      );
      throw forbidden("Inspection is disabled");
    }
    if (pluginCandidates.status !== "candidates") {
      throw forbidden("Inspection is disabled");
    }

    if (req.headers.authorization || req.headers.cookie)
      throw forbidden("Only an inspection permit is accepted");
    let query: InspectionQuery;
    try {
      query = parseInspectionQuery(req.body);
    } catch {
      throw unprocessable("Invalid inspection query");
    }
    const requiredPath = inspectionReadPath(query);
    if (req.path === INSPECTION_READ_PATH && requiredPath !== INSPECTION_READ_PATH)
      throw forbidden("This inspection query needs the extended read path");
    if (req.path === INSPECTION_EXTENDED_READ_PATH && requiredPath === INSPECTION_SEARCH_READ_PATH)
      throw forbidden("This inspection query needs the search read path");

    const selection = await selectInspectionAuthorityPluginForCompany(
      db,
      pluginCandidates.candidates,
      pluginCandidates.workerManager,
      { companyId: query.companyId, env: options.inspectionAuthorityEnv },
    );
    if (selection.status !== "authorized") {
      logger.warn(
        {
          pluginKey: selection.pluginKey,
          requestPath: req.path,
          operation: query.operation,
          ...(query.resource ? { resource: query.resource } : {}),
          ...(query.companyId ? { companyId: query.companyId } : {}),
          allowed: false,
          code: "COMPANY_SCOPE_EXCLUDED",
        },
        "Inspection read denied: authority plugin excluded for scope",
      );
      throw forbidden("Inspection is disabled for this scope");
    }

    const headers = extractInspectionRequestHeaders(req.headers);
    if (!headers) {
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: query.operation,
          ...(query.resource ? { resource: query.resource } : {}),
          ...(query.companyId ? { companyId: query.companyId } : {}),
          allowed: false,
          code: "INVALID_HEADERS",
        },
        "Inspection read denied: request headers exceeded bounds",
      );
      throw forbidden("Invalid inspection permit");
    }

    const client = createInspectionAuthorityPluginClient(selection.plugin, {
      timeoutMs: options.inspectionAuthorityTimeoutMs,
    });
    let decision;
    try {
      decision = await client.authorizeRead({
        requestPath: req.path,
        query,
        canonicalQuery: canonicalJson(query),
        headers,
      });
    } catch {
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: query.operation,
          ...(query.resource ? { resource: query.resource } : {}),
          ...(query.companyId ? { companyId: query.companyId } : {}),
          allowed: false,
          code: "AUTHORIZATION_ERROR",
        },
        "Inspection read denied: authority plugin failed",
      );
      throw forbidden("Inspection authorization is unavailable");
    }

    if (!decision.allowed) {
      const statusCode = decision.statusCode === 401 ? 401 : 403;
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: query.operation,
          ...(query.resource ? { resource: query.resource } : {}),
          ...(query.companyId ? { companyId: query.companyId } : {}),
          allowed: false,
          statusCode,
          ...(decision.code ? { code: decision.code } : {}),
          ...(decision.audit ? { audit: decision.audit } : {}),
        },
        "Inspection read denied by authority plugin",
      );
      const message = decision.reason ?? "Invalid inspection permit";
      throw statusCode === 401 ? unauthorized(message) : forbidden(message);
    }

    if (
      decision.scopedCompanyId !== undefined &&
      decision.scopedCompanyId !== null &&
      query.companyId !== decision.scopedCompanyId
    ) {
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: query.operation,
          ...(query.resource ? { resource: query.resource } : {}),
          ...(query.companyId ? { companyId: query.companyId } : {}),
          scopedCompanyId: decision.scopedCompanyId,
          allowed: false,
          code: "COMPANY_SCOPE_MISMATCH",
          ...(decision.audit ? { audit: decision.audit } : {}),
        },
        "Inspection read denied: query company does not match authorized scope",
      );
      throw forbidden("Inspection query does not match authorized company scope");
    }

    logger.info(
      {
        pluginId: selection.plugin.pluginId,
        pluginKey: selection.plugin.pluginKey,
        requestPath: req.path,
        operation: query.operation,
        ...(query.resource ? { resource: query.resource } : {}),
        ...(query.companyId ? { companyId: query.companyId } : {}),
        allowed: true,
        ...(decision.audit ? { audit: decision.audit } : {}),
      },
      "Inspection read authorized by plugin",
    );

    const result = await readCustomerSuccessResource(db, storage, query, options);
    const maxBytes = decision.maxResponseBytes ?? MAX_INSPECTION_RESPONSE_BYTES;
    const body = fitInspectionResponse(result, query.operation, query.offset ?? 0, maxBytes);
    if (body === null)
      throw unprocessable("Inspection response is too large; use pagination or a byte range");

    if (client.supportsFormatResponse) {
      try {
        const formatted = await client.formatResponse(
          {
            requestPath: req.path,
            query,
            result: JSON.parse(body),
            maxResponseBytes: maxBytes,
            ...(decision.audit ? { audit: decision.audit } : {}),
          },
          maxBytes,
        );
        if (formatted) {
          res.type(formatted.contentType).send(formatted.serialized);
          return;
        }
      } catch (err) {
        if (err instanceof InspectionResponseTooLargeError) {
          throw unprocessable("Inspection response is too large; use pagination or a byte range");
        }
        logger.warn(
          {
            pluginId: selection.plugin.pluginId,
            pluginKey: selection.plugin.pluginKey,
            requestPath: req.path,
            operation: query.operation,
            ...(query.companyId ? { companyId: query.companyId } : {}),
            code: "FORMAT_ERROR",
          },
          "Inspection response formatting failed",
        );
        throw new HttpError(502, "Inspection response formatter failed");
      }
    }

    res.type("application/json").send(body);
  };
  router.post("/read", read);
  router.post("/read-v2", read);
  router.post("/read-v3", read);
  // Run liveness check authorized strictly by an operator-trusted
  // `inspection.authority.provide` plugin; no agent credential, identity key,
  // actor, session, or activity is involved.
  router.post("/run-liveness", async (req, res) => {
    const pluginCandidates = await resolveInspectionAuthorityCandidates(db, {
      method: "authorizeInspectionLiveness",
      workerManager: options.pluginWorkerManager,
      env: options.inspectionAuthorityEnv,
    });
    if (pluginCandidates.status === "unavailable") {
      logger.warn(
        {
          pluginKey: pluginCandidates.pluginKey,
          requestPath: req.path,
          operation: "run.liveness",
          allowed: false,
          code: "PLUGIN_UNAVAILABLE",
        },
        "Inspection run-liveness denied: authority plugin unavailable",
      );
      throw new HttpError(503, "Run authority is unavailable");
    }
    if (pluginCandidates.status === "excluded") {
      logger.warn(
        {
          pluginKey: pluginCandidates.pluginKey,
          requestPath: req.path,
          operation: "run.liveness",
          allowed: false,
          code: "PLUGIN_DISABLED",
        },
        "Inspection run-liveness denied: authority plugin disabled",
      );
      throw forbidden("Run authority is disabled");
    }
    if (pluginCandidates.status !== "candidates") {
      throw forbidden("Run authority is disabled");
    }

    if (req.headers.authorization || req.headers.cookie)
      throw forbidden("Only a run liveness question is accepted");
    const question = parseRunLivenessBody(req.body);
    if (!question)
      throw forbidden("Run liveness parameters are invalid");

    const selection = await selectInspectionAuthorityPluginForCompany(
      db,
      pluginCandidates.candidates,
      pluginCandidates.workerManager,
      { companyId: question.companyId, env: options.inspectionAuthorityEnv },
    );
    if (selection.status !== "authorized") {
      logger.warn(
        {
          pluginKey: selection.pluginKey,
          requestPath: req.path,
          operation: "run.liveness",
          companyId: question.companyId,
          allowed: false,
          code: "COMPANY_SCOPE_EXCLUDED",
        },
        "Inspection run-liveness denied: authority plugin excluded for company",
      );
      throw forbidden("Run authority is disabled for this company");
    }

    const headers = extractInspectionRequestHeaders(req.headers);
    if (!headers) {
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: "run.liveness",
          companyId: question.companyId,
          allowed: false,
          code: "INVALID_HEADERS",
        },
        "Inspection run-liveness denied: request headers exceeded bounds",
      );
      throw forbidden("Invalid run liveness question");
    }

    const client = createInspectionAuthorityPluginClient(selection.plugin, {
      timeoutMs: options.inspectionAuthorityTimeoutMs,
    });
    let decision;
    try {
      decision = await client.authorizeLiveness({
        requestPath: req.path,
        target: question,
        canonicalTarget: canonicalJson(question),
        headers,
      });
    } catch {
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: "run.liveness",
          companyId: question.companyId,
          allowed: false,
          code: "AUTHORIZATION_ERROR",
        },
        "Inspection run-liveness denied: authority plugin failed",
      );
      throw forbidden("Run liveness authorization is unavailable");
    }

    if (!decision.allowed) {
      const statusCode = decision.statusCode === 401 ? 401 : 403;
      logger.warn(
        {
          pluginId: selection.plugin.pluginId,
          pluginKey: selection.plugin.pluginKey,
          requestPath: req.path,
          operation: "run.liveness",
          companyId: question.companyId,
          allowed: false,
          statusCode,
          ...(decision.code ? { code: decision.code } : {}),
          ...(decision.audit ? { audit: decision.audit } : {}),
        },
        "Inspection run-liveness denied by authority plugin",
      );
      const message = decision.reason ?? "Invalid run liveness question";
      throw statusCode === 401 ? unauthorized(message) : forbidden(message);
    }

    logger.info(
      {
        pluginId: selection.plugin.pluginId,
        pluginKey: selection.plugin.pluginKey,
        requestPath: req.path,
        operation: "run.liveness",
        companyId: question.companyId,
        allowed: true,
        ...(decision.audit ? { audit: decision.audit } : {}),
      },
      "Inspection run-liveness authorized by plugin",
    );
    res.json({ version: 1, ...question, active: await checkInspectionRunLiveness(db, question) });
  });
  // Unknown methods/paths terminate here rather than entering normal auth.
  router.use((_req, res) => {
    res.status(404).json({ error: "Unsupported inspection endpoint" });
  });
  return router;
}
