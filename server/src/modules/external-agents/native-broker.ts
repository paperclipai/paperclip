import { externalChatRetryIsCurrent, EXTERNAL_CHAT_RETRY_CHANGED } from "./chat-preparation-retry.js";
import { collectedDuetRuns } from "./duet-pickup.js";
import { duetCanReadRun } from "./duet-authority.js";
import { assignmentStopFieldsSql, assignmentStopRequested } from "./dot-assignment-fencing.js";
import { observeDuetReceipt } from "./duet-receipt-access.js";
import { publishLiveEvent } from "../../services/live-events.js";
import { createReceiptSignals } from "./receipt-signals.js";
import { grokIntakeOfferSignals } from "./grok-intake-offer-wait.js";
import { recordMuseHandoff } from "../../services/muse-handoff-timing.js";
import { publishDatabaseWorkSettled, subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { budgetServiceInTransaction } from "../../services/budgets.js";
import { notifyExternalAgentSettlement } from "./muse-terminal-settlement.js";
import { permitsMuseOfferAction, publishMuseOfferChange, recordMuseOfferDelivery, type MuseOfferAction } from "./muse-offer-delivery.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sql, and, eq, isNull, gt, inArray } from "drizzle-orm";
import { agents, companies, issues, authUsers, companyMemberships, heartbeatRuns, nativeRunFinalizations, mcpOauthGrants,
  dotAgentBindings, dotRunnerOperations, grokBotRoutines, mcpEventSubscriptions, museAgentBindings, museRunnerOperations, externalAgentHolds, type Db } from "@paperclipai/db";
import { issueReadSqlCondition } from "../../services/authorization.js";
import { getNativeReviewAssignment, readNativeReviewAssignmentContext } from "../../services/native-runtime/native-review-participant.js";
import { conflict, forbidden } from "../../errors.js";
import { ConfigurationIncompleteFailure } from "../../services/configuration-incomplete.js";
import { dotSubscriptionExpiredConfiguration, dotSubscriptionScope } from "./dot-subscription.js";
import { externalOperationDigest, digestPaperclipSemanticContent, parsePaperclipQuestionSet, type ExternalProviderOperation, type ExternalProviderPort, type DotBindingSnapshot } from "../../vendor/paperclip-runner/index.js";
import { consumeDotHistoryReceipt } from "../../services/dot-assignment-follow-up.js";
import { grokRoutineService, isGrokProactiveRequest, lockGrokRoutineAcceptance } from "../../services/grok-bot/routine.js";
import { authorizeExternalBotOperator, authorizeGrokExecution } from "../../services/external-bot-authority.js";
import { inspectMuseConnectionCredential } from "../../services/muse-identity.js";
import { acknowledgeMuseFeedback, consumeMuseHistoryReceipt, MUSE_FEEDBACK_REQUIRED, publishDeferredMuseChatFeedback, unreadMuseFeedback } from "../../services/muse-assignment-follow-up.js";
import { MUSE_TASK_ACCESS_CLIENT_VERSION, type MuseCommand } from "@paperclipai/shared";
import { withExternalAdmissionGuard, withExternalExecutionAdmission as withExecutionAdmission, type ExternalAdmissionTransaction } from "./admission.js";

// A closed pair of stores maps existing provider journals. There is no new
// universal assignment table, copied Dot state, or generic write-set API.
const STORES = {
  openai_dot: {binding:"dot_agent_bindings",assignment:"dot_runner_assignments",operation:"dot_runner_operations",mailbox:"dot_mailbox_items",replay:["reserved","admitted"],completed:"completed",pending:"admitted",acceptedAt:"accepted_at"},
  muse: {binding:"muse_agent_bindings",assignment:"muse_runner_assignments",operation:"muse_runner_operations",mailbox:"muse_mailbox_items",replay:["reserved"],completed:"settled",pending:"pending",acceptedAt:"native_accepted_at"},
} as const;
const MUSE_FEEDBACK_MESSAGE = "Read and apply each current correction before proposing completion.";
type Provider=keyof typeof STORES;
type Database=Db|ExternalAdmissionTransaction;
export const CONNECTED_RECEIPT_WAIT_MS = 12_000;
export type NativeOperationOptions = {
  deadline?: number;
  waitForConnectedDotReply?: boolean;
  beforeReserve?: (tx: ExternalAdmissionTransaction) => Promise<void>;
};
interface Binding extends Record<string,unknown> {id:string;companyId:string;agentId:string;generation:number;operatorId:string;status:string;revokedAt:Date|null;grantId:string|null;providerKind:"openai_dot"|"grok_bot"|"claude_duet"|null;clientVersion:string|null}
interface Assignment extends Record<string,unknown> {id:string;companyId:string;agentId:string;bindingId:string;bindingGeneration:number;runId:string;normalizedSessionId:string;turnId:string;revision:number;controllerGeneration:number;status:string;acceptBy:Date|string;expiresAt:Date|string;createdAt:Date|string;offeredAt:Date|string;claimedAt:Date|string|null}
interface Receipt extends Record<string,unknown> {id:string;companyId:string;assignmentId:string;requestId:string;digest:string;command:Record<string,unknown>;status:string;outcome:Record<string,unknown>|null;continuationReceiptId:string|null}
interface Authority {
  binding: Pick<Binding, "id" | "companyId" | "agentId" | "generation"> & {
    providerKind?: Binding["providerKind"]; clientVersion?: string | null; operatorId?: string;
  };
  assignment: Pick<Assignment,
    "id" | "companyId" | "agentId" | "bindingId" | "bindingGeneration" | "runId" |
    "normalizedSessionId" | "turnId" | "revision" | "controllerGeneration" | "status"
  > & { expiresAt: Date; createdAt: Date; offeredAt?: Date; claimedAt?: Date | null };
}
interface Identity<S> {
  authorize(subject:S,assignmentId:string,settled?:boolean):Promise<Authority>;
  enabled(database:Pick<Db,"select">,provider?:"openai_dot"|"grok_bot"|"claude_duet"):Promise<boolean>;
  expectedResource?():string;
  assertSubjectCredential?(tx:ExternalAdmissionTransaction,subject:S):Promise<void>;
}
type Execution={binding:{companyId:string;agentId:string;runId:string;issueId?:string};provider:{kind?:"openai_dot"|"grok_bot"|"claude_duet"|"muse";binding:DotBindingSnapshot}};
const bindingSchema=z.object({bindingId:z.uuid(),bindingGeneration:z.number().int().positive(),companyId:z.uuid(),agentId:z.uuid(),runId:z.uuid(),normalizedSessionId:z.string().min(1),turnId:z.string().min(1),assignmentRevision:z.number().int().positive()});
const commandSchema=z.object({requestId:z.uuid(),bindingId:z.uuid(),bindingGeneration:z.number().int().positive(),runId:z.uuid(),normalizedSessionId:z.string().min(1),turnId:z.string().min(1),assignmentRevision:z.number().int().positive(),digest:z.string(),action:z.enum(["accept","tool","progress","finish","renew","request_user_input","consume_input"]),input:z.record(z.string(),z.unknown())}).strict();
function isFutureAssignmentTime(value:unknown):boolean {
  const deadline=value instanceof Date?value.getTime():typeof value==="string"?Date.parse(value):NaN;
  return Number.isFinite(deadline)&&deadline>Date.now();
}
/** Private shared broker. Its callers supply an identity adapter once, then
 * invoke whole domain operations; they cannot assemble lifecycle primitives. */
export function createNativeExternalBroker<S>(db:Db,provider:Provider,identity:Identity<S>) {
  const receiptSignals = createReceiptSignals();
  const store=STORES[provider];
  const operationHint = provider === "muse" ? "muse-native-operations" : "dot-native-operations";
  const operationKey = (companyId: string, runId: string, receiptId = "") =>
    provider === "muse" ? `${companyId}:${runId}` : `${companyId}:${runId}:${receiptId}`;
  const bindingTable=sql.raw(store.binding),assignmentTable=sql.raw(store.assignment),operationTable=sql.raw(store.operation),mailboxTable=sql.raw(store.mailbox);
  const ports=new Map<string,{
    token:symbol;
    generation:number;
    send:(command:ExternalProviderOperation)=>Promise<void>;
    revoke?:()=>Promise<void>;
    isRunnerConnected?:()=>boolean;
    activeSends?:Map<string,number>;
  }>();
  const bindingColumns=sql.raw(`id,company_id AS "companyId",agent_id AS "agentId",generation,operator_id AS "operatorId",status,revoked_at AS "revokedAt",grant_id AS "grantId",${provider==="muse"?"NULL::text":"provider_kind"} AS "providerKind",${provider==="muse"?"client_version":"NULL::text"} AS "clientVersion"`);
  const assignmentColumns=sql.raw(`id,company_id AS "companyId",agent_id AS "agentId",binding_id AS "bindingId",binding_generation AS "bindingGeneration",run_id AS "runId",normalized_session_id AS "normalizedSessionId",turn_id AS "turnId",revision,controller_generation AS "controllerGeneration",status,accept_by AS "acceptBy",expires_at AS "expiresAt",created_at AS "createdAt",${provider==="muse"?"offered_at":"created_at"} AS "offeredAt",${provider==="muse"?"claimed_at":"accepted_at"} AS "claimedAt"`);
  const receiptColumns=sql.raw(`id,company_id AS "companyId",assignment_id AS "assignmentId",request_id AS "requestId",digest,command,status,outcome,${provider==="muse"?"continuation_receipt_id":"NULL::uuid"} AS "continuationReceiptId"`);
  async function assignment(database:Database,id:string) {return (await database.execute<Assignment>(sql`select ${assignmentColumns} from ${assignmentTable} where id=${id}::uuid`))[0];}
  async function receipt(database:Database,id:string) {return (await database.execute<Pick<Receipt,"id"|"status"|"outcome">>(sql`select id,status,outcome from ${operationTable} where id=${id}::uuid`))[0];}
  async function currentBinding(database:Database,id:string,generation:number,allowFence=false) {
    const [b]=await database.execute<Binding>(sql`select ${bindingColumns} from ${bindingTable} where id=${id}::uuid and generation=${generation} and (${allowFence} or revoked_at is null) for update`);
    if(!b)throw forbidden("External binding generation is unavailable.");return b;
  }
  async function assertCurrentAuthority(database:Database,b:Binding,allowFence=false) {
    if(allowFence)return;
    const actualProvider=provider==="muse"?"muse":b.providerKind;
    if(!actualProvider||!["openai_dot","grok_bot","claude_duet","muse"].includes(actualProvider)||!await identity.enabled(database,actualProvider==="muse"?undefined:actualProvider)||b.status!=="ready"||b.revokedAt)throw forbidden("External binding is unavailable for new effects.");
    if (actualProvider === "grok_bot") await authorizeGrokExecution(database as Db, b);
    else await assertOtherProviderAuthority(database, b, actualProvider);
    if(await budgetServiceInTransaction(database as Db).getInvocationBlock(b.companyId,b.agentId))throw forbidden("External execution budget is exhausted.");
  }
  async function assertOtherProviderAuthority(database: Database, b: Binding, actualProvider: "muse" | "openai_dot" | "claude_duet") {
    const [agent] = await database.select({
      status: agents.status,
      adapterType: agents.adapterType,
      adapterConfig: agents.adapterConfig,
    }).from(agents)
      .innerJoin(companies, and(eq(companies.id, agents.companyId), eq(companies.status, "active")))
      .innerJoin(companyMemberships, and(
        eq(companyMemberships.companyId, agents.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, b.operatorId),
        eq(companyMemberships.status, "active"),
        sql`${companyMemberships.membershipRole} is distinct from 'viewer'`,
      ))
      .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
      .where(and(eq(agents.id, b.agentId), eq(agents.companyId, b.companyId)));
    if (!agent || ["paused", "terminated", "pending_approval"].includes(agent.status) ||
      agent.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== actualProvider ||
      agent.adapterConfig[actualProvider === "muse" ? "museBindingId" : actualProvider === "openai_dot" ? "dotBindingId" : "externalBindingId"] !== b.id) {
      throw forbidden("Current external agent or authorizer authority is unavailable.");
    }
    if(provider==="muse") {
      const [member]=await database.select({id:companyMemberships.id}).from(companyMemberships).where(and(eq(companyMemberships.companyId,b.companyId),eq(companyMemberships.principalType,"agent"),eq(companyMemberships.principalId,b.agentId),eq(companyMemberships.status,"active")));
      const [binding]=await database.select().from(museAgentBindings).where(and(eq(museAgentBindings.id,b.id),eq(museAgentBindings.generation,b.generation),eq(museAgentBindings.companyId,b.companyId),eq(museAgentBindings.agentId,b.agentId),eq(museAgentBindings.operatorId,b.operatorId)));
      if(!member||!binding||binding.qualificationExpiresAt&&binding.qualificationExpiresAt<=new Date())throw forbidden("Current Muse membership or qualification authority expired.");
      if((await inspectMuseConnectionCredential(database,binding,binding.grantId?identity.expectedResource?.():undefined)).state!=="active")throw forbidden("Current Muse credential authority is unavailable for native effects.");
    }
    if(provider==="openai_dot") {
      const [grant]=b.grantId?await database.select().from(mcpOauthGrants).where(and(eq(mcpOauthGrants.id,b.grantId),isNull(mcpOauthGrants.revokedAt))):[];
      if(!grant||grant.companyId!==b.companyId||grant.agentId!==b.agentId||grant.userId!==b.operatorId)throw forbidden("External agent grant authority is unavailable.");
      if (actualProvider === "claude_duet") {
        await authorizeExternalBotOperator(database as Db, b.companyId, b.operatorId, b.agentId);
      }
    }
  }
  async function authorizeController(database: Database, a: Assignment, generation: number, binding: Binding, dispatch = false) {
    const validLease = and(
      eq(nativeRunFinalizations.controllerGeneration, generation),
      gt(nativeRunFinalizations.leaseExpiresAt, new Date()),
    );
    const activeRun = and(
      eq(heartbeatRuns.id, a.runId),
      eq(heartbeatRuns.companyId, a.companyId),
      eq(heartbeatRuns.agentId, a.agentId),
      eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.runtimeMode, "native"),
    );
    const requireCurrentRun = <T extends Pick<typeof heartbeatRuns.$inferSelect, "nativeSessionId" | "nativePhase">>(run: T | undefined): T => {
      if (!run || run.nativeSessionId !== a.normalizedSessionId ||
          ["terminal_failure", "turn_stopping", "turn_stopped"].includes(run.nativePhase ?? "")) {
        throw forbidden("Native controller no longer owns this exact assignment.");
      }
      return run;
    };
    const readControllerTask = async () => {
      if (provider === "muse" || binding.providerKind === "claude_duet") {
        const [owner] = await database.select().from(nativeRunFinalizations).where(and(
          eq(nativeRunFinalizations.runId, a.runId), eq(nativeRunFinalizations.companyId, a.companyId), validLease,
        ));
        const [candidate] = await database.select().from(heartbeatRuns).where(activeRun);
        const run = requireCurrentRun(owner ? candidate : undefined);
        if (provider === "muse" && assignmentStopRequested(run.resultJson)) {
          throw forbidden("Native controller no longer owns this exact assignment.");
        }
        if (binding.providerKind === "claude_duet" && !await duetCanReadRun(database, binding, run)) {
          throw forbidden("Claude Duet no longer has authority for this task.");
        }
        const [issue] = run.nativeIssueId ? await database.select().from(issues).where(and(
          eq(issues.id, run.nativeIssueId), eq(issues.companyId, a.companyId),
          await issueReadSqlCondition(database, {
            type: "agent", agentId: a.agentId, companyId: a.companyId,
            authorizingUserId: binding?.operatorId, onBehalfOfUserId: run.responsibleUserId,
          }),
        )) : [];
        return { run, issue, isRetry: run.runnerProfileJson?.externalChatRetry !== undefined };
      }

      const [snapshot] = await database.select({
        stopFields: assignmentStopFieldsSql,
        isRetry: dispatch ? sql<boolean>`case when ${heartbeatRuns.retryOfRunId} is not null
          then ${heartbeatRuns.runnerProfileJson} ? 'externalChatRetry' else false end` : sql<boolean>`false`,
        run: { id: heartbeatRuns.id, nativeSessionId: heartbeatRuns.nativeSessionId,
          nativePhase: heartbeatRuns.nativePhase, contextSnapshot: heartbeatRuns.contextSnapshot },
        issue: { id: issues.id, assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId },
      }).from(heartbeatRuns)
        .innerJoin(nativeRunFinalizations, and(eq(nativeRunFinalizations.runId, heartbeatRuns.id),
          eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId), validLease))
        .leftJoin(issues, and(eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, heartbeatRuns.companyId)))
        .where(activeRun);
      if (assignmentStopRequested(snapshot?.stopFields ?? null)) throw forbidden("Native controller no longer owns this exact assignment.");
      return { run: requireCurrentRun(snapshot?.run), issue: snapshot?.issue, isRetry: snapshot?.isRetry };
    };
    const { run, issue, isRetry } = await readControllerTask();
    if (dispatch && isRetry && (!issue || !await externalChatRetryIsCurrent(db, database as Db,
      { id: run.id, companyId: a.companyId, agentId: a.agentId }, { binding, issueId: issue.id }))) {
      throw forbidden(EXTERNAL_CHAT_RETRY_CHANGED);
    }
    const reviewContext = readNativeReviewAssignmentContext(run.contextSnapshot);
    const review = issue && reviewContext ? await getNativeReviewAssignment(database as Db, {
      companyId: a.companyId, issueId: issue.id, agentId: a.agentId,
      contextSnapshot: run.contextSnapshot, actingRunId: run.id, allowResolvedByRunId: run.id,
    }) : null;
    if (!issue || (reviewContext
      ? !review || (review.interaction.status === "pending" && issue.executionRunId !== run.id)
      : issue.assigneeAgentId !== a.agentId || ![issue.checkoutRunId, issue.executionRunId].includes(run.id))) {
      throw forbidden("Native run no longer owns this current task.");
    }
    return issue.id;
  }
  async function consumeHistory(row: Receipt, binding: Authority["binding"]) {
    if (row.command.action !== "tool" || (row.command.input as Record<string, unknown> | undefined)?.name !== "get_task_history") return;
    if(provider==="openai_dot") {const [r]=await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.id,row.id));if(r)await consumeDotHistoryReceipt(db,r);}
    else if (binding.clientVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION) {
      const [r] = await db.select().from(museRunnerOperations).where(eq(museRunnerOperations.id, row.id));
      if (r) await consumeMuseHistoryReceipt(db, r);
    }
  }
  async function museOfferDelivery(subject: S, expected: Authority["assignment"], action: MuseOfferAction) {
    if (provider !== "muse" || !identity.assertSubjectCredential) throw forbidden("Muse offer delivery is unavailable.");
    const verifyCredential = identity.assertSubjectCredential;
    return db.transaction(tx => withExecutionAdmission(tx, expected.companyId, expected.agentId, expected.runId, async () => {
      const binding = await currentBinding(tx, expected.bindingId, expected.bindingGeneration);
      if (!permitsMuseOfferAction(binding.clientVersion, action) || binding.companyId !== expected.companyId ||
          binding.agentId !== expected.agentId) throw forbidden("The current Muse client must be registered.");
      await assertCurrentAuthority(tx, binding);
      const [offer] = await tx.execute<Assignment>(sql`select ${assignmentColumns} from ${assignmentTable}
        where id=${expected.id}::uuid and company_id=${binding.companyId}::uuid and agent_id=${binding.agentId}::uuid
          and binding_id=${binding.id}::uuid and binding_generation=${binding.generation} for update`);
      if (!offer || offer.runId !== expected.runId || offer.normalizedSessionId !== expected.normalizedSessionId ||
          offer.turnId !== expected.turnId || offer.revision !== expected.revision ||
          offer.controllerGeneration !== expected.controllerGeneration || offer.status !== "offered" || offer.claimedAt ||
          !isFutureAssignmentTime(offer.expiresAt)) {
        throw conflict("Muse offer changed before delivery.");
      }
      await authorizeController(tx, offer, offer.controllerGeneration, binding);
      await verifyCredential(tx, subject);
      return recordMuseOfferDelivery(tx, offer, action);
    }));
  }
  async function feedbackConsume(subject: S, command: Extract<MuseCommand, { command: "feedback.consume" }>) {
    if (provider !== "muse" || !identity.assertSubjectCredential) throw forbidden("Muse correction acknowledgement is unavailable.");
    const { assignment: current } = await identity.authorize(subject, command.assignmentId);
    return acknowledgeMuseFeedback(db, current, command, async (tx, { assignment, binding }) => {
      await assertCurrentAuthority(tx, { ...binding, providerKind: null });
      await identity.assertSubjectCredential!(tx, subject);
      if (assignment.controllerGeneration !== current.controllerGeneration) throw conflict("Assignment changed before correction acknowledgement.");
      await authorizeController(tx, assignment, assignment.controllerGeneration, { ...binding, providerKind: null });
    });
  }
  async function observedOutcome(outcome: Record<string, unknown>, receipt: Receipt, authority: Authority) {
    const { assignment: a, binding } = authority;
    // A refused history read must not acknowledge any deferred corrections.
    const visible = binding.providerKind === "claude_duet"
      ? await observeDuetReceipt(db, binding, a.runId, receipt.command, outcome) : outcome;
    await consumeHistory(receipt, binding);
    const result = outcome.result as Record<string, unknown> | undefined;
    if (provider !== "muse" || outcome.isError !== true || result?.error !== MUSE_FEEDBACK_REQUIRED) return visible;
    // Preserve the immutable Runner outcome in storage. The authenticated caller
    // also needs the current references when its mailbox cursor passed an edit.
    return { status: "rejected", code: MUSE_FEEDBACK_REQUIRED, message: MUSE_FEEDBACK_MESSAGE,
      comments: await unreadMuseFeedback(db, a) };
  }
  async function forward(row:Receipt, controller?: { token: symbol; recovery: boolean }) {
    if(!store.replay.some(status=>status===row.status))return;
    const a=await assignment(db,row.assignmentId),port=a&&ports.get(a.runId);if(!a||!port)return;
    if (controller && controller.token !== port.token) return;
    const active = port.activeSends;
    if (!controller?.recovery && active?.has(row.id)) return;
    const command=commandSchema.parse(row.command);
    const send=await db.transaction(tx=>withExecutionAdmission(tx,a.companyId,a.agentId,a.runId,async()=>{
      const b=await currentBinding(tx,a.bindingId,a.bindingGeneration);await assertCurrentAuthority(tx,b);
      const [current]=await tx.execute<Assignment>(sql`select ${assignmentColumns} from ${assignmentTable} where id=${a.id}::uuid for update`);
      if(!current||current.status==="fenced"||current.status==="settled"||!isFutureAssignmentTime(current.expiresAt)||current.controllerGeneration!==port.generation)return false;
      await authorizeController(tx,current,port.generation,b);
      if (provider === "muse" && b.clientVersion === MUSE_TASK_ACCESS_CLIENT_VERSION &&
          command.action === "tool" && command.input.name === "paperclip_finish") {
        const comments = await unreadMuseFeedback(tx, current);
        if (comments.length) {
          const outcome = { status: "rejected", code: MUSE_FEEDBACK_REQUIRED, message: MUSE_FEEDBACK_MESSAGE, comments };
          const rejected = await tx.execute(sql`update ${operationTable} set status='rejected',
            outcome=${JSON.stringify(outcome)}::jsonb,updated_at=now() where id=${row.id}::uuid and status='reserved' returning id`);
          if (rejected.length) {
            await notifyExternalAgentSettlement(tx, { companyId: a.companyId, bindingId: a.bindingId });
            return "feedback_required" as const;
          }
          return false;
        }
      }
      if(provider==="muse")return (await tx.execute(sql`update ${operationTable} set status='dispatched',updated_at=now() where id=${row.id}::uuid and status='reserved' returning id`)).length===1;
      return true;
    }));
    if (send === "feedback_required") receiptSignals.committed(row.id);
    if (send !== true) return;
    if (active) {
      if (ports.get(a.runId) !== port) return;
      if (!controller?.recovery && active.has(row.id)) return;
      active.set(row.id, (active.get(row.id) ?? 0) + 1);
    }
    try {
      await port.send(command);
      await db.execute(sql`update ${operationTable} set status=${store.pending},updated_at=now() where id=${row.id}::uuid and status=${provider==="muse"?"dispatched":"reserved"}`);
    } catch(error) {
      const rejected=error&&typeof error==="object"&&("dotOperationRejected" in error||"externalOperationRejected" in error);
      if(rejected) {
        const reject = (writer: Database) => writer.execute(sql`update ${operationTable} set status='rejected',outcome=${JSON.stringify({status:"rejected",message:"Runner rejected this operation; inspect the assignment and arguments before proceeding."})}::jsonb,updated_at=now() where id=${row.id}::uuid and status=${provider==="muse"?"dispatched":"reserved"}`);
        if (provider === "muse") {
          await db.transaction(async tx => {
            await notifyExternalAgentSettlement(tx, { companyId: a.companyId, bindingId: a.bindingId });
            await reject(tx);
          });
          receiptSignals.committed(row.id);
        }
        else await reject(db);
      }
      else if(provider==="muse") {
        await db.transaction(tx=>withExternalAdmissionGuard(tx,a.companyId,a.agentId,async()=>{
          await tx.execute(sql`select id from ${bindingTable} where id=${a.bindingId}::uuid for update`);
          // A result can commit before the command acknowledgement is lost.
          // Only an actual unresolved-send transition adds an effect barrier.
          await notifyExternalAgentSettlement(tx, { companyId: a.companyId, bindingId: a.bindingId });
          const changed=await tx.execute(sql`update ${operationTable} set status='unknown',updated_at=now() where id=${row.id}::uuid and status in ('dispatched','pending') returning id`);
          if(changed.length)await tx.update(externalAgentHolds).set({nativeEffectsUnknown:true,releasedAt:null,updatedAt:new Date()}).where(and(eq(externalAgentHolds.provider,provider),eq(externalAgentHolds.assignmentId,a.id)));
        }));
        receiptSignals.committed(row.id);
      }
      else throw error;
    } finally {
      if (active) {
        const remaining = (active.get(row.id) ?? 1) - 1;
        if (remaining) active.set(row.id, remaining);
        else active.delete(row.id);
      }
    }
  }
  async function reserveNativeOperation(subject:S,authority:Authority,command:ExternalProviderOperation,proof?:{continuationReceiptId:string;continuationPersisted:true},beforeReserve?:NativeOperationOptions["beforeReserve"]) {
    const id=authority.assignment.id;
    return db.transaction(tx=>withExecutionAdmission(tx,authority.binding.companyId,authority.binding.agentId,authority.assignment.runId,async()=>{
      const b=await currentBinding(tx,authority.binding.id,authority.binding.generation);await assertCurrentAuthority(tx,b);
      const [a]=await tx.execute<Assignment>(sql`select ${assignmentColumns} from ${assignmentTable} where id=${id}::uuid and company_id=${b.companyId}::uuid and agent_id=${b.agentId}::uuid and binding_id=${b.id}::uuid and binding_generation=${b.generation} for update`);
      if(!a||a.status==="fenced"||a.status==="settled"||!isFutureAssignmentTime(a.expiresAt)||a.controllerGeneration!==authority.assignment.controllerGeneration)throw conflict("Assignment changed before operation admission.");
      const issueId = await authorizeController(tx,a,a.controllerGeneration,b);
      if(provider==="muse") {
        // Validate the presented access after every admission lock wait, before
        // this request can reserve or claim anything. A durable reservation is
        // recovered by forward/attach under current native and grant authority;
        // it does not retain the obsolete bearer across normal token rotation.
        if(!identity.assertSubjectCredential)throw forbidden("Muse credential admission is unavailable.");
        await identity.assertSubjectCredential(tx,subject);
      }
      const [old]=await tx.execute<Receipt>(sql`select ${receiptColumns} from ${operationTable} where assignment_id=${id}::uuid and request_id=${command.requestId}::uuid`);
      if(old){if(old.digest!==command.digest||old.continuationReceiptId!==(proof?.continuationReceiptId??null))throw conflict("requestId was reused with different arguments.");return {reserved:old, inserted:false};}
      // A lost proposal can arrive after a correction. Serialize distinct
      // proposals under the assignment lock, after the exact replay check.
      // Only a definitive rejection frees the slot for a revised proposal.
      const proposing = provider === "muse" && command.action === "tool" && command.input.name === "paperclip_finish";
      // v10 cannot recover a late feedback rejection. Its unread correction
      // retains its own deferred wake after this assignment finishes.
      if (proposing && b.clientVersion === MUSE_TASK_ACCESS_CLIENT_VERSION) {
        const comments = await unreadMuseFeedback(tx, a);
        if (comments.length) throw conflict(MUSE_FEEDBACK_MESSAGE, { code: MUSE_FEEDBACK_REQUIRED, comments });
      }
      const blockingProposal = proposing ? sql`coalesce(bool_or(
        command->>'action' = 'tool' and command->'input'->>'name' = 'paperclip_finish'
        and status <> 'rejected'
        and not (status = 'settled' and coalesce(outcome->'isError' = 'true'::jsonb, false))
      ), false)` : sql`false`;
      const heldOffer = provider === "muse" && command.action === "accept"
        ? sql`coalesce(bool_or(command->>'action' = 'offer.hold'), false)` : sql`false`;
      const [count] = await tx.execute<{ count: number; hasBlockingFinish: boolean; offerHeld: boolean }>(sql`
        select count(*)::int as count, ${blockingProposal} as "hasBlockingFinish", ${heldOffer} as "offerHeld"
        from ${operationTable} where assignment_id = ${id}::uuid`);
      if (count?.offerHeld) throw conflict("This Muse offer is on hold. Use Stop in Paperclip.");
      if (count && count.count >= 4000) throw conflict("Assignment operation limit reached.");
      if (count?.hasBlockingFinish) throw conflict("A finish proposal is already unresolved or accepted for this assignment.");
      if(provider==="muse") {
        if(command.action!=="accept"&&!a.claimedAt)throw conflict("Claim the assignment before running operations.");
        if(command.action==="accept") {
          if(a.claimedAt||!isFutureAssignmentTime(a.acceptBy))throw conflict("Assignment already claimed or claim expired.");
          await tx.execute(sql`update ${assignmentTable} set status='claimed',claimed_at=now() where id=${id}::uuid`);
          await tx.insert(externalAgentHolds).values({companyId:b.companyId,agentId:b.agentId,provider,assignmentId:id,bindingId:b.id,bindingGeneration:b.generation,runId:a.runId,workerUnknown:true}).onConflictDoNothing();
          publishMuseOfferChange(a, issueId);
        }
        if(command.action==="finish") {
          const [pending]=await tx.execute(sql`select 1 from muse_input_deliveries where assignment_id=${id}::uuid and consumed_at is null union all select 1 from ${operationTable} where assignment_id=${id}::uuid and command->>'action'='request_user_input' and status in ('reserved','dispatched','pending','unknown') limit 1`);if(pending)throw conflict("Pending or unconsumed runtime input blocks finish.");
        }
        if(command.action==="consume_input") {
          const [delivery]=await tx.execute(sql`select 1 from muse_input_deliveries where assignment_id=${id}::uuid and request_id=${String(command.input.requestId)} and turn_id=${a.turnId} and input_digest=${String(command.input.inputDigest)}`);
          if(!delivery||proof?.continuationPersisted!==true||!z.uuid().safeParse(proof.continuationReceiptId).success)throw conflict("Persist input in this exact turn before consumption.");
        }
      }
      await beforeReserve?.(tx);
      const [created]=await tx.execute<Receipt>(sql`insert into ${operationTable} (company_id,assignment_id,request_id,digest,command${provider==="muse"?sql`,continuation_receipt_id`:sql``}) values (${a.companyId}::uuid,${id}::uuid,${command.requestId}::uuid,${command.digest},${JSON.stringify(command)}::jsonb${provider==="muse"?sql`,${proof?.continuationReceiptId??null}::uuid`:sql``}) returning ${receiptColumns}`);
      if(!created)throw conflict("Operation reservation failed.");
      // Only a hint to a running controller. The reservation is durable, the
      // shared listener publishes on outer commit, and forward rechecks all
      // authority. The existing drain still recovers missed notifications.
      if (!ports.has(a.runId)) {
        publishDatabaseWorkSettled(tx, operationHint, operationKey(a.companyId, a.runId, created.id));
      }
      return {reserved:created, inserted:true};
    }));
  }
  async function operation(subject:S,id:string,requestId:string,action:ExternalProviderOperation["action"],input:Record<string,unknown>,proof?:{continuationReceiptId:string;continuationPersisted:true},options?:NativeOperationOptions) {
    const authority=await identity.authorize(subject,id),{binding:b,assignment:a}=authority;
    if(!z.uuid().safeParse(requestId).success||Buffer.byteLength(JSON.stringify(input))>256*1024)throw conflict("Use a UUID requestId and bounded arguments.");
    if(provider==="openai_dot"&&["request_user_input","consume_input"].includes(action))throw forbidden("Dot-family runtime questions remain disabled.");
    if(action==="request_user_input")parsePaperclipQuestionSet(input.questionSet);
    if(action==="renew"&&(!Number.isSafeInteger(input.expiresAtUnixMs)||Number(input.expiresAtUnixMs)<=Date.now()||Number(input.expiresAtUnixMs)>Date.now()+2*60*60_000||Number(input.expiresAtUnixMs)>a.createdAt.getTime()+24*60*60_000))throw conflict("Renewal must stay within the two-hour rolling and 24-hour total lease bounds.");
    const command:ExternalProviderOperation={requestId,bindingId:b.id,bindingGeneration:b.generation,runId:a.runId,normalizedSessionId:a.normalizedSessionId,turnId:a.turnId,assignmentRevision:a.revision,action,input,digest:externalOperationDigest(action,input)};
    const {reserved, inserted}=await reserveNativeOperation(subject,authority,command,proof,options?.beforeReserve);
    if (inserted && provider === "muse" && action === "accept") recordMuseHandoff("claim", a.runId, a.offeredAt ?? a.createdAt);
    // The attached native controller is process-local. A request on another
    // replica relies on the owner's commit hint or periodic recovery. Only
    // Muse extends its wait and backs off reads to cover a missed hint.
    const localController=ports.has(authority.assignment.runId);
    const crossReplicaMuseWait=provider==="muse"&&!localController;
    if(localController && store.replay.some(status=>status===reserved.status))void forward(reserved).catch(()=>{});
    const localMuseWait = provider === "muse" && localController;
    const runnerConnected = () => ports.get(a.runId)?.isRunnerConnected?.() === true;
    const grokWait = provider === "openai_dot" && b.providerKind === "grok_bot" &&
      (action === "accept" || action === "tool" || (action === "finish" && options?.deadline !== undefined)) && runnerConnected();
    const dotReplyWait = provider === "openai_dot" && b.providerKind === "openai_dot" &&
      options?.waitForConnectedDotReply === true && runnerConnected();
    const connectedReceiptWait = grokWait || dotReplyWait;
    const waitStartedAt = performance.now();
    const deadline = Math.min(waitStartedAt + (connectedReceiptWait ? CONNECTED_RECEIPT_WAIT_MS : crossReplicaMuseWait ? 2_500 : 1_500),
      options?.deadline ?? Infinity);
    // Subscribe before the first read. Signals only wake readers. Each one
    // still checks the durable outcome and current authority on return.
    const observer = connectedReceiptWait || localMuseWait ? receiptSignals.observe(reserved.id) : null;
    let replicaDelay = 50;
    try {
      for (;;) {
        const r = await receipt(db, reserved.id);
        if (r?.outcome) {
          const observed = await identity.authorize(subject, id, true);
          if (provider === "openai_dot") {
            const [binding] = await db.select({ providerKind: dotAgentBindings.providerKind })
              .from(dotAgentBindings).where(eq(dotAgentBindings.id, b.id));
            if (binding?.providerKind === "grok_bot") {
              await db.update(dotRunnerOperations).set({ observedAt: new Date() }).where(eq(dotRunnerOperations.id, r.id));
            }
          }
          return observedOutcome(r.outcome, reserved, observed);
        }
        if (r?.status === "unknown") {
          await identity.authorize(subject, id, true);
          return { status: "unknown", assignmentId: id, requestId, canReplay: false };
        }
        const now = performance.now();
        if (now >= deadline || (connectedReceiptWait && !runnerConnected())) break;
        const interval = localMuseWait ? 250 : crossReplicaMuseWait ? replicaDelay
          : connectedReceiptWait && now - waitStartedAt >= 400 ? 550 : 50;
        const delay = Math.min(interval, deadline - now);
        if (observer) await observer.wait(delay);
        else await new Promise(resolve => setTimeout(resolve, delay));
        if (crossReplicaMuseWait) replicaDelay = Math.min(replicaDelay * 2, 250);
        if (!connectedReceiptWait && performance.now() >= deadline) break;
      }
    } finally {
      observer?.close();
    }
    if(provider==="openai_dot"){const [binding]=await db.select({providerKind:dotAgentBindings.providerKind}).from(dotAgentBindings).where(eq(dotAgentBindings.id,b.id));if(binding?.providerKind==="grok_bot"){await db.update(dotRunnerOperations).set({pendingReturnedAt:new Date()}).where(eq(dotRunnerOperations.id,reserved.id));return {status:"pending",assignmentId:id,requestId,message:"Poll paperclip_grok_operation_status with this assignmentId and requestId until its receipt is terminal. Keep handling this routine; Paperclip will not start another routine for a tool result. Do not repeat the operation with a new request ID or perform dependent work before its receipt completes."};}}
    return {status:"pending",assignmentId:id,requestId,message:b.providerKind==="claude_duet"?"Check paperclip_duet_operation_status with the same assignmentId and requestId.":provider==="openai_dot"?"Use paperclip_dot_operation_status or retry with the same requestId. Do not create a new request ID.":"Read the durable receipt or retry with the same request ID and identical arguments."};
  }
  function port(execution:Execution):ExternalProviderPort & Required<Pick<ExternalProviderPort,"inputAvailable">> {
    const runId=execution.binding.runId,ref=execution.provider.binding;
    function publishAssignmentProgress() {
      const { companyId, issueId, agentId } = execution.binding;
      if (!issueId) return;
      publishLiveEvent({ companyId, type: "heartbeat.run.progress",
        payload: { issueId, runId, agentId, executionProjectionChanged: true } });
    }

    function eventBinding(payload:Record<string,unknown>) {
      const b=bindingSchema.parse(payload.binding);
      if(b.runId!==runId||b.bindingId!==ref.bindingId||b.bindingGeneration!==ref.bindingGeneration||b.companyId!==execution.binding.companyId||b.agentId!==execution.binding.agentId)throw conflict("Runner event binding mismatch.");
      return b;
    }
    async function eventAssignment(tx:ExternalAdmissionTransaction,b:ReturnType<typeof eventBinding>) {
      return (await tx.execute<Assignment>(sql`select ${assignmentColumns} from ${assignmentTable} where run_id=${b.runId}::uuid and company_id=${b.companyId}::uuid and agent_id=${b.agentId}::uuid and binding_id=${b.bindingId}::uuid and binding_generation=${b.bindingGeneration} and normalized_session_id=${b.normalizedSessionId} and turn_id=${b.turnId} and revision=${b.assignmentRevision} for update`))[0];
    }
    async function reserveRevocationEvent(tx:ExternalAdmissionTransaction,a:Assignment,sourceEventId:string,references:Record<string,unknown>) {
      if (provider === "openai_dot") await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${a.bindingId}`);
      const [created]=await tx.execute(sql`insert into ${mailboxTable} (company_id,binding_id,binding_generation,assignment_id,kind,source_event_id,"references") values (${a.companyId}::uuid,${a.bindingId}::uuid,${a.bindingGeneration},${a.id}::uuid,'authority_revoked',${sourceEventId},${JSON.stringify(references)}::jsonb) on conflict do nothing returning id`);
      if(created)return true;
      const [old]=await tx.execute<{companyId:string;assignmentId:string|null;kind:string}>(sql`select company_id as "companyId",assignment_id as "assignmentId",kind from ${mailboxTable} where binding_id=${a.bindingId}::uuid and binding_generation=${a.bindingGeneration} and source_event_id=${sourceEventId}`);
      if(!old||old.companyId!==a.companyId||old.assignmentId!==a.id||old.kind!=="authority_revoked")throw conflict("Runner event identity conflicts with its durable receipt.");
      return false;
    }
    return {
      attach:async(send,revoke,checkpoint,isRunnerConnected)=>{
        const [existing]=await db.execute<Assignment>(sql`select ${assignmentColumns} from ${assignmentTable} where run_id=${runId}::uuid`);
        if(existing&&checkpoint!==true)throw conflict(provider==="openai_dot"?"Dot bridge checkpoint missing; reconcile external work before continuing.":"Muse target-owned checkpoint missing; reconcile the original execution.");
        const [owner]=await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId,runId));
        if(!owner?.leaseExpiresAt||owner.leaseExpiresAt<=new Date()||ports.has(runId))throw conflict("Native run controller unavailable or already attached.");
        const token=Symbol(runId);
        ports.set(runId,{token,generation:owner.controllerGeneration,send,revoke,isRunnerConnected,
          activeSends: provider === "openai_dot" ? new Map() : undefined });
        try {
          await db.transaction(tx=>withExecutionAdmission(tx,execution.binding.companyId,execution.binding.agentId,runId,async()=>{
            const [binding]=await tx.execute<Binding>(sql`select ${bindingColumns} from ${bindingTable} where id=${ref.bindingId}::uuid for update`);
            if(!binding||execution.provider.kind&&execution.provider.kind!==(provider==="muse"?"muse":binding.providerKind))throw forbidden("Runner controller provider does not match its binding.");
            await tx.execute(sql`update ${assignmentTable} set controller_generation=${owner.controllerGeneration} where run_id=${runId}::uuid and binding_generation=${ref.bindingGeneration} and controller_generation<=${owner.controllerGeneration}`);
            // Dot has target-owned replay receipts. Muse's unconfirmed sends
            // become independent unknown barriers on controller replacement.
            if(provider==="muse"&&existing) {
              const interrupted=await tx.execute(sql`update ${operationTable} set status='unknown',updated_at=now() where assignment_id=${existing.id}::uuid and status in ('dispatched','pending') returning id`);
              if(interrupted.length)await tx.update(externalAgentHolds).set({nativeEffectsUnknown:true,releasedAt:null,updatedAt:new Date()}).where(and(eq(externalAgentHolds.provider,provider),eq(externalAgentHolds.assignmentId,existing.id)));
            }
          }));
        } catch(error) {if(ports.get(runId)?.token===token)ports.delete(runId);throw error;}
        if (provider === "openai_dot" && existing?.bindingId === ref.bindingId &&
            existing.bindingGeneration === ref.bindingGeneration && existing.controllerGeneration < owner.controllerGeneration &&
            (existing.status === "offered" || existing.status === "accepted")) publishAssignmentProgress();
        let timer:NodeJS.Timeout|undefined;
        let draining = false, queued = false;
        const kick = () => {
          if (ports.get(runId)?.token !== token) return;
          if (draining) { queued = true; return; }
          if (timer) clearTimeout(timer);
          void drain().catch(() => {});
        };
        const drain=async()=>{
          draining = true;
          try {
            if(ports.get(runId)?.token!==token)return;
            const rows=await db.execute<Receipt>(sql`select o.id,o.company_id as "companyId",o.assignment_id as "assignmentId",o.request_id as "requestId",o.digest,o.command,o.status,o.outcome,${provider==="muse"?sql`o.continuation_receipt_id`:sql`NULL::uuid`} as "continuationReceiptId" from ${operationTable} o join ${assignmentTable} a on a.id=o.assignment_id where a.run_id=${runId}::uuid and o.status in (${sql.join(store.replay.map(status=>sql`${status}`),sql`,`)}) order by o.created_at limit 32`);
            for(const row of rows){if(ports.get(runId)?.token!==token)break;await forward(row, { token, recovery: true }).catch(()=>{});}
          } finally {
            draining = false;
            if (ports.get(runId)?.token === token) {
              if (queued) { queued = false; kick(); }
              else { timer = setTimeout(kick, 2000); timer.unref(); }
            }
          }
        };
        const runHint = operationKey(execution.binding.companyId, runId);
        // A hinted Dot command follows the direct path. A slow send must
        // neither replay other commands nor hold up the periodic drain.
        const deliverReservation = async (id: string) => {
          const [row] = await db.execute<Receipt>(sql`select ${receiptColumns} from ${operationTable}
            where company_id=${execution.binding.companyId}::uuid and id=${id}::uuid and status='reserved'`);
          if (row) await forward(row, { token, recovery: false });
        };
        const unsubscribe = subscribeDatabaseWork(db, operationHint, (event, hints) => {
          if (event !== "settled") return;
          // A reconnect or oversized notification has no per-run hints.
          if (!hints) { kick(); return; }
          if (provider === "muse") {
            if (hints.has(runHint)) kick();
            return;
          }
          for (const hint of hints) {
            if (!hint.startsWith(runHint)) continue;
            const id = z.uuid().safeParse(hint.slice(runHint.length));
            if (id.success) void deliverReservation(id.data).catch(() => {});
          }
        });
        kick();
        return async()=>{unsubscribe();if(timer)clearTimeout(timer);if(ports.get(runId)?.token===token)ports.delete(runId);};
      },
      dispatch:async event=>{
        const p=event.payload,b=eventBinding(p);
        const offered = await db.transaction(tx=>withExecutionAdmission(tx,b.companyId,b.agentId,b.runId,async()=>{
          const [binding]=await tx.execute<Binding>(sql`select ${bindingColumns} from ${bindingTable} where id=${b.bindingId}::uuid and company_id=${b.companyId}::uuid and agent_id=${b.agentId}::uuid for update`);
          if(!binding||execution.provider.kind&&execution.provider.kind!==(provider==="muse"?"muse":binding.providerKind))throw forbidden("Runner dispatch binding unavailable.");
          if(p.kind==="authority_revoked") {
            const a=await eventAssignment(tx,b);if(!a)return;
            if(provider==="muse") {
              const [hold]=await tx.select().from(externalAgentHolds).where(and(eq(externalAgentHolds.provider,provider),eq(externalAgentHolds.assignmentId,a.id))).for("update");
              const [last]=await tx.execute<{requestId:string}>(sql`select request_id as "requestId" from ${operationTable} where assignment_id=${a.id}::uuid order by created_at desc limit 1`);
              // A server fence may already have established this assignment's
              // stop boundary. A later Runner fact cannot erase its evidence.
              const boundary=hold?.stopBoundary??{bindingId:b.bindingId,generation:b.bindingGeneration,assignmentId:a.id,runId,turnId:a.turnId,assignmentRevision:a.revision,stopNonce:randomUUID(),operationBoundary:last?.requestId??null};
              const references={boundary,reason:"runner_authority_revoked",externalStopConfirmed:false};
              // Reserve the event identity before any state transition. A lost
              // ACK replay leaves the original receipt and hold unchanged.
              if(!await reserveRevocationEvent(tx,a,event.sourceEventId,references))return;
              await tx.execute(sql`update ${assignmentTable} set status='fenced' where id=${a.id}::uuid`);
              const [unresolved]=await tx.execute(sql`select 1 from ${operationTable} where assignment_id=${a.id}::uuid and status in ('dispatched','pending','unknown') limit 1`);
              if(a.claimedAt) {
                if(hold?.stopBoundary) {
                  const nativeEffectsUnknown=hold.nativeEffectsUnknown||!!unresolved;
                  if(nativeEffectsUnknown&&(!hold.nativeEffectsUnknown||hold.releasedAt!==null))await tx.update(externalAgentHolds).set({nativeEffectsUnknown:true,releasedAt:null,updatedAt:new Date()}).where(eq(externalAgentHolds.id,hold.id));
                } else {
                  await tx.insert(externalAgentHolds).values({companyId:a.companyId,agentId:a.agentId,provider,assignmentId:a.id,bindingId:a.bindingId,bindingGeneration:a.bindingGeneration,runId,workerUnknown:true,nativeEffectsUnknown:!!unresolved,stopBoundary:boundary}).onConflictDoUpdate({target:[externalAgentHolds.provider,externalAgentHolds.assignmentId],set:{stopBoundary:boundary,workerUnknown:true,nativeEffectsUnknown:sql`${externalAgentHolds.nativeEffectsUnknown} or ${!!unresolved}`,releasedAt:null,updatedAt:new Date()}});
                }
              }
              return;
            }
            const references={assignmentId:a.id,runId,externalStopConfirmed:false};
            if (binding.providerKind === "claude_duet" && a.status === "fenced") {
              const [receipt] = await tx.execute(sql`select id from ${mailboxTable} where company_id=${a.companyId}::uuid
                and binding_id=${a.bindingId}::uuid and binding_generation=${a.bindingGeneration}
                and assignment_id=${a.id}::uuid and kind='authority_revoked' limit 1`);
              if (receipt) return;
            }
            if(binding.providerKind==="grok_bot"&&!["offered","accepted"].includes(a.status))return;
            if(await reserveRevocationEvent(tx,a,event.sourceEventId,references)){
              await tx.execute(sql`update ${assignmentTable} set status='fenced' where id=${a.id}::uuid`);
              if(binding.providerKind==="grok_bot")await tx.update(grokBotRoutines).set({recoveryRequiredAt:new Date(),recoveryReason:"work_session",updatedAt:new Date()}).where(and(eq(grokBotRoutines.bindingId,binding.id),eq(grokBotRoutines.companyId,binding.companyId)));
            }
            return;
          }
          if (binding.providerKind === "grok_bot" && event.cancellationJournaled) return;
          if(binding.generation!==b.bindingGeneration)throw forbidden("Runner dispatch generation fenced.");
          if (binding.providerKind === "claude_duet" &&
              !(await collectedDuetRuns(tx, b.companyId, b.agentId, b.bindingId, [runId])).has(runId)) {
            throw forbidden("Duet has not collected this run.");
          }
          await assertCurrentAuthority(tx,binding);
          const [owner]=await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId,runId));
          if(!owner?.leaseExpiresAt||owner.leaseExpiresAt<=new Date())throw forbidden("Runner dispatch controller unavailable.");
          await authorizeController(tx,{runId,companyId:b.companyId,agentId:b.agentId,bindingId:b.bindingId,normalizedSessionId:b.normalizedSessionId} as Assignment,owner.controllerGeneration,binding,true);
          const [old]=await tx.execute<Assignment & {projection:Record<string,unknown>}>(sql`select ${assignmentColumns},projection from ${assignmentTable} where run_id=${runId}::uuid and turn_id=${b.turnId}`);
          const projection={...p,binding:b};
          if(old&&externalOperationDigest("tool",old.projection)!==externalOperationDigest("tool",projection))throw conflict("Assignment event changed its immutable projection.");
          let grokWake: ReturnType<typeof grokRoutineService> | undefined;
          if (binding.providerKind === "grok_bot") {
            const [run] = await tx.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
            const routines = grokRoutineService(tx as unknown as Db);
            if (!isGrokProactiveRequest(run?.contextSnapshot, binding)) {
              grokWake = routines;
            } else if (!old && await routines.recoveryNeeded(binding.companyId, binding.agentId)) {
              return "cancel" as const;
            }
          }
          if (!old && provider === "muse") await notifyExternalAgentSettlement(tx, { companyId: b.companyId, bindingId: b.bindingId });
          const needsDotSubscription = binding.providerKind === "openai_dot";
          const subscriptionLock = needsDotSubscription ? sql`
            with dot_subscriptions as materialized (
              select ${mcpEventSubscriptions.expiresAt}
              from ${mcpEventSubscriptions}
              where ${dotSubscriptionScope(b.companyId, b.bindingId, binding.grantId)}
              for share
            )` : sql``;
          const subscriptionGuard = needsDotSubscription
            ? sql`where exists (select 1 from dot_subscriptions where expires_at > clock_timestamp())`
            : sql``;
          const [a] = old ? [old] : await tx.execute<Assignment>(sql`
            ${subscriptionLock}
            insert into ${assignmentTable} (
              company_id,binding_id,binding_generation,run_id,agent_id,normalized_session_id,turn_id,revision,
              controller_generation,catalog_digest,status,projection,accept_by,expires_at
            )
            select ${b.companyId}::uuid,${b.bindingId}::uuid,${b.bindingGeneration},${runId}::uuid,${b.agentId}::uuid,
              ${b.normalizedSessionId},${b.turnId},${b.assignmentRevision},${owner.controllerGeneration},
              ${externalOperationDigest("tool",{tools:p.tools})},'offered',${JSON.stringify(projection)}::jsonb,
              ${new Date(Number(p.acceptByUnixMs)).toISOString()}::timestamptz,${new Date(Number(p.expiresAtUnixMs)).toISOString()}::timestamptz
            ${subscriptionGuard}
            returning ${assignmentColumns}`);
          if (!a && needsDotSubscription) {
            throw new ConfigurationIncompleteFailure(
              "Dot's event subscription expired or stopped before work was offered. Open Runtime, renew task updates, and retry this run.",
              { configurationIncomplete: dotSubscriptionExpiredConfiguration(b.companyId, b.agentId) },
            );
          }
          if (!a) throw conflict("Assignment creation failed.");
          if (provider === "openai_dot") await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${a.bindingId}`);
          await tx.execute(sql`insert into ${mailboxTable} (company_id,binding_id,binding_generation,assignment_id,kind,source_event_id,"references") values (${a.companyId}::uuid,${a.bindingId}::uuid,${a.bindingGeneration},${a.id}::uuid,'assignment',${event.sourceEventId},${JSON.stringify({assignmentId:a.id,runId,revision:a.revision})}::jsonb) on conflict do nothing`);
          if (provider === "muse" && !old) await publishDeferredMuseChatFeedback(tx, binding, a);
          if (grokWake) await grokWake.reserve({
            companyId: binding.companyId, agentId: binding.agentId, bindingId: binding.id,
            assignmentId: a.id, sourceEventId: event.sourceEventId, kind: "mailbox_updated",
          });
          return old ? undefined : { providerKind: binding.providerKind };
        }));
        if (offered === "cancel") return offered;
        if (offered) {
          if (offered.providerKind === "grok_bot") grokIntakeOfferSignals(db).committed(runId);
          publishAssignmentProgress();
        }
        return "acknowledge" as const;
      },
      settle:async event=>{
        const p=event.payload,b=eventBinding(p),requestId=z.uuid().parse(p.requestId),outcome=z.record(z.string(),z.unknown()).parse(p.outcome);
        const [grokAccept]=provider==="openai_dot"?await db.select({id:dotRunnerOperations.id}).from(dotRunnerOperations).innerJoin(dotAgentBindings,eq(dotAgentBindings.id,b.bindingId)).where(and(eq(dotRunnerOperations.requestId,requestId),eq(dotAgentBindings.providerKind,"grok_bot"),sql`${dotRunnerOperations.command}->>'action' = 'accept'`,sql`${dotRunnerOperations.assignmentId} in (select id from dot_runner_assignments where run_id=${runId}::uuid and binding_id=${b.bindingId}::uuid)`)):[];
        const transition = await db.transaction(async tx=>{
          if(grokAccept)await lockGrokRoutineAcceptance(tx as unknown as Db,b.bindingId);
          // Stop owns the run row before the admission guard. Preserve receipts for late
          // results without granting work, renewing or completing a stopped assignment.
          const [duetRun] = execution.provider.kind === "claude_duet"
            ? await tx.select({ status: heartbeatRuns.status, resultJson: heartbeatRuns.resultJson })
              .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, b.companyId),
                eq(heartbeatRuns.agentId, b.agentId))).for("update")
            : [];
          return withExternalAdmissionGuard(tx,b.companyId,b.agentId,async()=>{
          const [binding]=await tx.execute<Binding>(sql`select ${bindingColumns} from ${bindingTable} where id=${b.bindingId}::uuid for update`);
          if(!binding||execution.provider.kind&&execution.provider.kind!==(provider==="muse"?"muse":binding.providerKind))throw forbidden("Runner operation provider does not match its binding.");
          const a=await eventAssignment(tx,b);
          const [op]=a?await tx.execute<Receipt>(sql`select ${receiptColumns} from ${operationTable} where assignment_id=${a.id}::uuid and request_id=${requestId}::uuid for update`):[];
          if(!a||!op)throw conflict("Runner operation has no reserved receipt.");
          if(provider==="muse"&&op.status==="reserved")throw conflict("Runner operation has no dispatched receipt.");
          if(op.outcome) {
            if(externalOperationDigest("tool",op.outcome)!==externalOperationDigest("tool",outcome))throw conflict("Runner operation result conflicts with its durable receipt.");
            // Receipt and assignment transitions committed together. Replaying
            // the same fact must preserve later work and its original evidence.
            return;
          }
          const retiredRead = provider === "muse" && a.status === "fenced" && op.status === "retired_read";
          if (provider === "muse" && !retiredRead) await notifyExternalAgentSettlement(tx, { companyId: a.companyId, bindingId: a.bindingId });
          if (provider === "openai_dot") await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${a.bindingId}`);
          await tx.execute(sql`update ${operationTable} set status=${provider==="muse"&&outcome.status==="rejected"?"rejected":store.completed},outcome=${JSON.stringify(outcome)}::jsonb,source_event_id=${event.sourceEventId},updated_at=now() where id=${op.id}::uuid`);
          if (retiredRead) return;
          if (binding.providerKind === "claude_duet" && (binding.generation !== a.bindingGeneration || binding.revokedAt
              || duetRun?.status !== "running" || assignmentStopRequested(duetRun.resultJson))) {
            if (a.status === "offered" || a.status === "accepted") {
              if (binding.generation === a.bindingGeneration && !binding.revokedAt && assignmentStopRequested(duetRun?.resultJson ?? null)) {
                await reserveRevocationEvent(tx, a, randomUUID(), { assignmentId: a.id, runId, externalStopConfirmed: false });
              }
              await tx.execute(sql`update ${assignmentTable} set status='fenced' where id=${a.id}::uuid`);
            }
            return;
          }
          const action=op.command.action;
          // Write the assignment once. PostgreSQL re-runs foreign-key checks
          // when a transaction updates a row version it already wrote, so a
          // second UPDATE takes KEY SHARE on the run while this guard is held.
          // Admission locks that run before the guard, and the two deadlock.
          const assignmentChanges=[sql`last_activity_at=now()`];
          if(action==="renew"&&outcome.status==="renewed")assignmentChanges.push(sql`expires_at=${new Date(Number(outcome.expiresAtUnixMs)).toISOString()}::timestamptz`);
          const accepted = a.status!=="fenced" && outcome.status!=="rejected" && action==="accept";
          if(accepted)assignmentChanges.push(sql`status='accepted',${sql.raw(store.acceptedAt)}=now()`);
          if(a.status!=="fenced"&&action==="finish"&&(provider==="muse"?outcome.status!=="rejected":outcome.status==="completed"))assignmentChanges.push(sql`status='settled',${sql.raw(provider==="muse"?"accepted_result_at":"settled_at")}=now()`);
          await tx.execute(sql`update ${assignmentTable} set ${sql.join(assignmentChanges,sql`,`)} where id=${a.id}::uuid`);
          if(binding?.providerKind==="grok_bot"&&a.status!=="fenced"&&action==="finish"&&outcome.status==="completed")await grokRoutineService(tx as unknown as Db).settleWorkNotifications(a.companyId,a.bindingId,a.id);
          if(provider==="muse") {
            if(action==="consume_input"&&outcome.status==="consumed") {
              const command=commandSchema.parse(op.command);
              if(outcome.requestId!==command.input.requestId||outcome.inputDigest!==command.input.inputDigest)throw conflict("Native input receipt does not match this exact request and digest.");
              await tx.execute(sql`update muse_input_deliveries set consumed_at=now(),continuation_receipt_id=${z.uuid().parse(op.continuationReceiptId)}::uuid where assignment_id=${a.id}::uuid and request_id=${String(command.input.requestId)} and turn_id=${a.turnId} and input_digest=${String(command.input.inputDigest)}`);
            }
            const [unknown]=await tx.execute(sql`select 1 from ${operationTable} where assignment_id=${a.id}::uuid and status in ('unknown','dispatched','pending') limit 1`);
            await tx.execute(sql`update external_agent_holds set native_effects_unknown=${!!unknown},released_at=case when not worker_unknown and ${!unknown} then now() else null end,updated_at=now() where provider='muse' and assignment_id=${a.id}::uuid`);
          }
          if(action==="tool")await tx.execute(sql`insert into ${mailboxTable} (company_id,binding_id,binding_generation,assignment_id,kind,source_event_id,"references") values (${a.companyId}::uuid,${a.bindingId}::uuid,${a.bindingGeneration},${a.id}::uuid,'operation_result',${event.sourceEventId},${JSON.stringify({assignmentId:a.id,requestId})}::jsonb) on conflict do nothing`);
          // Muse reserves its claimant before Runner acceptance. Announce the
          // committed transition once, including when a receipt is replayed.
          const refresh = accepted && (provider === "muse"
            ? a.status === "claimed" && outcome.status === "accepted"
            : a.status === "offered");
          const finished = action === "finish" && a.status === "accepted" && outcome.status === "completed";
          return { refresh, finished, offeredAt: a.offeredAt, receiptId: op.id };
          });
        });
        if (transition) receiptSignals.committed(transition.receiptId);
        if (transition && provider === "muse" && (transition.refresh || transition.finished)) {
          recordMuseHandoff(transition.refresh ? "accepted" : "result", runId, transition.offeredAt);
        }
        if (transition?.refresh) publishAssignmentProgress();
      },
      inputAvailable:async event=>{
        if(provider!=="muse")throw forbidden("Dot runtime questions remain disabled.");
        const p=event.payload,b=eventBinding(p),requestId=z.string().min(1).max(200).parse(p.requestId),turnId=z.literal(b.turnId).parse(p.turnId),inputDigest=z.string().regex(/^sha256:[a-f0-9]{64}$/).parse(p.inputDigest),response=z.record(z.string(),z.unknown()).parse(p.response);
        if(inputDigest!==digestPaperclipSemanticContent({requestId,turnId,response}))throw conflict("Input digest does not match its canonical response.");
        await db.transaction(tx=>withExternalAdmissionGuard(tx,b.companyId,b.agentId,async()=>{
          const binding=await currentBinding(tx,b.bindingId,b.bindingGeneration);await assertCurrentAuthority(tx,binding);
          const a=await eventAssignment(tx,b);if(!a||a.status==="fenced")throw forbidden("Input target authority unavailable.");
          const [old]=await tx.execute<{inputDigest:string;turnId:string}>(sql`select input_digest as "inputDigest",turn_id as "turnId" from muse_input_deliveries where assignment_id=${a.id}::uuid and request_id=${requestId}`);
          if(old&&(old.inputDigest!==inputDigest||old.turnId!==turnId))throw conflict("Input delivery changed its immutable digest.");
          await tx.execute(sql`insert into muse_input_deliveries (company_id,assignment_id,request_id,turn_id,input_digest,response,source_event_id) values (${a.companyId}::uuid,${a.id}::uuid,${requestId},${turnId},${inputDigest},${JSON.stringify(response)}::jsonb,${event.sourceEventId}) on conflict do nothing`);
          await tx.execute(sql`insert into ${mailboxTable} (company_id,binding_id,binding_generation,assignment_id,kind,source_event_id,"references") values (${a.companyId}::uuid,${a.bindingId}::uuid,${a.bindingGeneration},${a.id}::uuid,'input_available',${event.sourceEventId},${JSON.stringify({assignmentId:a.id,requestId,turnId,inputDigest})}::jsonb) on conflict do nothing`);
        }));
      },
    };
  }
  async function operationStatus(subject:S,assignmentId:string,requestId:string) {
    const authorized = await identity.authorize(subject,assignmentId,true);
    const [row]=await db.execute<Receipt>(sql`select ${receiptColumns} from ${operationTable} where assignment_id=${assignmentId}::uuid and request_id=${requestId}::uuid`);
    // Only a scoped, authenticated receipt lookup can prove the operation was absent.
    // A generic conflict is insufficient evidence for replay after a lost request.
    if (!row) throw conflict("Operation does not exist.", provider === "muse" ? { code: "muse_operation_not_found" } : undefined);
    if(provider==="openai_dot"&&row.outcome){const a=await assignment(db,assignmentId);const [binding]=a?await db.select({providerKind:dotAgentBindings.providerKind}).from(dotAgentBindings).where(eq(dotAgentBindings.id,a.bindingId)):[];if(binding?.providerKind==="grok_bot")await db.update(dotRunnerOperations).set({observedAt:new Date()}).where(eq(dotRunnerOperations.id,row.id));}
    if (!row.outcome) return { status: row.status, requestId };
    const current = authorized.binding.providerKind === "claude_duet"
      ? await identity.authorize(subject, assignmentId, true) : authorized;
    return observedOutcome(row.outcome, row, current);
  }
  return {
    operation, operationStatus, feedbackConsume, museOfferDelivery, port,
    submitInlineGrokReport: (subject:S, assignmentId:string, requestId:string, report:Record<string,unknown>, wait?:NativeOperationOptions) =>
      operation(subject, assignmentId, requestId, "tool", report, undefined, wait),
    revokeRun:async(runId:string)=>{await ports.get(runId)?.revoke?.().catch(()=>{});},
  };
}
