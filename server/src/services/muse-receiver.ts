import {
  isReturningMuseReceiver, MUSE_CONTACT_PERSISTENCE_LAG_MS as PERSISTENCE_LAG_MS,
  canWaitForMuseDispatch, museExternalAgents, notifyMuseContactVerification, notifyWaitingMuseRuns, observeMuseBindingSettlement,
  type ExternalAdmissionTransaction,
} from "../modules/external-agents/index.js";
import { recordMuseHandoff } from "./muse-handoff-timing.js";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { museAgentBindings as bindings, museMailboxItems as mailbox, museRunnerAssignments as assignments, museReceiverContactBuckets as buckets, externalAgentHolds as holds, type Db } from "@paperclipai/db";
import { assertMuseCurrentAuthority, inspectMuseConnectionCredential, museIdentity, museStopControlBoundaryIds, hasMuseStopControlAccess } from "./muse-identity.js";
import { canConfigureAgentConnection } from "../modules/agent-lifecycle/index.js";
import { HttpError } from "../errors.js";
const instances=new WeakMap<Db,ReturnType<typeof createReceiver>>();
const RETURN_DISPATCH_WINDOW_MS = 2_000;
export function museReceiver(db:Db) {let receiver=instances.get(db);if(!receiver){receiver=createReceiver(db);instances.set(db,receiver);}return receiver;}
function createReceiver(db:Db) {
  const replicaId=randomUUID();
  const pending=new Map<string,{companyId:string;bindingId:string;bindingGeneration:number;bucketAt:Date;firstAt:Date;lastAt:Date;contacts:number;gapsAtMostSevenSeconds:number;maxGapMs:number;timestamps:string[];incomplete:boolean}>();
  const previous=new Map<string,number>();
  let flushPromise:Promise<void>|undefined;
  function upsertBucket(tx:Pick<Db,"insert">,bucket:typeof buckets.$inferInsert) {
    return tx.insert(buckets).values(bucket).onConflictDoUpdate({target:[buckets.bindingId,buckets.bindingGeneration,buckets.replicaId,buckets.bucketAt],set:{
      firstAt:sql`least(${buckets.firstAt}, excluded.first_at)`,lastAt:sql`greatest(${buckets.lastAt}, excluded.last_at)`,
      contacts:sql`${buckets.contacts}+excluded.contacts`,
      gapsAtMostSevenSeconds:sql`${buckets.gapsAtMostSevenSeconds}+excluded.gaps_at_most_seven_seconds`,
      maxGapMs:sql`greatest(${buckets.maxGapMs}, excluded.max_gap_ms)`,
      timestamps:sql`(select coalesce(jsonb_agg(to_jsonb(value) order by value), '[]'::jsonb) from (
        select value from (
          select jsonb_array_elements_text(${buckets.timestamps}) as value
          union all select jsonb_array_elements_text(excluded.timestamps)
        ) combined order by value desc limit 60
      ) bounded)`,
      incomplete:sql`${buckets.incomplete} or excluded.incomplete or (jsonb_array_length(${buckets.timestamps}) + jsonb_array_length(excluded.timestamps) > 60)`,
    }});
  }
  async function flush() {
    if(flushPromise)return flushPromise;
    flushPromise=(async()=>{
      const batch=[...pending.entries()];pending.clear();
      for(const [key,bucket]of batch) {
        try {
          const current=await db.transaction(async tx=>{
            const [current]=await tx.select().from(bindings).where(and(eq(bindings.id,bucket.bindingId),eq(bindings.generation,bucket.bindingGeneration),isNull(bindings.revokedAt))).for("update");
            // A delayed batch can win the stale-to-fresh transition on another replica.
            if (current && isReturningMuseReceiver(current, Date.now(), bucket.lastAt)) await notifyWaitingMuseRuns(tx, current);
            if(current?.pairedAt&&!current.verifiedReplyAt&&!current.challengeHash)await notifyMuseContactVerification(tx,{companyId:current.companyId,bindingId:current.id,generation:current.generation},"contact-persist");
            await upsertBucket(tx,{...bucket,replicaId});
            await tx.update(bindings).set({receiverContactAt:sql`greatest(${bindings.receiverContactAt},${bucket.lastAt.toISOString()}::timestamptz)`}).where(and(eq(bindings.id,bucket.bindingId),eq(bindings.generation,bucket.bindingGeneration)));
            return current;
          });
          if(current?.pairedAt&&!current.verifiedReplyAt&&!current.challengeHash) {
            const {museRunnerBroker}=await import("./muse-runner-broker.js");
            await museRunnerBroker(db).verify(current.companyId,current.agentId,{bindingId:current.id,generation:current.generation,expectedRevision:current.revision}).catch(()=>{});
          }
        } catch {
          const newer=pending.get(key);
          if(newer){newer.firstAt=bucket.firstAt;newer.contacts+=bucket.contacts;newer.timestamps=[...bucket.timestamps,...newer.timestamps].slice(-60);newer.incomplete=true;}
          else pending.set(key,{...bucket,incomplete:true});
        }
      }
    })().finally(()=>{flushPromise=undefined;});return flushPromise;
  }
  function recordPublicContact(b: typeof bindings.$inferSelect, now: number) {
    const key = `${b.id}:${b.generation}:${Math.floor(now / PERSISTENCE_LAG_MS)}`;
    const gap = previous.has(b.id) ? now - previous.get(b.id)! : 0;
    previous.set(b.id, now);
    let bucket = pending.get(key);
    if (!bucket) {
      bucket = { companyId: b.companyId, bindingId: b.id, bindingGeneration: b.generation,
        bucketAt: new Date(Math.floor(now / PERSISTENCE_LAG_MS) * PERSISTENCE_LAG_MS),
        firstAt: new Date(now), lastAt: new Date(now), contacts: 0,
        gapsAtMostSevenSeconds: 0, maxGapMs: 0, timestamps: [], incomplete: false };
      pending.set(key, bucket);
    }
    bucket.contacts++; bucket.lastAt = new Date(now);
    if (gap > 0 && gap <= 7000) bucket.gapsAtMostSevenSeconds++;
    bucket.maxGapMs = Math.max(bucket.maxGapMs, gap);
    bucket.timestamps.push(new Date(now).toISOString());
    if (bucket.timestamps.length > 60) {
      bucket.timestamps.shift();
      bucket.incomplete = true;
    }
  }
  /** A public binding reference is presence evidence, never worker authority. */
  async function signal(bindingId: string, expectedResource?:string) {
    const idle = { version: 1 as const, signal: null };
    const unavailable = () => new HttpError(410, "Muse receiver is unavailable.");
    let notified: { runId: unknown; offeredAt: Date; attempt: number } | undefined;
    let persistedContactAt: number | undefined;
    let contacted: typeof bindings.$inferSelect | undefined;
    type SignalResult = { version: 1; signal: { reference: string } | null } | { expired: typeof bindings.$inferSelect };
    const deadline = performance.now() + RETURN_DISPATCH_WINDOW_MS;
    let observation: ReturnType<typeof observeMuseBindingSettlement> | undefined;
    type Binding = typeof bindings.$inferSelect;
    type Access = SignalResult | { pending: true } | { stopOnly: boolean; ready: boolean };

    async function authority(tx: ExternalAdmissionTransaction, current: Binding): Promise<Access> {
      if (current.qualificationExpiresAt && current.qualificationExpiresAt <= new Date()) {
        return { expired: current };
      }
      let agent;
      let hasActiveCredential = false;
      try {
        const credential=await inspectMuseConnectionCredential(tx,current,expectedResource);
        if(credential.state==="pending") {
          await assertMuseCurrentAuthority(tx,current,true,true);
          return { pending: true };
        }
        if(credential.state!=="active")throw unavailable();
        hasActiveCredential = true;
        // The binding row lock serializes authority changes; this keeps the
        // current-agent check without rereading the OAuth grant and refresh.
        agent=await assertMuseCurrentAuthority(tx,current,true,true);
      }
      catch(error) {
        const deadlineElapsed = current.qualificationExpiresAt && current.qualificationExpiresAt <= new Date();
        if (hasActiveCredential && !deadlineElapsed && error instanceof HttpError && error.status === 403) {
          // Current authority can be restored. A 410 would disable the installed detector.
          throw new HttpError(403, "Muse receiver is unavailable.");
        }
        if (error instanceof HttpError && [401, 403, 404, 410].includes(error.status)) throw unavailable();
        throw error;
      }
      // Pausing suppresses ordinary work, while the worker still needs its
      // exact stop boundary to quiesce and report through authenticated control.
      const disabled=!await museIdentity(db).enabled(tx);
      if(disabled&&!await hasMuseStopControlAccess(tx,current))return idle;
      const stopOnly = disabled || (agent.status === "paused" && !canConfigureAgentConnection(agent));
      const ready = !stopOnly && agent.status !== "paused" && agent.lifecycleState === "ready" && agent.noLifecycleHolds;
      return { stopOnly, ready };
    }

    function mailboxScope(current: Binding) {
      return and(eq(mailbox.companyId, current.companyId), eq(mailbox.bindingId, current.id),
        eq(mailbox.bindingGeneration, current.generation));
    }

    function unread(current: Binding) {
      return and(mailboxScope(current), sql`${mailbox.id} > ${current.workerCursor}`);
    }

    async function nextItem(tx: ExternalAdmissionTransaction, current: Binding, stopOnly: boolean) {
      const now = Date.now();
      const at = new Date(now).toISOString();
      const boundaries = tx.select({ boundary: holds.stopBoundary }).from(holds)
        .where(inArray(holds.id, museStopControlBoundaryIds(tx, current)));
      const currentAssignment = sql`${assignments.bindingId} = ${current.id} and ${assignments.bindingGeneration} = ${current.generation}
        and ${assignments.companyId} = ${current.companyId} and ${assignments.agentId} = ${current.agentId}
        and ${assignments.expiresAt} > ${at}::timestamptz`;
      const liveOffer = sql`${currentAssignment} and ${assignments.status} = 'offered' and ${assignments.claimedAt} is null
        and ${assignments.nativeAcceptedAt} is null and ${assignments.acceptBy} > ${at}::timestamptz`;
      const awaitingDecision = tx.select({ id: assignments.id }).from(assignments)
        .innerJoin(mailbox, and(eq(mailbox.assignmentId, assignments.id), mailboxScope(current), eq(mailbox.kind, "assignment"),
          sql`${mailbox.references}->>'offerPresented' = 'true'`))
        .where(liveOffer);
      const challengeLive = !!current.challengeHash && !!current.challengeExpiresAt && current.challengeExpiresAt.getTime() > now;
      // Signal the newest eligible reference. The private mailbox still drains
      // oldest first, including all older controls and unprocessed corrections.
      // Once the worker acknowledges a batch, its continuation owns any
      // unaccepted offer. A signal behind that cursor would wake an empty inbox.
      const [item] = await tx.select({ item: mailbox }).from(mailbox).leftJoin(assignments, eq(assignments.id, mailbox.assignmentId))
        .where(and(unread(current),
          stopOnly
            ? and(eq(mailbox.kind, "authority_revoked"), inArray(sql`${mailbox.references}->'boundary'`, boundaries))
            : and(sql`(${mailbox.kind} in ('authority_revoked', 'readiness_challenge') or not exists (${awaitingDecision}))`,
              sql`((${mailbox.kind} in ('assignment', 'follow_up') and ${liveOffer})
              or (${mailbox.kind} = 'follow_up' and ${currentAssignment} and ${assignments.status} = 'accepted')
              or (${mailbox.kind} = 'readiness_challenge' and ${challengeLive}
                and encode(sha256(convert_to(${mailbox.references}->>'nonce','UTF8')),'hex') = ${current.challengeHash})
              or ${mailbox.kind} not in ('assignment','follow_up','readiness_challenge'))`)))
        .orderBy(desc(mailbox.id)).limit(1);
      return item?.item;
    }

    async function signalItem(tx: ExternalAdmissionTransaction, current: Binding, item: typeof mailbox.$inferSelect, ready: boolean) {
      if ((item.kind === "assignment" || item.kind === "follow_up") && (!ready || current.status !== "ready" ||
          !current.verifiedReplyAt || !await museExternalAgents(db).canSignalWork(tx, current, item))) {
        const [stop] = await tx.select().from(mailbox).where(and(unread(current), eq(mailbox.kind, "authority_revoked")))
          .orderBy(desc(mailbox.id)).limit(1);
        if (!stop) return idle;
        item = stop;
      }
      const now = Date.now();
      const rearm = !item.signalNotifiedAt || item.signalNotifiedAt.getTime() <= now - 30_000;
      const attempt = item.signalAttempt + (rearm ? 1 : 0);
      if (rearm) await tx.update(mailbox).set({ signalAttempt: attempt, signalNotifiedAt: new Date(now) }).where(eq(mailbox.id, item.id));
      if (rearm && item.kind === "assignment") {
        notified = { runId: item.references.runId, offeredAt: item.createdAt, attempt };
      }
      // UUID-bearing event identity prevents enumeration of global mailbox IDs.
      const reference = "sha256:" + createHash("sha256").update(`${current.id}:${current.generation}:${item.sourceEventId}:${attempt}`).digest("hex");
      return { version: 1 as const, signal: { reference } };
    }

    const activeBinding = and(eq(bindings.id, bindingId), isNull(bindings.revokedAt));
    const recordContact = () => db.transaction<SignalResult>(async tx => {
      const [current] = await tx.select().from(bindings).where(activeBinding).for("update");
      if (!current?.pairedAt) throw unavailable();
      const access = await authority(tx, current);
      if ("pending" in access) {
        contacted = current;
        return idle;
      }
      if (!("stopOnly" in access)) return access;
      const { stopOnly, ready } = access;
      // A stop-only check must not make a parked queue eligible via a later flush.
      if (!stopOnly) contacted = current;
      const returning = isReturningMuseReceiver(current, Date.now());
      let queued = false;
      if(!stopOnly&&(!current.receiverContactAt||returning)) {
        const now=Date.now(),at=new Date(now),bucketAt=new Date(Math.floor(now/PERSISTENCE_LAG_MS)*PERSISTENCE_LAG_MS);
        const bucket={companyId:current.companyId,bindingId:current.id,bindingGeneration:current.generation,replicaId,
          bucketAt,firstAt:at,lastAt:at,contacts:1,gapsAtMostSevenSeconds:0,maxGapMs:0,timestamps:[at.toISOString()],incomplete:false};
        if(current.pairedAt&&!current.verifiedReplyAt&&!current.challengeHash)
          await notifyMuseContactVerification(tx,{companyId:current.companyId,bindingId:current.id,generation:current.generation},"contact-persist");
        if (returning) queued = await notifyWaitingMuseRuns(tx, current);
        await upsertBucket(tx,bucket);
        await tx.update(bindings).set({receiverContactAt:at}).where(and(eq(bindings.id,current.id),eq(bindings.generation,current.generation)));
        persistedContactAt=now;
      }
      const item = await nextItem(tx, current, stopOnly);
      if (item) return signalItem(tx, current, item, ready);
      if (queued && ready && performance.now() < deadline && await canWaitForMuseDispatch(tx, current)) {
        observation = observeMuseBindingSettlement(db, current.companyId, current.id);
      }
      return idle;
    });

    const recheckOffer = (prior: Binding) => db.transaction<SignalResult | undefined>(async tx => {
      const [current] = await tx.select().from(bindings).where(activeBinding).for("update", { skipLocked: true });
      if (!current) {
        const [busy] = await tx.select({ id: bindings.id }).from(bindings).where(activeBinding);
        if (busy) return idle;
        throw unavailable();
      }
      if (!current.pairedAt) throw unavailable();
      if (prior.generation !== current.generation || prior.companyId !== current.companyId ||
          prior.agentId !== current.agentId || prior.operatorId !== current.operatorId || prior.grantId !== current.grantId) return idle;
      const access = await authority(tx, current);
      if ("pending" in access) return idle;
      if (!("stopOnly" in access)) return access;
      const item = await nextItem(tx, current, access.stopOnly);
      if (!item) return access.ready ? undefined : idle;
      if (item.kind !== "authority_revoked" && item.kind !== "assignment" && item.kind !== "follow_up") return idle;
      return signalItem(tx, current, item, access.ready && !!current.receiverContactAt && !isReturningMuseReceiver(current, Date.now()));
    });

    let result: SignalResult;
    try {
      result = await recordContact();
      if (contacted && persistedContactAt !== undefined) previous.set(contacted.id, persistedContactAt);
      if (observation && contacted) {
        do {
          await observation.wait(Math.max(0, Math.ceil(deadline - performance.now())));
          const offer = await recheckOffer(contacted);
          if (offer) {
            result = offer;
            break;
          }
        } while (performance.now() < deadline);
      }
    } finally {
      observation?.unsubscribe();
    }
    if ("expired" in result) {
      // Release the binding lock before entering the normal revocation guard.
      const { expired } = result;
      const { museRunnerBroker } = await import("./muse-runner-broker.js");
      await museRunnerBroker(db).endQualification({ companyId: expired.companyId, agentId: expired.agentId,
        bindingId: expired.id, qualificationId: expired.qualificationId!, operatorId: expired.operatorId });
      throw unavailable();
    }
    if (notified) recordMuseHandoff("signal", notified.runId, notified.offeredAt, notified.attempt);
    if (contacted && persistedContactAt !== undefined) {
      if (contacted.pairedAt && !contacted.verifiedReplyAt && !contacted.challengeHash) {
        // Try once on the first committed contact. Durable maintenance owns
        // retries, so more public polls cannot force repeated verification.
        const {museRunnerBroker}=await import("./muse-runner-broker.js");
        await museRunnerBroker(db).verify(contacted.companyId, contacted.agentId, {
          bindingId:contacted.id, generation:contacted.generation, expectedRevision:contacted.revision,
        }).catch(()=>{});
      }
    } else if (contacted) {
      recordPublicContact(contacted, Date.now());
    }
    return result;
  }
  let timer:NodeJS.Timeout|undefined;
  function start() {if(timer)return;timer=setInterval(()=>void flush().catch(()=>{}),PERSISTENCE_LAG_MS);timer.unref();}
  async function stop() {if(timer)clearInterval(timer);timer=undefined;await flush();}
  return {signal,flush,start,stop,persistenceLagMs:PERSISTENCE_LAG_MS};
}
