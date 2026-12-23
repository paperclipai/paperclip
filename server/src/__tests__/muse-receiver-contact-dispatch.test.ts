import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, museAgentBindings as bindings, museRunnerAssignments as assignments } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { museIdentity, museCredentialHash } from "../services/muse-identity.js";
import { museReceiver } from "../services/muse-receiver.js";
import { museRunnerBroker } from "../services/muse-runner-broker.js";

describe("Muse dispatch receiver contact age",()=>{
  let temporary:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>|undefined,db:ReturnType<typeof createDb>;
  beforeAll(async()=>{
    temporary=await startEmbeddedPostgresTestDatabase("muse-receiver-contact-dispatch-");db=createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({enableNativeRunner:true,enableMuse:true});
  },30000);
  afterAll(async()=>{await museReceiver(db).stop();await temporary?.cleanup();});
  async function fixture(receiverContactAt:Date) {
    const operatorId=randomUUID();await db.insert(authUsers).values({id:operatorId,name:"Muse authorizer",email:operatorId+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    const [company]=await db.insert(companies).values({name:"Muse dispatch",issuePrefix:"MD"+operatorId.replaceAll("-","")}).returning();
    const [agent]=await db.insert(agents).values({companyId:company.id,name:"Muse",role:"engineer",status:"active",adapterType:"paperclip_runner",adapterConfig:{provider:"muse",allowUnmeteredProvider:true,lifecycle:"per_turn"},permissions:{canCreateTasks:true}}).returning();
    await db.insert(companyMemberships).values([{companyId:company.id,principalType:"user",principalId:operatorId,membershipRole:"owner",status:"active"},{companyId:company.id,principalType:"agent",principalId:agent.id,membershipRole:"member",status:"active"}]);
    const ticket=randomBytes(32).toString("base64url");const [binding]=await db.insert(bindings).values({companyId:company.id,agentId:agent.id,operatorId,ticketHash:museCredentialHash(ticket),ticketExpiresAt:new Date(Date.now()+600000)}).returning();
    await db.update(agents).set({adapterConfig:{...agent.adapterConfig,museBindingId:binding.id}}).where(eq(agents.id,agent.id));
    await museIdentity(db).pair(ticket,"2");
    await db.update(bindings).set({status:"ready",receiverContactAt,verifiedReplyAt:new Date()}).where(eq(bindings.id,binding.id));
    const broker=museRunnerBroker(db,{publicOrigin:"https://paperclip.example",heartbeat:{wakeup:vi.fn().mockResolvedValue(null),cancelRun:vi.fn()}});
    return {company,agent,binding,broker};
  }
  it("fails dispatch before any offer when the recorded receiver contact is two minutes old",async()=>{
    const f=await fixture(new Date(Date.now()-120_000));
    await expect(f.broker.snapshot(f.company.id,f.agent.id,f.binding.id)).rejects.toMatchObject({status:409,message:expect.stringContaining("hasn't checked in recently")});
    expect(await db.select().from(assignments).where(eq(assignments.bindingId,f.binding.id))).toEqual([]);
  });
  it("dispatches again once the same binding records a fresh receiver contact",async()=>{
    const f=await fixture(new Date(Date.now()-15*60*60_000));
    await expect(f.broker.snapshot(f.company.id,f.agent.id,f.binding.id)).rejects.toMatchObject({status:409});
    await db.update(bindings).set({receiverContactAt:new Date()}).where(eq(bindings.id,f.binding.id));
    await expect(f.broker.snapshot(f.company.id,f.agent.id,f.binding.id)).resolves.toMatchObject({bindingId:f.binding.id,bindingGeneration:f.binding.generation});
  });
  it("dispatches when the recorded receiver contact is recent",async()=>{
    const f=await fixture(new Date(Date.now()-60_000));
    await expect(f.broker.snapshot(f.company.id,f.agent.id,f.binding.id)).resolves.toMatchObject({bindingId:f.binding.id});
  });
});
