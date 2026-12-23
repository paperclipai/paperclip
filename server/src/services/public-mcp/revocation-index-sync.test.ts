import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { mcpOauthGrants as grants, type Db } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { PaperclipCloudConnectorError } from "../paperclip-cloud-connector.js";
import { startMcpRevocationIndexSync } from "./revocation-index-sync.js";
import type { McpRevocationIndexReceipt, McpRevocationIndexRequest } from "./revocation-index-contract.js";

const managed=vi.hoisted(()=>({value:null as {stackId:string;canonicalOrigin:string}|null}));
vi.mock("../cloud-runtime-identity.js",()=>({getCloudRuntimeIdentity:()=>managed.value}));
vi.mock("../cloud-stack-jws.js",async importOriginal=>{
  const actual=await importOriginal<typeof import("../cloud-stack-jws.js")>();
  return{...actual,cloudStackAuthConfigFromEnv:()=>undefined,createCloudStackJwsClient:vi.fn()};
});
vi.mock("../paperclip-cloud-connector.js",async importOriginal=>{
  const actual=await importOriginal<typeof import("../paperclip-cloud-connector.js")>();
  return{...actual,paperclipCloudConnectorConfigFromEnv:()=>undefined,createPaperclipCloudConnector:vi.fn()};
});
beforeEach(()=>{managed.value=null;});
afterEach(()=>{vi.useRealTimers();});
function unitOwner(db:Db){
  const register=vi.fn(),publish=vi.fn();
  startMcpRevocationIndexSync(db,{register},{key:Buffer.alloc(32,9).toString("base64url"),client:{publish}});
  return{publish,run:()=>register.mock.calls[0]![1].run(new AbortController().signal)};
}
function createRevocationHarness(){
  let xid=0;
  const grantRows=[{
    id:"grant-1",
    companyId:"company-1",
    userId:"operator-1",
    clientId:"client-1",
    resource:"https://managed.example.test/mcp/paperclip",
    revokedAt:null as Date|null,
    revocationRevision:0,
    revocationIndexReceipt:null as McpRevocationIndexReceipt|null,
  }];
  let queryCount=0;
  const db:Record<string,unknown>={
    execute:async()=>[{xid:String(++xid)}],
    transaction:async(callback:(tx:unknown)=>Promise<unknown>)=>callback({...db}),
    select:(fields?:Record<string,unknown>)=>({
      from:(table:unknown)=>({
        where:()=>({
          limit:async()=>{
            queryCount++;
            return grantRows.some(row=>row.revokedAt===null)?[{id:grantRows[0]!.id}]:[];
          },
          orderBy:()=>({
            limit:async()=>{
              queryCount++;
              if(table===grants){
                return grantRows
                  .filter(row=>row.revokedAt===null&&row.revocationIndexReceipt?.revision!==row.revocationRevision)
                  .map(grant=>({grant:structuredClone(grant)}));
              }
              return [];
            },
          }),
        }),
      }),
    }),
    update:()=>({
      set:(values:{revocationIndexReceipt?:McpRevocationIndexReceipt|null})=>({
        where:async()=>{
          queryCount++;
          if(values.revocationIndexReceipt){
            const receipt=values.revocationIndexReceipt;
            const target=grantRows.find(row=>row.revocationRevision===receipt.revision&&row.revocationIndexReceipt?.revision!==row.revocationRevision);
            if(target)target.revocationIndexReceipt=receipt;
          }
          return [];
        },
      }),
    }),
  };
  installDatabaseWorkSignals(db as unknown as {transaction:(...args:unknown[])=>Promise<unknown>;execute:(...args:unknown[])=>Promise<unknown>});
  return{
    db:db as unknown as Db,
    grantRows,
    getQueryCount:()=>queryCount,
    addGrant:(id:string)=>{
      grantRows.push({
        id,
        companyId:"company-1",
        userId:"operator-1",
        clientId:"client-1",
        resource:"https://managed.example.test/mcp/paperclip",
        revokedAt:null,
        revocationRevision:0,
        revocationIndexReceipt:null,
      });
    },
  };
}
function completeRevocationPublish(request:McpRevocationIndexRequest){
  if(request.operation==="complete"){
    return{
      complete:true,
      receipt:{
        version:1,
        authorityId:request.authorityId,
        keyId:request.keyId,
        revision:request.revision,
        generation:createHash("sha256").update(`${request.authorityId}:${request.revision}`).digest("hex"),
      },
    };
  }
  return{complete:false,baseRevision:-1};
}
it("unit unmanaged index owner reads and publishes no local grant metadata",async()=>{
  const select=vi.fn(()=>{throw new Error("No unmanaged DB read permitted");});
  const owner=unitOwner({select} as unknown as Db);await owner.run();
  expect(select).not.toHaveBeenCalled();expect(owner.publish).not.toHaveBeenCalled();
});
it("unit current managed index selection uses only its two exact canonical resources",async()=>{
  managed.value={stackId:"managed-stack",canonicalOrigin:"https://managed.example.test"};
  const conditions:unknown[]=[];let reads=0;
  const db={select:()=>({from:()=>({where:(condition:unknown)=>{conditions.push(condition);return{limit:async()=>++reads===1?[{id:"grant"}]:[],orderBy:()=>({limit:async()=>[]})};}})})};
  const owner=unitOwner(db as unknown as Db);await owner.run();
  expect(conditions).toHaveLength(2);
  for(const condition of conditions){const query=new PgDialect().sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0]);expect(query.params).toContain("https://managed.example.test/mcp/paperclip");expect(query.params).toContain("https://managed.example.test/mcp/runner");expect(query.sql).not.toContain(" ~ ");}
  expect(owner.publish).not.toHaveBeenCalled();
});
it("unit identity loss during a local read refuses the outbound publication",async()=>{
  managed.value={stackId:"managed-stack",canonicalOrigin:"https://managed.example.test"};
  const grant={id:"grant",companyId:"company",userId:"operator",clientId:"client",resource:"https://managed.example.test/mcp/paperclip",revocationRevision:0,revocationIndexReceipt:null};
  const db={select:()=>({from:()=>({where:()=>({limit:async()=>[{id:grant.id}],orderBy:()=>({limit:async()=>{managed.value=null;return[{grant}];}})})})})};
  const owner=unitOwner(db as unknown as Db);await expect(owner.run()).rejects.toThrow("current authority changed");expect(owner.publish).not.toHaveBeenCalled();
});
it("backs off exponentially on HTTP 404 unsupported broker responses, recovers cleanly, and becomes quiet",async()=>{
  vi.useFakeTimers();vi.setSystemTime(0);
  managed.value={stackId:"managed-stack",canonicalOrigin:"https://managed.example.test"};
  const harness=createRevocationHarness();
  const errors:unknown[]=[],attemptTimes:number[]=[];
  let failMode:"404"|"ok"="404";
  const coordinator=createDeliveryWorkCoordinator({owner:harness.db,canRun:()=>true,onError:error=>errors.push(error)});
  const worker=startMcpRevocationIndexSync(harness.db,coordinator,{
    key:Buffer.alloc(32,9).toString("base64url"),
    client:{
      publish:async request=>{
        if(request.operation==="begin")attemptTimes.push(Date.now());
        if(failMode==="404"){
          throw new PaperclipCloudConnectorError("rejected","CONNECTOR_REQUEST_FAILED",404,undefined,"UNKNOWN_BROKER_ERROR");
        }
        return completeRevocationPublish(request);
      },
    },
  });
  await worker.ready;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(attemptTimes).toEqual([0,5_000,25_000,105_000,425_000]);
  expect(errors).toHaveLength(5);
  expect(coordinator.nextWakeAt()).toBe(1_325_000);

  failMode="ok";
  await vi.advanceTimersByTimeAsync(725_000);
  expect(harness.grantRows[0]!.revocationIndexReceipt?.revision).toBe(0);
  expect(coordinator.nextWakeAt()).toBeNull();
  const queriesAfterSync=harness.getQueryCount(),attemptsAfterSync=attemptTimes.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(harness.getQueryCount()).toBe(queriesAfterSync);
  expect(attemptTimes).toHaveLength(attemptsAfterSync);

  harness.addGrant("grant-2");
  failMode="404";
  await harness.db.transaction(async tx=>{
    await notifyDeliveryWork(tx,DELIVERY_QUEUES.mcpRevocationIndex,"grant-2");
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(coordinator.nextWakeAt()).toBe(Date.now()+5_000);
  await coordinator.stop();
});
it("backs off exponentially on transient errors up to 5 minutes and respects backoff during 404 mutations while honoring explicit wake",async()=>{
  vi.useFakeTimers();vi.setSystemTime(0);
  managed.value={stackId:"managed-stack",canonicalOrigin:"https://managed.example.test"};
  const harness=createRevocationHarness();
  const attemptTimes:number[]=[];
  let mode:"503"|"404"|"429"|"ok"="503";
  const coordinator=createDeliveryWorkCoordinator({owner:harness.db,canRun:()=>true,onError:()=>{}});
  const worker=startMcpRevocationIndexSync(harness.db,coordinator,{
    key:Buffer.alloc(32,9).toString("base64url"),
    client:{
      publish:async request=>{
        if(request.operation==="begin")attemptTimes.push(Date.now());
        if(mode==="503")throw new PaperclipCloudConnectorError("unavailable","CONNECTOR_REQUEST_FAILED",503);
        if(mode==="404")throw new PaperclipCloudConnectorError("not found","CONNECTOR_REQUEST_FAILED",404,undefined,"UNKNOWN_BROKER_ERROR");
        if(mode==="429")throw new PaperclipCloudConnectorError("rate limited","CONNECTOR_REQUEST_FAILED",429,Date.now()+60_000,"RATE_LIMITED");
        return completeRevocationPublish(request);
      },
    },
  });
  await worker.ready;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(attemptTimes).toEqual([0,5_000,15_000,35_000,75_000,155_000,315_000]);
  expect(coordinator.nextWakeAt()).toBe(615_000);

  mode="404";
  await vi.advanceTimersByTimeAsync(15_000);
  expect(attemptTimes.at(-1)).toBe(615_000);
  expect(coordinator.nextWakeAt()).toBe(1_515_000);

  const countBeforeMutation=attemptTimes.length,queriesBeforeMutation=harness.getQueryCount();
  harness.addGrant("grant-2");
  await harness.db.transaction(async tx=>{
    await notifyDeliveryWork(tx,DELIVERY_QUEUES.mcpRevocationIndex,"grant-2");
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attemptTimes).toHaveLength(countBeforeMutation);
  expect(harness.getQueryCount()).toBe(queriesBeforeMutation);
  expect(coordinator.nextWakeAt()).toBe(1_515_000);

  mode="ok";
  worker.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(harness.grantRows.every(row=>row.revocationIndexReceipt?.revision===0)).toBe(true);
  expect(coordinator.nextWakeAt()).toBeNull();

  harness.addGrant("grant-3");
  mode="429";
  await harness.db.transaction(async tx=>{
    await notifyDeliveryWork(tx,DELIVERY_QUEUES.mcpRevocationIndex,"grant-3");
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(coordinator.nextWakeAt()).toBe(Date.now()+60_000);
  await coordinator.stop();
});
