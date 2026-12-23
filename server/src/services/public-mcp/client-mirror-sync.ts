import { mcpClientMirrorClientPages, mcpClientMirrorDevicePages } from "./client-mirror-pages.js";
import { getCloudRuntimeIdentity, onCloudRuntimeIdentityChange } from "../cloud-runtime-identity.js";
import { resolveLiveOrigin, type LiveOrigin } from "../live-origin.js";
import { mcpDeviceStatusEntrySchema,mcpDeviceStatusFingerprint,mcpDeviceStatusGeneration,mcpDeviceStatusKeyId } from "./device-status-contract.js";
import { deriveLocalEncryptedInstanceSecret } from "../../secrets/local-encrypted-provider.js";
import { prepareMcpClientMutation } from "./client-mirror-mutations.js";
import { installMcpDeviceCutover } from "./device-cutover.js";
import { prepareMcpClientMirrorPolicy } from "./client-mirror-mutations.js";
import { inArray, and, eq, gt, lte, sql } from "drizzle-orm";
import { mcpOauthClients as clients,mcpOauthDeviceRequests as devices, mcpOauthClientMirrorState as state, mcpOauthClientChanges as changes, type Db } from "@paperclipai/db";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
  createCloudStackJwsClient,
} from "../cloud-stack-jws.js";
import {
  getCachedMcpBrokerIdentity,
  resolveMcpBrokerClient,
  sameMcpBrokerIdentity,
  subscribeMcpBrokerReadiness,
  type McpBrokerClient,
} from "../mcp-broker-plugin.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { instanceSettingsService } from "../instance-settings.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { mcpClientMirrorGeneration, mcpClientMirrorReceiptSchema, mcpClientMirrorResponseSchema, mcpMirroredClientSchema,
  type McpClientMirrorChange, type McpClientMirrorRequest, type McpClientMirrorReceipt } from "./client-mirror-contract.js";

export function sameMcpClientMirrorReceipt(left:McpClientMirrorReceipt,right:McpClientMirrorReceipt){
  return left.version===right.version&&left.instanceId===right.instanceId&&left.origin===right.origin
    &&left.revision===right.revision&&left.enabled===right.enabled&&left.generation===right.generation
    &&left.dotProfile===right.dotProfile&&left.frontDoor===right.frontDoor&&(left.authorizationOrigin??left.origin)===(right.authorizationOrigin??right.origin)
    &&left.deviceStatus?.keyId===right.deviceStatus?.keyId&&left.deviceStatus?.generation===right.deviceStatus?.generation
    &&left.deviceStatus?.count===right.deviceStatus?.count;
}

const BASE_RETRY_MS = 5_000;
const MAX_TRANSIENT_RETRY_MS = 300_000;
const MAX_UNSUPPORTED_RETRY_MS = 900_000;

function isUnsupportedBrokerEndpointError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (typeof CloudStackJwsError === "function" && error instanceof CloudStackJwsError) {
    return error.status === 404 || error.status === 501;
  }
  const candidate = error as { name?: unknown; status?: unknown };
  return (candidate.name === "CloudStackJwsError" || candidate.name === "PaperclipCloudConnectorError")
    && (candidate.status === 404 || candidate.status === 501);
}

function connectorRetryAt(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  if (typeof CloudStackJwsError === "function" && error instanceof CloudStackJwsError) {
    return error.retryAt;
  }
  const candidate = error as { name?: unknown; retryAt?: unknown };
  return (candidate.name === "CloudStackJwsError" || candidate.name === "PaperclipCloudConnectorError")
    && typeof candidate.retryAt === "number"
    ? candidate.retryAt
    : undefined;
}

function nextClientMirrorRetryAt(consecutiveFailures: number, error: unknown, now = Date.now()): number {
  const unsupported = isUnsupportedBrokerEndpointError(error);
  const maxDelayMs = unsupported ? MAX_UNSUPPORTED_RETRY_MS : MAX_TRANSIENT_RETRY_MS;
  const factor = unsupported ? 4 : 2;
  const exponent = Math.min(Math.max(0, consecutiveFailures - 1), 8);
  let delayMs = Math.min(maxDelayMs, BASE_RETRY_MS * factor ** exponent);
  const advised = connectorRetryAt(error);
  if (advised !== undefined && Number.isFinite(advised) && advised > now) {
    delayMs = Math.min(maxDelayMs, Math.max(delayMs, advised - now));
  }
  return now + delayMs;
}

export function startMcpClientMirrorSync(db: Db, coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>,"register">,
  originSource: LiveOrigin<string | undefined>, input: {authorizationOrigin?:string;instanceId?:string;publish?:(request:McpClientMirrorRequest)=>Promise<unknown>;workerManager?:PluginWorkerManager|null} = {}) {
  const startupConfig = cloudStackAuthConfigFromEnv();
  const startupStackClient = startupConfig ? createCloudStackJwsClient({ config: startupConfig }) : undefined;
  let activeInstanceId: string | undefined = input.instanceId ?? getCachedMcpBrokerIdentity(db, { workerManager: input.workerManager, method: "syncMcpClientMirror" })?.instanceId ?? startupConfig?.instanceId;
  const getInstanceId = () => {
    if (input.instanceId) return input.instanceId;
    const cachedPlugin = getCachedMcpBrokerIdentity(db, { workerManager: input.workerManager, method: "syncMcpClientMirror" });
    if (cachedPlugin) return cachedPlugin.instanceId;
    if (activeInstanceId) return activeInstanceId;
    try {
      return cloudStackAuthConfigFromEnv()?.instanceId ?? startupConfig?.instanceId;
    } catch {
      return startupConfig?.instanceId;
    }
  };
  let pending = true,deferredUntilBrokerReady=false,refreshPublished=true,fullRecovery=false,reserveFullRevision=false;
  let consecutiveFailures=0,retryAt:number|null=null;
  let preferredPluginRecoveryFailures=0,preferredPluginRetryAt:number|null=null;
  let boundStackId=getCloudRuntimeIdentity()?.stackId;
  let unsubscribeIdentityChange: (() => void) | undefined;
  let unsubscribeBrokerReady: (() => void) | undefined;
  const nextRunAt=()=>retryAt!==null?retryAt:pending?Date.now()+BASE_RETRY_MS:preferredPluginRetryAt;
  const registered=coordinator.register(DELIVERY_QUEUES.mcpClientMirror, {
    retryMs:BASE_RETRY_MS,pausePassiveMaintenance:true,onSettled:()=>{pending=true;},
    onStop:()=>{unsubscribeIdentityChange?.();unsubscribeIdentityChange=undefined;unsubscribeBrokerReady?.();unsubscribeBrokerReady=undefined;},
    async run(signal) {
      const origin = resolveLiveOrigin(originSource);
      const managedIdentity=getCloudRuntimeIdentity();
      if(!managedIdentity||!origin){
        pending=false;deferredUntilBrokerReady=false;consecutiveFailures=0;retryAt=null;preferredPluginRecoveryFailures=0;preferredPluginRetryAt=null;return;
      }
      if(retryAt!==null&&Date.now()<retryAt)return;
      retryAt=null;
      const hadPendingWork = pending || deferredUntilBrokerReady;
      pending=false;
      let enabled=false,publicationAttempted=false,beginAccepted=false;
      try {
        let runPluginClient: McpBrokerClient | null = null;
        let runConfig = startupConfig;
        let instanceId: string | undefined = input.instanceId;
        let publish: ((request: McpClientMirrorRequest) => Promise<unknown>) | undefined = input.publish;
        let preferredPluginTransientFailure = false;
        let preferredPluginFailureRetryAtMs: number | undefined;
        let preferredPluginFailureError: unknown;
        if (!publish) {
          let pluginResolution: Awaited<ReturnType<typeof resolveMcpBrokerClient>>;
          try {
            pluginResolution = await resolveMcpBrokerClient(db, {
              method: "syncMcpClientMirror",
              workerManager: input.workerManager,
            });
          } catch (error) {
            pluginResolution = { client: null, transientFailure: true, error };
          }
          if (pluginResolution.client) {
            runPluginClient = pluginResolution.client;
            runConfig = null;
            instanceId = input.instanceId ?? runPluginClient.identity.instanceId;
            publish = (request: McpClientMirrorRequest) =>
              runPluginClient!.syncMcpClientMirror({
                subject: "instance-client-metadata",
                companyId: "instance-client-metadata",
                serialized: JSON.stringify(request),
              });
          } else {
            const currentEnvConfig = cloudStackAuthConfigFromEnv();
            if (currentEnvConfig) {
              runConfig = currentEnvConfig;
              instanceId = input.instanceId ?? currentEnvConfig.instanceId;
              const stackClient =
                startupStackClient
                && startupConfig
                && currentEnvConfig.instanceId === startupConfig.instanceId
                && currentEnvConfig.baseUrl === startupConfig.baseUrl
                && currentEnvConfig.environment === startupConfig.environment
                && currentEnvConfig.signPrivateKey === startupConfig.signPrivateKey
                && currentEnvConfig.sealPrivateKey === startupConfig.sealPrivateKey
                  ? startupStackClient
                  : createCloudStackJwsClient({ config: currentEnvConfig });
              publish = (request: McpClientMirrorRequest) => stackClient.syncMcpClientMirror(JSON.stringify(request));
              if (pluginResolution.transientFailure) {
                preferredPluginTransientFailure = true;
                preferredPluginFailureRetryAtMs = pluginResolution.retryAtMs;
                preferredPluginFailureError = pluginResolution.error;
              }
            } else if (pluginResolution.transientFailure) {
              throw pluginResolution.error instanceof Error
                ? pluginResolution.error
                : new CloudStackJwsError("MCP broker plugin is unavailable", "CONNECTOR_UNAVAILABLE");
            }
          }
        } else {
          instanceId = input.instanceId ?? startupConfig?.instanceId;
        }
        const updatePreferredPluginRecoveryRetry = () => {
          if (!preferredPluginTransientFailure) {
            preferredPluginRecoveryFailures = 0;
            preferredPluginRetryAt = null;
            return;
          }
          const nowMs = Date.now();
          if (preferredPluginRetryAt !== null && nowMs < preferredPluginRetryAt) {
            return;
          }
          preferredPluginRecoveryFailures = Math.min(preferredPluginRecoveryFailures + 1, 9);
          const backoffAt = nextClientMirrorRetryAt(preferredPluginRecoveryFailures, preferredPluginFailureError, nowMs);
          preferredPluginRetryAt =
            preferredPluginFailureRetryAtMs !== undefined && Number.isFinite(preferredPluginFailureRetryAtMs)
              ? Math.min(nowMs + MAX_TRANSIENT_RETRY_MS, Math.max(backoffAt, preferredPluginFailureRetryAtMs))
              : backoffAt;
        };
        if (!instanceId || !publish) {
          if (hadPendingWork && !pending) deferredUntilBrokerReady = true;
          consecutiveFailures=0;retryAt=null;preferredPluginRecoveryFailures=0;preferredPluginRetryAt=null;return;
        }
        deferredUntilBrokerReady = false;
        activeInstanceId = instanceId;
        enabled=true;
        const feature = await instanceSettingsService(db).getExperimentalReadOnly();
        const dotProfile = feature.enableOpenAiDot ? "hosted-dot-v1" as const : undefined;
        const assertCurrentAuthority=()=>{
          const identity=getCloudRuntimeIdentity();
          if(!identity||identity.stackId!==managedIdentity.stackId||boundStackId!==undefined&&identity.stackId!==boundStackId
            ||identity.canonicalOrigin!==origin)throw new Error("MCP client mirror current authority changed");
          if (runPluginClient) {
            if (!runPluginClient.isAuthorityCurrent()) throw new Error("MCP client mirror current authority changed");
          } else if (runConfig) {
            const currentConfig=cloudStackAuthConfigFromEnv();
            if(!currentConfig||currentConfig.instanceId!==instanceId
              ||currentConfig.baseUrl!==runConfig.baseUrl||currentConfig.environment!==runConfig.environment
              ||currentConfig.signPrivateKey!==runConfig.signPrivateKey||currentConfig.sealPrivateKey!==runConfig.sealPrivateKey)throw new Error("MCP client mirror current authority changed");
          }
          boundStackId??=identity.stackId;
        };
        if(enabled)assertCurrentAuthority();
        const publishEnabled=(request:McpClientMirrorRequest)=>{assertCurrentAuthority();publicationAttempted=true;return publish(request);};
        const captured=await db.transaction(async tx=>{
          await tx.execute(sql`SELECT pg_advisory_xact_lock(736721042)`);
          if(enabled)await tx.insert(state).values({id:"public",revision:0}).onConflictDoNothing();
          const [row]=await tx.select().from(state).where(eq(state.id,"public")).for("update");
          if(!row)return;
          if(row.enabled===enabled){
            const priorReceipt = mcpClientMirrorReceiptSchema.safeParse(row.receipt);
            const authorityChanged = priorReceipt.success
              && priorReceipt.data.revision === row.revision
              && (priorReceipt.data.instanceId !== instanceId || priorReceipt.data.origin !== origin);
            if(!enabled||(!reserveFullRevision&&!authorityChanged&&(!refreshPublished||row.receipt===null)))return row;
            await prepareMcpClientMutation(tx as unknown as Db);
            return(await tx.select().from(state).where(eq(state.id,"public")))[0];
          }
          await prepareMcpClientMirrorPolicy(tx as unknown as Db,enabled);
          return(await tx.select().from(state).where(eq(state.id,"public")))[0];
        });
        refreshPublished=false;
        if(enabled&&captured&&fullRecovery)reserveFullRevision=false;
        if(!captured&&!enabled){consecutiveFailures=0;retryAt=null;updatePreferredPluginRecoveryRetry();return;}
        if (!captured || !Number.isSafeInteger(captured.revision) || captured.revision < 0) throw new Error("Invalid MCP client mirror state");
        const old = mcpClientMirrorReceiptSchema.safeParse(captured.receipt);
        const generation = mcpClientMirrorGeneration({instanceId,origin,revision:captured.revision,enabled});
        const baseRevision = !fullRecovery && old.success && old.data.instanceId===instanceId && old.data.origin===origin && old.data.revision<=captured.revision
          && old.data.generation===mcpClientMirrorGeneration(old.data) ? old.data.revision : null;
        if (!enabled&&baseRevision===captured.revision&&old.success&&old.data.enabled===false){consecutiveFailures=0;retryAt=null;updatePreferredPluginRecoveryRetry();return;}
        if(!enabled){
          if(!captured.remoteResponsibility){consecutiveFailures=0;retryAt=null;updatePreferredPluginRecoveryRetry();return;}
          const result=mcpClientMirrorResponseSchema.parse(await publish({version:1,instanceId,origin,revision:captured.revision,baseRevision:null,expectedRecords:0,operation:"disable"}));
          if(!result.complete||result.receipt.enabled||result.receipt.instanceId!==instanceId||result.receipt.origin!==origin||result.receipt.revision!==captured.revision||result.receipt.generation!==generation)throw new Error("MCP client mirror disable was not acknowledged");
          const [ack]=await db.update(state).set({receipt:result.receipt,remoteResponsibility:false}).where(and(eq(state.id,"public"),eq(state.revision,captured.revision))).returning({id:state.id});
          consecutiveFailures=0;retryAt=null;updatePreferredPluginRecoveryRetry();
          if(!ack)pending=true;
          return;
        }
        const deviceKey=deriveLocalEncryptedInstanceSecret(`mcp-device-status:v1:${instanceId}`),keyId=mcpDeviceStatusKeyId(deviceKey);
        const deviceRows=await db.select({requestId:devices.id,deviceCodeHash:devices.deviceCodeHash,clientId:devices.clientId,resource:devices.resource,ingressOwner:devices.ingressOwner,status:devices.status,expiresAt:devices.expiresAt}).from(devices).where(inArray(devices.resource,dotProfile?[origin+"/mcp/paperclip",origin+"/mcp/runner"]:[origin+"/mcp/paperclip"])).orderBy(devices.id).limit(1001);
        if(deviceRows.length>1000)throw new Error("MCP retained device set exceeds canonical1000 admission bound");
        const entries=deviceRows.map(row=>mcpDeviceStatusEntrySchema.parse({requestId:row.requestId,clientId:row.clientId,resource:row.resource,ingressOwner:row.ingressOwner,status:row.status,expiresAt:row.expiresAt.getTime(),fingerprint:mcpDeviceStatusFingerprint(deviceKey,row.deviceCodeHash,row.clientId,row.resource)}));
        const deviceStatus={keyId,generation:mcpDeviceStatusGeneration({instanceId,origin,revision:captured.revision,keyId},entries),count:entries.length};
        if(baseRevision===captured.revision&&old.success){
          if(old.data.dotProfile===dotProfile&&JSON.stringify(old.data.deviceStatus)===JSON.stringify(deviceStatus)&&(old.data.authorizationOrigin??origin)===(input.authorizationOrigin??origin)){consecutiveFailures=0;retryAt=null;updatePreferredPluginRecoveryRetry();return;}
          await db.transaction(async tx=>{
            await tx.execute(sql`SELECT pg_advisory_xact_lock(736721042)`);
            const [current]=await tx.select({revision:state.revision}).from(state).where(eq(state.id,"public")).for("update");
            if(current?.revision===captured.revision)await prepareMcpClientMutation(tx as unknown as Db);
          });
          pending=true;return;
        }
        const [count] = baseRevision===null ? await db.select({total:sql<number>`count(*)::int`}).from(clients)
          : await db.select({total:sql<number>`count(*)::int`}).from(changes).where(and(gt(changes.revision,baseRevision),lte(changes.revision,captured.revision)));
        if (!count || !Number.isSafeInteger(count.total) || count.total<0) throw new Error("Invalid MCP client mirror count");
        const identity = {version:1 as const,...(dotProfile?{dotProfile}:{}),instanceId,origin,revision:captured.revision,baseRevision,expectedRecords:count.total,deviceStatus,...(input.authorizationOrigin?{authorizationOrigin:input.authorizationOrigin}:{})};
        const [owned]=await db.update(state).set({remoteResponsibility:true}).where(and(eq(state.id,"public"),eq(state.revision,captured.revision))).returning({id:state.id});
        if(!owned){pending=true;return;}
        let result = mcpClientMirrorResponseSchema.parse(await publishEnabled({...identity,operation:"begin",deviceKey}));
        beginAccepted=true;
        if (!result.complete) {
          const resumeSequence=result.nextSequence,resumeDeviceSequence=result.nextDeviceSequence??0;
          let cursor:string|undefined, sequence=0, sent=0;
          while (true) {
            signal.throwIfAborted();
            const rows: {clientId:string;change:McpClientMirrorChange}[] = baseRevision===null
              ? (await db.select({id:clients.id,name:clients.name,redirectUris:clients.redirectUris,grantTypes:clients.grantTypes}).from(clients)
                .where(cursor ? sql`${clients.id} COLLATE "C" > ${cursor}` : undefined).orderBy(sql`${clients.id} COLLATE "C"`).limit(200))
                .map(row=>({clientId:row.id,change:{operation:"upsert" as const,client:mcpMirroredClientSchema.parse(row)}}))
              : (await db.select({change:changes,client:{id:clients.id,name:clients.name,redirectUris:clients.redirectUris,grantTypes:clients.grantTypes}}).from(changes)
                .leftJoin(clients,eq(clients.id,changes.clientId)).where(and(gt(changes.revision,baseRevision),lte(changes.revision,captured.revision),cursor?sql`${changes.clientId} COLLATE "C" > ${cursor}`:undefined))
                .orderBy(sql`${changes.clientId} COLLATE "C"`).limit(200)).map(({change:row,client})=>{
                  if(row.operation==="delete")return{clientId:row.clientId,change:{operation:"delete" as const,clientId:row.clientId}};
                  if(!client)throw new Error("MCP client changed during publication");
                  return{clientId:row.clientId,change:{operation:"upsert" as const,client:mcpMirroredClientSchema.parse(client)}};
                });
            if(!rows.length)break;
            for(const page of mcpClientMirrorClientPages(identity,sequence,rows.map(row=>row.change))){
              if(sequence>=resumeSequence)result=mcpClientMirrorResponseSchema.parse(await publishEnabled(page));
              sequence++;sent+=page.changes.length;
            }
            cursor=rows.at(-1)!.clientId;
            if(rows.length<200)break;
          }
          for(const page of mcpClientMirrorDevicePages(identity,entries)){
            if(page.sequence>=resumeDeviceSequence)result=mcpClientMirrorResponseSchema.parse(await publishEnabled(page));
          }
          signal.throwIfAborted();
          const [current]=await db.select({revision:state.revision}).from(state).where(eq(state.id,"public"));
          if(current&&Number.isSafeInteger(current.revision)&&current.revision>captured.revision){pending=true;return;}
          if(current?.revision!==captured.revision || sent!==count.total)throw new Error("MCP client mirror changed during publication");
          result=mcpClientMirrorResponseSchema.parse(await publishEnabled({...identity,operation:"complete"}));
        }
        if(!result.complete||!result.receipt.enabled||result.receipt.dotProfile!==dotProfile||JSON.stringify(result.receipt.deviceStatus)!==JSON.stringify(deviceStatus)||result.receipt.instanceId!==instanceId||result.receipt.origin!==origin||result.receipt.revision!==captured.revision||result.receipt.generation!==mcpClientMirrorGeneration(result.receipt))throw new Error("MCP client mirror was not acknowledged");
        const receipt=result.receipt;
        if (runPluginClient) {
          const liveIdentity = await runPluginClient.getCurrentIdentity();
          if (!sameMcpBrokerIdentity(runPluginClient.identity, liveIdentity)) {
            throw new Error("MCP client mirror current authority changed");
          }
        }
        let retained=false;
        await db.transaction(async tx=>{
          await tx.execute(sql`SELECT pg_advisory_xact_lock(736721042)`);
          const [current]=await tx.select().from(state).where(eq(state.id,"public")).for("update");
          assertCurrentAuthority();
          if(!current||!current.enabled){pending=true;return;}
          if(!Number.isSafeInteger(current.revision)||current.revision<receipt.revision)throw new Error("MCP client mirror ACK revision regressed");
          if((receipt.authorizationOrigin??origin)!==(input.authorizationOrigin??origin))throw new Error("MCP client mirror ACK issuer changed");
          const prior=mcpClientMirrorReceiptSchema.safeParse(current.receipt);
          if(current.receipt!==null&&(!prior.success||prior.data.generation!==mcpClientMirrorGeneration(prior.data)))throw new Error("MCP client mirror ACK base changed");
          if(current.revision>receipt.revision&&(!prior.success||!prior.data.enabled||prior.data.instanceId!==instanceId||prior.data.origin!==origin)){
            pending=true;return;
          }
          if(prior.success&&prior.data.revision>receipt.revision){pending=true;return;}
          if(prior.success&&prior.data.revision===receipt.revision&&!sameMcpClientMirrorReceipt(prior.data,receipt))throw new Error("MCP client mirror ACK generation changed");
          await tx.update(state).set({receipt}).where(eq(state.id,"public"));
          retained=true;
          if(current.revision!==receipt.revision){pending=true;return;}
          await installMcpDeviceCutover(tx as unknown as Db,receipt);
          await tx.delete(changes).where(lte(changes.revision,receipt.revision));
        });
        consecutiveFailures=0;retryAt=null;
        updatePreferredPluginRecoveryRetry();
        if(retained){fullRecovery=false;reserveFullRevision=false;}
      } catch(error){
        if(enabled&&publicationAttempted&&!fullRecovery&&(beginAccepted||!isUnsupportedBrokerEndpointError(error))){
          fullRecovery=true;reserveFullRevision=true;
        }
        consecutiveFailures=Math.min(consecutiveFailures+1,9);
        retryAt=nextClientMirrorRetryAt(consecutiveFailures,error);
        pending=true;throw error;
      }
    },
    hasPending:async()=>false,nextRunAt,retryAtOnError:()=>retryAt,
  });
  if (registered) {
    unsubscribeIdentityChange = onCloudRuntimeIdentityChange(() => {
      pending = true;
      deferredUntilBrokerReady = false;
      refreshPublished = true;
      retryAt = null;
      preferredPluginRecoveryFailures = 0;
      preferredPluginRetryAt = null;
      registered.wake();
    });
    if (!input.publish) {
      unsubscribeBrokerReady = subscribeMcpBrokerReadiness(
        db,
        () => {
          pending = true;
          deferredUntilBrokerReady = false;
          retryAt = null;
          preferredPluginRecoveryFailures = 0;
          preferredPluginRetryAt = null;
          registered.wake();
        },
        { workerManager: input.workerManager, method: "syncMcpClientMirror" },
      );
    }
  }
  const worker=registered?{...registered,wake(){if(deferredUntilBrokerReady){pending=true;deferredUntilBrokerReady=false;}retryAt=null;preferredPluginRecoveryFailures=0;preferredPluginRetryAt=null;registered.wake();}}:registered;
  return {worker,get instanceId(){return getInstanceId();},getInstanceId};
}
