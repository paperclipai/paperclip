import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { type Db, teamMembers, teams, toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections } from "@paperclipai/db";
import { githubBotToolsForSession } from "./chat-github-tools.js";
import { hashToolValue } from "./tool-content-guards.js";
import { discoveryCodec, maxCursorLength, readRunToolReference, runToolReference } from "./run-tool-reference.js";
import type { RunToolBinding, ToolGatewayDescriptor, ToolGatewaySession } from "./tool-gateway.js";

const scanLimit = 20;
const cursorTtlMs = 15 * 60_000;
const maxPageBytes = 640 * 1024;
const paginationGuidance = "More candidates remain. If you haven't found the action you need, repeat the same query with nextCursor as cursor, or refine your search.";

interface Position {
  toolName: string;
  connectionId: string;
  id: string;
}

export interface RunSearchInput extends RunToolBinding {
  sessionToken: string;
  directToolRefs?: ReadonlyMap<string, string>;
  query: string;
  cursor?: string;
  limit?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

type Result = {
  name: string;
  description: string;
  ref: string;
  inputSchema?: Record<string, unknown>;
  inputSchemaRef?: string;
};

function pageResponse(tools: Result[], nextCursor: string | null) {
  return nextCursor ? { tools, nextCursor, guidance: paginationGuidance } : { tools, nextCursor };
}

export function runInstallFilter(binding: RunToolBinding) {
  return sql`${toolCatalogEntries.connectionId} = any(array(
    select ${toolConnectionInstalls.connectionId} from ${toolConnectionInstalls}
    join ${toolConnections} on ${toolConnections.id} = ${toolConnectionInstalls.connectionId}
      and ${toolConnections.companyId} = ${toolConnectionInstalls.companyId}
    where ${toolConnectionInstalls.companyId} = ${binding.companyId}
      and ${toolConnections.status} = 'active' and ${toolConnections.enabled}
      and ((${toolConnectionInstalls.targetType} = 'agent' and ${toolConnectionInstalls.targetId} = ${binding.agentId})
        or (${toolConnectionInstalls.targetType} = 'company' and ${toolConnectionInstalls.targetId} = ${binding.companyId})
        or (${toolConnectionInstalls.targetType} = 'team' and exists (
          select 1 from ${teamMembers} tm
          inner join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
          where tm.company_id = ${toolConnectionInstalls.companyId}
            and tm.subject_type = 'agent'
            and tm.subject_id = ${binding.agentId}
            and tm.team_id = (case when (${toolConnectionInstalls.targetId}) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${toolConnectionInstalls.targetId})::uuid else null end)
            and t.archived_at is null
        )))
  ))`;
}

export function orderedRunCandidates(db: Db, binding: RunToolBinding, terms: string[], after?: Position, exact?: SQL) {
  const entry = toolCatalogEntries;
  const text = sql`lower(concat_ws(' ', ${toolApplications.applicationKey}, ${toolApplications.name},
    ${toolConnections.name}, ${entry.toolName}, ${entry.name}, ${entry.title}, ${entry.description}))`;
  const matches = terms.length ? sql`exists (
    select 1 from ${toolConnections}
    join ${toolApplications} on ${toolApplications.id} = ${toolConnections.applicationId}
      and ${toolApplications.companyId} = ${toolConnections.companyId}
    where ${toolConnections.id} = ${entry.connectionId} and ${toolConnections.companyId} = ${entry.companyId}
      and ${and(...terms.map(term => sql`strpos(${text}, ${term}) > 0`))}
    offset 0
  )` : undefined;
  return db.select({ toolName: entry.toolName, connectionId: entry.connectionId, id: entry.id })
    .from(entry)
    .where(and(
      eq(entry.companyId, binding.companyId), eq(entry.entryKind, "tool"),
      sql`${entry.status} = 'active'`, isNull(entry.quarantinedAt),
      runInstallFilter(binding), exact,
      after && sql`(${entry.toolName}, ${entry.connectionId}, ${entry.id}) >
        (${after.toolName}, ${after.connectionId}::uuid, ${after.id}::uuid)`,
      matches,
    ))
    .orderBy(asc(entry.toolName), asc(entry.connectionId), asc(entry.id))
    .limit(scanLimit + 1);
}

export async function searchRunPage(
  db: Db, session: ToolGatewaySession, secret: string, input: RunSearchInput,
  exactFilter: (query: string) => SQL | undefined,
  resolve: (ids: string[]) => Promise<ToolGatewayDescriptor[]>,
  listPlugins: () => Promise<ToolGatewayDescriptor[]>,
) {
  input.signal?.throwIfAborted();
  const limit = input.limit ?? 5;
  const maxBytes = input.maxBytes ?? maxPageBytes;
  if (typeof input.query !== "string" || input.query.length > 200 || input.query.includes("\0") ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 20 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 4096 || maxBytes > maxPageBytes) {
    return { error: "run_search_arguments_invalid" } as const;
  }
  const query = input.query.trim();
  // Match the gateway suffix (pull-request-read) and upstream name (pull_request_read)
  // with the same terms as a word search. Keep separator-only input distinct from browsing.
  const words = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  const terms = query && !words.length ? [query] : [...new Set(words)].sort();
  const cursorCodec = discoveryCodec(secret, session, "cursor");
  const refCodec = discoveryCodec(secret, session, "operation");
  const directRef = input.directToolRefs?.get(query);
  const direct = directRef ? readRunToolReference(refCodec, directRef) : null;
  const exact = direct?.catalogEntryId ? eq(toolCatalogEntries.id, direct.catalogEntryId) : exactFilter(query);
  const queryHash = hashToolValue(exact ? query : terms);
  type SearchPosition = Position | { pluginName: string };
  let after: SearchPosition | undefined;
  if (input.cursor !== undefined) {
    const value = cursorCodec.open(input.cursor) as { query: string; expires: number; position: SearchPosition } | null;
    if (!value || value.query !== queryHash || value.expires <= Date.now() || !value.position) {
      return { error: "run_search_cursor_invalid" } as const;
    }
    after = value.position;
  }

  if (!after && !direct) await githubBotToolsForSession(db, session, undefined, "prepare_companions");
  const pluginAfter = after && "pluginName" in after ? after.pluginName : undefined;
  const connections = after && "pluginName" in after ? [] : await orderedRunCandidates(db, input, exact ? [] : terms, after, exact);
  const rows: SearchPosition[] = [...connections];
  const plugins = new Map<string, ToolGatewayDescriptor>();
  if (!direct && connections.length <= scanLimit) {
    for (const tool of await listPlugins()) {
      if (pluginAfter !== undefined && tool.name <= pluginAfter) continue;
      const text = [tool.name, tool.displayName, tool.description].join(" ").toLowerCase();
      if (exact ? tool.name === query : terms.every(term => text.includes(term))) plugins.set(tool.name, tool);
    }
    for (const pluginName of [...plugins.keys()].sort().slice(0, scanLimit + 1 - rows.length)) rows.push({ pluginName });
  }
  const batch = rows.slice(0, scanLimit);
  const resolved = await resolve(connections.slice(0, scanLimit).map(row => row.id));
  const byId = new Map(resolved.map(tool => [tool.catalogEntryId, tool]));
  const tools: Result[] = [];
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  let bodyBytes = 0;
  let nextCursor: string | null = null;
  for (const [index, position] of batch.entries()) {
    input.signal?.throwIfAborted();
    const cursor = index + 1 < rows.length
      ? cursorCodec.seal({ query: queryHash, position, expires: Date.now() + cursorTtlMs })
      : null;
    const envelope = bytes(pageResponse([], cursor));
    if ((cursor && cursor.length > maxCursorLength) || bodyBytes + envelope > maxBytes) {
      if (!nextCursor) return { error: "run_search_page_too_small" } as const;
      break;
    }
    const tool = "pluginName" in position ? plugins.get(position.pluginName) : byId.get(position.id);
    if (tool && (!exact || direct || tool.name === query)) {
      const ref = runToolReference(refCodec, tool);
      const result: Result = { name: direct ? query : tool.name, description: tool.description, ref, inputSchema: tool.parametersSchema };
      if (bytes(result) + envelope > maxBytes) {
        delete result.inputSchema;
        result.inputSchemaRef = ref;
        if (bytes(result) + envelope > maxBytes) result.description = tool.description.slice(0, 256);
      }
      const size = bytes(result) + (tools.length ? 1 : 0);
      if (bodyBytes + size + envelope > maxBytes) {
        if (!nextCursor) return { error: "run_search_page_too_small" } as const;
        break;
      }
      tools.push(result);
      bodyBytes += size;
    }
    nextCursor = cursor;
    if (tools.length === limit) break;
  }
  return { page: pageResponse(tools, nextCursor), scanned: batch.length };
}
