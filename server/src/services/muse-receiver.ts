import { notifyMuseContactVerification } from "../modules/external-agents/index.js";
import { recordMuseHandoff } from "./muse-handoff-timing.js";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { museAgentBindings as bindings, museMailboxItems as mailbox, museRunnerAssignments as assignments, museReceiverContactBuckets as buckets, externalAgentHolds as holds, type Db } from "@paperclipai/db";
import { assertMuseCurrentAuthority, inspectMuseConnectionCredential, museIdentity, museStopControlBoundaryIds, hasMuseStopControlAccess } from "./muse-identity.js";
import { canConfigureAgentConnection } from "../modules/agent-lifecycle/index.js";
import { HttpError } from "../errors.js";
const PERSISTENCE_LAG_MS=30_000;
const instances=new WeakMap<Db,ReturnType<typeof createReceiver>>();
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
        ) combined order by value limit 60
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
            const [current]=await tx.select().from(bindings).where(and(eq(bindings.id,bucket.bindingId),eq(bindings.generation,bucket.bindingGeneration),isNull(bindings.revokedAt)));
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
          if(newer){newer.firstAt=bucket.firstAt;newer.contacts+=bucket.contacts;newer.timestamps=[...bucket.timestamps,...newer.timestamps].slice(0,60);newer.incomplete=true;}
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
    if (bucket.timestamps.length < 60) bucket.timestamps.push(new Date(now).toISOString());
    else bucket.incomplete = true;
  }
  /** A public binding reference is presence evidence, never worker authority. */
  async function signal(bindingId: string, expectedResource?:string) {
    const idle = { version: 1 as const, signal: null };
    const unavailable = () => new HttpError(410, "Muse receiver is unavailable.");
    let notified: { runId: unknown; offeredAt: Date; attempt: number } | undefined;
    let firstContactAt: number | undefined;
    const [candidate] = await db.select().from(bindings).where(eq(bindings.id, bindingId));
    if (!candidate || candidate.revokedAt || !candidate.pairedAt) throw unavailable();
    if (candidate.qualificationExpiresAt && candidate.qualificationExpiresAt <= new Date()) {
      const { museRunnerBroker } = await import("./muse-runner-broker.js");
      await museRunnerBroker(db).endQualification({ companyId: candidate.companyId, agentId: candidate.agentId,
        bindingId: candidate.id, qualificationId: candidate.qualificationId!, operatorId: candidate.operatorId });
      throw unavailable();
    }
    let contacted: typeof bindings.$inferSelect | undefined;
    const result = await db.transaction(async tx => {
      const [current] = await tx.select().from(bindings).where(and(eq(bindings.id, candidate.id),
        eq(bindings.generation, candidate.generation), isNull(bindings.revokedAt))).for("update");
      if (!current) throw unavailable();
      let agent;
      try {
        const credential=await inspectMuseConnectionCredential(tx,current,expectedResource);
        if(credential.state==="pending") {
          await assertMuseCurrentAuthority(tx,current,true,true);contacted=current;return idle;
        }
        if(credential.state!=="active")throw unavailable();
        // The binding row lock serializes authority changes; this keeps the
        // current-agent check without rereading the OAuth grant and refresh.
        agent=await assertMuseCurrentAuthority(tx,current,true,true);
      }
      catch(error) {
        // Infrastructure failures must not permanently uninstall a healthy hook.
        if (error instanceof HttpError && [401, 403, 404, 410].includes(error.status)) throw unavailable();
        throw error;
      }
      contacted = current;
      // Pausing suppresses ordinary work, while the worker still needs its
      // exact stop boundary to quiesce and report through authenticated control.
      const disabled=!await museIdentity(db).enabled();
      if(disabled&&!await hasMuseStopControlAccess(tx,current))return idle;
      const stopOnly = disabled || (agent.status === "paused" && !canConfigureAgentConnection(agent));
      if(!stopOnly&&!current.receiverContactAt) {
        const now=Date.now(),at=new Date(now),bucketAt=new Date(Math.floor(now/PERSISTENCE_LAG_MS)*PERSISTENCE_LAG_MS);
        const bucket={companyId:current.companyId,bindingId:current.id,bindingGeneration:current.generation,replicaId,
          bucketAt,firstAt:at,lastAt:at,contacts:1,gapsAtMostSevenSeconds:0,maxGapMs:0,timestamps:[at.toISOString()],incomplete:false};
        if(current.pairedAt&&!current.verifiedReplyAt&&!current.challengeHash)
          await notifyMuseContactVerification(tx,{companyId:current.companyId,bindingId:current.id,generation:current.generation},"contact-persist");
        await upsertBucket(tx,bucket);
        await tx.update(bindings).set({receiverContactAt:at}).where(and(eq(bindings.id,current.id),eq(bindings.generation,current.generation)));
        firstContactAt=now;
      }
      const now = Date.now();
      const at = new Date(now).toISOString();
      const boundaries = tx.select({ boundary: holds.stopBoundary }).from(holds)
        .where(inArray(holds.id, museStopControlBoundaryIds(tx, current)));
      const scope = and(eq(mailbox.companyId, current.companyId), eq(mailbox.bindingId, current.id),
        eq(mailbox.bindingGeneration, current.generation));
      const liveOffer = sql`${assignments.bindingId} = ${current.id} and ${assignments.bindingGeneration} = ${current.generation}
        and ${assignments.companyId} = ${current.companyId} and ${assignments.agentId} = ${current.agentId}
        and ${assignments.status} = 'offered' and ${assignments.claimedAt} is null
        and ${assignments.acceptBy} > ${at}::timestamptz and ${assignments.expiresAt} > ${at}::timestamptz`;
      const challengeLive = !!current.challengeHash && !!current.challengeExpiresAt && current.challengeExpiresAt.getTime() > now;
      // Signal the newest eligible reference. The private mailbox still drains
      // oldest first, including all older controls and unprocessed corrections.
      const unreadId = tx.select({ id: mailbox.id }).from(mailbox).leftJoin(assignments, eq(assignments.id, mailbox.assignmentId))
        .where(and(scope, sql`${mailbox.id} > ${current.workerCursor}`,
          stopOnly
            ? and(eq(mailbox.kind, "authority_revoked"), inArray(sql`${mailbox.references}->'boundary'`, boundaries))
            : sql`((${mailbox.kind} = 'assignment' and ${liveOffer})
              or (${mailbox.kind} = 'readiness_challenge' and ${challengeLive}
                and encode(sha256(convert_to(${mailbox.references}->>'nonce','UTF8')),'hex') = ${current.challengeHash})
              or ${mailbox.kind} not in ('assignment','readiness_challenge'))`))
        .orderBy(desc(mailbox.id)).limit(1);
      // A lost offer can rearm beyond the worker cursor. Start at the unique
      // live assignment. The cursor index can find the latest offer cheaply,
      // but filtering by assignment_id first can scan the entire history.
      // Check its identity and fall back to an exact search for a late replay.
      const liveOfferId = sql`select coalesce((
          select recent.id from (
            select ${mailbox.id}, ${mailbox.assignmentId} from ${mailbox} where ${scope}
              and ${mailbox.kind} = 'assignment' order by ${mailbox.id} desc limit 1
          ) recent where recent.assignment_id = ${assignments.id}
        ), (
          select ${mailbox.id} from ${mailbox} where ${scope} and ${mailbox.assignmentId} = ${assignments.id}
            and ${mailbox.kind} = 'assignment' order by ${mailbox.id} desc limit 1
        )) from ${assignments} where ${liveOffer} limit 1`;
      const selectedId = stopOnly ? sql`(${unreadId})` : sql`coalesce((${unreadId}), (${liveOfferId}))`;
      const [item] = await tx.select({ item: mailbox }).from(mailbox)
        .where(and(scope, sql`${mailbox.id} = ${selectedId}`)).limit(1);
      if (!item) return idle;
      const rearm = !item.item.signalNotifiedAt || item.item.signalNotifiedAt.getTime() <= now - 30_000;
      const attempt = item.item.signalAttempt + (rearm ? 1 : 0);
      if (rearm) await tx.update(mailbox).set({ signalAttempt: attempt, signalNotifiedAt: new Date(now) }).where(eq(mailbox.id, item.item.id));
      if (rearm && item.item.kind === "assignment") {
        notified = { runId: item.item.references.runId, offeredAt: item.item.createdAt, attempt };
      }
      // UUID-bearing event identity prevents enumeration of global mailbox IDs.
      const reference = "sha256:" + createHash("sha256").update(`${current.id}:${current.generation}:${item.item.sourceEventId}:${attempt}`).digest("hex");
      return { version: 1 as const, signal: { reference } };
    });
    if (notified) recordMuseHandoff("signal", notified.runId, notified.offeredAt, notified.attempt);
    if (contacted && firstContactAt !== undefined) {
      previous.set(contacted.id, firstContactAt);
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
