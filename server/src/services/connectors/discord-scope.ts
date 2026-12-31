export type Scope = {companyId:string; agentId:string; issueId:string; runId:string; endpointId:string; principalId:string; guildId:string; botId:string};
import { boundRunIssueIdSql } from "../run-task-binding.js";
import {
  type Db, chatEndpointResources, chatEndpoints, chatExternalPrincipals,
  chatIdentityLinks, chatMessageLinks, companyMemberships, heartbeatRuns,
  issueComments, issues, runIdentityContexts, toolConnections,
} from "@paperclipai/db";
import { and, eq, isNull, ne, notExists, or, sql } from "drizzle-orm";

type Binding = Pick<Scope,"companyId"|"agentId"|"issueId"|"runId"|"endpointId"> & {
  identityContextId: string;
};

// Narrow ordinary-run path. Accept only direct board instructions. Inbound
// and inherited messages need the chat service's separate source admission.
// This check never resolves credentials or substitutes the connection owner.
export async function directDiscordScope(db: Db, b: Binding, channelId: string): Promise<Scope> {
  const rows = await discordScopeRows(db, b, [{endpointId:b.endpointId, channelId}]).limit(2);
  const row = rows[0];
  if (rows.length !== 1 || !row?.botId || !row.guildId)
    throw new Error("An active Discord endpoint, enabled channel and linked direct requester are required");
  return {companyId:b.companyId,agentId:b.agentId,endpointId:b.endpointId,
    issueId:b.issueId,runId:b.runId,principalId:row.principalId,botId:row.botId,guildId:row.guildId};
}

// Discovery supplies one channel per endpoint. Preserve the single-link check
// independently for each endpoint, including when multiple links match.
export async function discoverDiscordScopes(db: Db, b: Omit<Binding,"endpointId">,
  targets: {endpointId:string; channelId:string}[]) {
  const allowed = new Set<string>();
  if (!targets.length) return allowed;
  const seen = new Set<string>();
  for (const row of await discordScopeRows(db, b, targets)) {
    if (seen.has(row.endpointId)) allowed.delete(row.endpointId);
    else if (row.botId && row.guildId) allowed.add(row.endpointId);
    seen.add(row.endpointId);
  }
  return allowed;
}

function discordScopeRows(db: Db, b: Omit<Binding,"endpointId">,
  targets: {endpointId:string; channelId:string}[]) {
  const e = chatEndpoints, r = chatEndpointResources, l = chatIdentityLinks;
  const p = chatExternalPrincipals, m = companyMemberships, run = heartbeatRuns;
  const ctx = runIdentityContexts, c = issueComments;
  const pending = db.select({one:sql`1`}).from(ctx)
    .where(and(eq(ctx.runId,b.runId),eq(ctx.status,"pending")));
  const external = db.select({one:sql`1`}).from(chatMessageLinks)
    .where(and(eq(chatMessageLinks.companyId,b.companyId),
      eq(chatMessageLinks.commentId,c.id),eq(chatMessageLinks.direction,"inbound")));
  return db.select({
    endpointId: e.id,
    principalId: p.id, guildId:e.providerAccountId, botId:e.botExternalId,
  }).from(e)
    .innerJoin(toolConnections,and(eq(toolConnections.companyId,e.companyId),
      eq(toolConnections.id,e.connectionId),eq(toolConnections.enabled,true),
      eq(toolConnections.status,"active"),eq(toolConnections.connectionPurpose,"channel"),
      eq(toolConnections.transport,"chat_sdk")))
    .innerJoin(r,and(eq(r.companyId,e.companyId),eq(r.endpointId,e.id),
      eq(r.type,"channel"),
      eq(r.availability,"available"),eq(r.enabled,true)))
    .innerJoin(issues,and(eq(issues.companyId,e.companyId),eq(issues.id,b.issueId),
      eq(issues.assigneeAgentId,b.agentId),eq(issues.executionRunId,b.runId),
      eq(issues.status,"in_progress")))
    .innerJoin(run,and(eq(run.companyId,e.companyId),eq(run.id,b.runId),
      eq(run.agentId,b.agentId),eq(run.status,"running"),eq(boundRunIssueIdSql(),b.issueId),
      eq(run.activeIdentityContextId,b.identityContextId)))
    .innerJoin(ctx,and(eq(ctx.id,run.activeIdentityContextId),eq(ctx.runId,run.id),
      eq(ctx.companyId,e.companyId),eq(ctx.status,"accepted"),
      eq(ctx.responsibleUserId,run.responsibleUserId),
      // Direct instructions are children of dispatch. Require the current
      // message itself and never look up an instruction from an ancestor.
      eq(ctx.cause,"instruction"),eq(ctx.correlationId,sql`'message:' || ${ctx.messageId}::text`)))
    .innerJoin(c,and(eq(c.id,ctx.messageId),eq(c.issueId,issues.id),
      eq(c.companyId,e.companyId),isNull(c.deletedAt),eq(c.authorType,"user"),
      eq(c.authorUserId,run.responsibleUserId)))
    .innerJoin(m,and(eq(m.companyId,e.companyId),eq(m.principalType,"user"),
      eq(m.principalId,run.responsibleUserId),eq(m.status,"active"),ne(m.membershipRole,"viewer")))
    .innerJoin(l,and(eq(l.companyId,e.companyId),eq(l.endpointId,e.id),
      eq(l.status,"linked"),isNull(l.revokedAt),eq(l.paperclipUserId,run.responsibleUserId)))
    .innerJoin(p,and(eq(p.id,l.principalId),eq(p.companyId,e.companyId),
      eq(p.provider,"discord"),eq(p.providerAccountId,e.providerAccountId),eq(p.isBot,false)))
    .where(and(or(...targets.map(t => and(eq(e.id,t.endpointId),eq(r.providerResourceId,t.channelId)))),eq(e.companyId,b.companyId),eq(e.provider,"discord"),
      eq(e.assignedAgentId,b.agentId),eq(e.status,"active"),notExists(pending),notExists(external)));
}
