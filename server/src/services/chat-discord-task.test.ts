import * as reviewChanges from "./tool-review-work-notifications.js";
import {createToolGatewayService, ToolGatewayHttpError} from "./tool-gateway.js";
import {reviewDiscordTool} from "./connectors/discord-catalog.js";
import {instanceSettingsService} from "./instance-settings.js";
import express from "express";
import request from "supertest";
import {toolAccessRoutes} from "../routes/tool-access.js";
import {errorHandler} from "../middleware/index.js";
import {createDotRunnerMcpTools,dotRunnerBroker} from "./dot-runner-broker.js";
import {authUsers,dotAgentBindings,dotRunnerAssignments,dotRunnerOperations,
      mcpOauthClients,mcpOauthGrants,nativeRunFinalizations} from "@paperclipai/db";
import { initializeRunIdentity } from "./run-identity.js";
import {resolveNativeRuntimeMcpSnapshot} from "./native-runtime/runtime-context.js";
import {buildPaperclipRuntimeMcpServers} from "./heartbeat/run-preparation.js";
import {createAssignedMcpTools} from "./native-runtime/assigned-mcp-tools.js";
import {toolAccessService} from "./tool-access.js";
import {randomUUID} from "node:crypto";
import {expect, it, vi} from "vitest";
import {eq} from "drizzle-orm";
import {
  toolPolicies, toolActionRequests, issueThreadInteractions, toolCatalogEntries, toolConnectionInstalls, toolProfiles,
  agents, companies, chatEndpoints, chatEndpointResources, chatEndpointLeases,
  chatExternalPrincipals, chatIdentityLinks, companyMemberships, heartbeatRuns,
  issues, issueComments, toolApplications, toolConnections,
  createDb, startEmbeddedPostgresTestDatabase, chatActions,
} from "@paperclipai/db";
import {chatCredentialMutationLease} from "./chat-credential-mutation-lease.js";
import {discordTaskService} from "./chat-discord-task.js";

it("reads joined Discord threads through the assigned gateway and refuses stale or concurrent access", async () => {
  const temp = await startEmbeddedPostgresTestDatabase("discord-task-");
  const db = createDb(temp.connectionString);
  try {
    const companyId=randomUUID(), agentId=randomUUID(), endpointId=randomUUID();
    const issueId=randomUUID(), runId=randomUUID();
    const applicationId=randomUUID(), connectionId=randomUUID(), principalId=randomUUID();
    const messageId=randomUUID(), responsibleUserId=randomUUID();
    const guildId="100000000000000001", botId="100000000000000002", requester="100000000000000003";
    const channelId="100000000000000004", threadId="100000000000000005", reply="100000000000000006";
    await db.insert(companies).values({id:companyId,name:"test",issuePrefix:"DSC"});
    await db.insert(agents).values({id:agentId,companyId,name:"test",adapterType:"codex_local"});
    await db.insert(toolApplications).values({id:applicationId,companyId,name:"test",type:"chat"});
    await db.insert(toolConnections).values({id:connectionId,companyId,applicationId,uid:randomUUID(),
      name:"test",transport:"chat_sdk",connectionPurpose:"channel",enabled:true,status:"active"});
    const [endpoint]=await db.insert(chatEndpoints).values({id:endpointId,companyId,connectionId,
      provider:"discord",publicId:randomUUID(),assignedAgentId:agentId,status:"active",
      providerAccountId:guildId,botExternalId:botId}).returning();
    await db.insert(chatEndpointResources).values({companyId,endpointId,type:"channel",
      providerResourceId:channelId,label:"test",enabled:true});
    await db.insert(chatExternalPrincipals).values({companyId,id:principalId,provider:"discord",
      providerAccountId:guildId,externalId:requester});
    await db.insert(chatIdentityLinks).values({companyId,endpointId,principalId,
      paperclipUserId:responsibleUserId,status:"linked"});
    await db.insert(companyMemberships).values({companyId,principalType:"user",
      principalId:responsibleUserId,membershipRole:"operator"});
    await db.insert(issues).values({id:issueId,companyId,title:"test",status:"in_progress",assigneeAgentId:agentId});
    await db.insert(issueComments).values({id:messageId,companyId,issueId,authorType:"user",
      authorUserId:responsibleUserId,body:"read thread"});
    await db.insert(heartbeatRuns).values({id:runId,companyId,agentId,issueId,scopeKind:"issue",status:"running",responsibleUserId});
    await db.update(issues).set({executionRunId:runId}).where(eq(issues.id,issueId));
    const current=await initializeRunIdentity(db,{companyId,runId,issueId,responsibleUserId,
      messageIds:[messageId],cause:"issue_commented"});
    expect(current.parentContextId).toBeTruthy();
    const binding={companyId,agentId,endpointId,issueId,runId,identityContextId:current.id};

    const bot={id:botId,bot:true}, root={id:threadId,channel_id:channelId,author:bot};
    const guild="/guilds/"+guildId, parent="/channels/"+channelId, child="/channels/"+threadId;
    const access={id:channelId,guild_id:guildId,type:0,permission_overwrites:[] as object[]};
    const thread={name:"QA • Earlier replies",id:threadId,guild_id:guildId,parent_id:channelId,type:11};
    const routes:Record<string,unknown>={
      "/users/@me":bot, [guild]:{id:guildId,owner_id:reply},
      [guild+"/roles"]:[{id:guildId,permissions:"309237763136"}],
      [guild+"/members/"+botId]:{user:bot,roles:[]},
      [guild+"/members/"+requester]:{user:{id:requester},roles:[]},
      [parent]:access, [parent+"/messages/"+threadId]:root, [child]:thread,
      [child+"/thread-members/"+botId]:{id:threadId,user_id:botId},
      "/oauth2/applications/@me":{id:botId,flags:1<<18},
      [child+"/messages?limit=1"]:[{id:reply,channel_id:threadId,author:{id:requester},content:"earlier text"}],
    };
    let reads=0, loseLease=false;
    const fetch = vi.fn(async (url:RequestInfo|URL, init?:RequestInit) => {
      const path=String(url).replace("https://discord.com/api/v10","");
      if(init?.redirect!=="error" || new Headers(init.headers).get("authorization")!=="Bot fixture") throw Error();
      if(init.method!=="GET" || !(path in routes)) throw Error();
      if(loseLease && path===parent) await db.delete(chatEndpointLeases).where(eq(chatEndpointLeases.endpointId,endpointId));
      if(path.includes("?limit=")) reads++;
      return Response.json(routes[path]);
    });
    const resolve=vi.fn(async()=>({botToken:"fixture",guildId}));
    const service=discordTaskService(db,{fetch,resolve,endpoint:async()=>endpoint,
      lease:chatCredentialMutationLease(db)});
    const history=()=>service.readDiscordThread(binding,{channelId,threadId,limit:1});
    expect(Object.keys(service)).toEqual(["readDiscordThread"]);
    await expect(service.readDiscordThread(binding,{channelId,threadId,botId})).resolves.toEqual({status:"invalid_arguments"});
    await expect(service.readDiscordThread({...binding,agentId:randomUUID()},{channelId,threadId})).resolves.toEqual({status:"unavailable"});
    // A dispatch alone cannot authorize a read, even for the same linked user.
    await db.update(heartbeatRuns).set({activeIdentityContextId:current.parentContextId}).where(eq(heartbeatRuns.id,runId));
    expect(await service.readDiscordThread({...binding,identityContextId:current.parentContextId!},{channelId,threadId})).toEqual({status:"unavailable"});
    await db.update(heartbeatRuns).set({activeIdentityContextId:current.id}).where(eq(heartbeatRuns.id,runId));
    expect(resolve).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    loseLease=true;
    expect(await history()).toEqual({status:"unavailable"});
    loseLease=false;
    expect(await history()).toMatchObject({status:"ok",sourceTrust:"untrusted",
      name:"QA • Earlier replies",messages:[{id:reply,authorId:requester,content:"earlier text"}],complete:false,nextBefore:reply});
    // Lose the task while the first successful GET is in flight, with the lease intact.
    fetch.mockClear();
    const respond = fetch.getMockImplementation()!;
    fetch.mockImplementationOnce(async (url, init) => {
      const response = await respond(url, init);
      await db.update(issues).set({executionRunId:null}).where(eq(issues.id,issueId));
      return response;
    });
    expect(await history()).toEqual({status:"unavailable"});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]?.method).toBe("GET");
    await db.update(issues).set({executionRunId:runId}).where(eq(issues.id,issueId));
    await instanceSettingsService(db).updateExperimental({enableChatConnectors:true,enableOpenAiDot:true});
    const gateway=createToolGatewayService(db,{toolActionSigningSecret:randomUUID(),readDiscordThread:service.readDiscordThread});
    const {token}=await gateway.createSession({companyId,agentId,runId,issueId});
    const list=async()=> (await gateway.listToolsForSession(token)).filter(t=>t.upstreamToolName==="discord_thread");
    expect(await list()).toHaveLength(0);
    const toolAccess=toolAccessService(db);
    const actor={actorType:"user" as const,actorId:responsibleUserId};
    const review=()=>reviewDiscordTool(db,companyId,connectionId,agentId,responsibleUserId,"discord_thread");
    await expect(reviewDiscordTool(db,companyId,connectionId,randomUUID(),responsibleUserId,"discord_thread")).rejects.toThrow();
    const app=express();
    let reviewer:import("express").Request["actor"]={type:"agent",agentId,companyId,source:"agent_jwt"};
    app.use(express.json(),(req,_res,next)=>{ req.actor=reviewer; next(); });
    app.use(toolAccessRoutes(db));
    app.use(errorHandler);
    const approve=(allow="discord_thread")=>request(app).post("/tool-connections/"+connectionId+"/catalog/discord-thread/review")
      .send({agentId,allow});
    await approve().expect(403);
    reviewer={type:"board",userId:responsibleUserId,source:"mcp_oauth",isInstanceAdmin:true};
    await approve().expect(404);
    reviewer={type:"board",userId:responsibleUserId,source:"mcp_oauth",companyIds:[companyId],isInstanceAdmin:true};
    await approve().expect(403);
    reviewer={type:"board",userId:responsibleUserId,source:"session",companyIds:[companyId]};
    await approve().expect(403);
    expect(await db.select().from(toolCatalogEntries)).toHaveLength(0);
    reviewer={type:"board",userId:responsibleUserId,source:"session",companyIds:[companyId],isInstanceAdmin:true};
    const manage = (body: object) => request(app)
      .post("/tool-connections/"+connectionId+"/catalog/discord-thread/review").send(body);
    const check = {agentId, check:"discord_thread"};
    const {versionHash} = (await manage(check).expect(200)).body;
    expect(await db.select().from(toolCatalogEntries)).toHaveLength(0);
    const {catalogEntryId}=(await approve().expect(200)).body;
    const receipt = {catalogEntryId,endpointId,versionHash};
    const withdrawal = {...receipt,agentId,withdraw:"discord_thread"};
    reviewer.source="mcp_oauth";
    await manage(withdrawal).expect(403);
    reviewer.source="session";
    reviewer.isInstanceAdmin=false;
    await manage(check).expect(403);
    await manage(withdrawal).expect(403);
    reviewer.isInstanceAdmin=true;
    await manage({...withdrawal,agentId:randomUUID()}).expect(403);
    await manage({...withdrawal,catalogEntryId:randomUUID()}).expect(404);
    for (const stale of [{endpointId:randomUUID()},
      {versionHash:"0".repeat(64)}]) {
      await manage({...withdrawal,...stale}).expect(409);
    }
    expect(catalogEntryId).toBeTruthy();
    expect(await list()).toHaveLength(0);
    await toolAccess.putConnectionInstalls(connectionId,{installs:[{targetType:"agent",targetId:agentId}]},actor);
    expect(await list()).toHaveLength(0);
    const {id:profileId}=await toolAccess.createProfile(companyId,{profileKey:"discord",name:"Discord",status:"active",defaultAction:"deny",
      entries:[{connectionId,catalogEntryId,selectorType:"catalog_entry",effect:"include"}]});
    await toolAccess.bindProfile(profileId,{targetType:"agent",targetId:agentId,priority:100},actor);
    const tools=await list();
    expect(tools).toHaveLength(1);
    const call=(idempotencyKey?:string)=>gateway.executeTool({idempotencyKey,sessionToken:token,tool:tools[0]!.name,parameters:{channelId,threadId,limit:1}});
    // Even an existing gateway session must lose the reader when its run
    // no longer owns the task. Discovery and execution both fail closed.
    resolve.mockClear(); fetch.mockClear();
    await db.update(issues).set({executionRunId:null}).where(eq(issues.id,issueId));
    expect(await list()).toHaveLength(0);
    await expect(call()).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    await db.update(issues).set({executionRunId:runId}).where(eq(issues.id,issueId));
    const key = randomUUID();
    const result=await call(key);
    expect(result).toMatchObject({result:{data:{name:thread.name,messages:[{authorId:requester,content:"earlier text"}]}}});
    // A saved summary must never substitute for a current Discord permission check.
    access.permission_overwrites = [{id:requester,type:1,deny:"1024",allow:"0"}];
    fetch.mockClear();
    await expect(call(key)).rejects.toMatchObject({status:409,reasonCode:"discord_read_key_used",details:{}});
    expect(fetch).not.toHaveBeenCalled();
    await expect(call(randomUUID())).rejects.toMatchObject({reasonCode:"discord_unavailable"});
    expect(fetch).toHaveBeenCalled();
    access.permission_overwrites = [];
    // Simulate the Runner transport between the wired public MCP broker and
    // this run's gateway. Neither the session token nor the endpoint is an input.
    const normalizedSessionId=randomUUID();
    await db.insert(authUsers).values({id:responsibleUserId,name:"Requester",email:"requester@example.invalid",
      createdAt:new Date(),updatedAt:new Date()});
    async function bindDot(id:string) {
      const clientId=randomUUID(), bindingId=randomUUID();
      await db.update(agents).set({adapterType:"paperclip_runner",
        adapterConfig:{provider:"openai_dot",dotBindingId:bindingId,allowUnmeteredProvider:true}}).where(eq(agents.id,id));
      await db.insert(mcpOauthClients).values({id:clientId,name:"Dot",redirectUris:["https://example.invalid/callback"]});
      const [grant]=await db.insert(mcpOauthGrants).values({companyId,userId:responsibleUserId,clientId,
        purpose:"agent",agentId:id,resource:"https://example.invalid/mcp/runner",scopes:["paperclip:agent"]}).returning();
      await db.insert(dotAgentBindings).values({id:bindingId,companyId,agentId:id,operatorId:responsibleUserId,
        grantId:grant!.id,status:"ready",readyAt:new Date()});
      return {bindingId,principal:{grant:grant!,actor:{type:"agent" as const,companyId,agentId:id},
        company:{id:companyId,name:"test",issuePrefix:"DSC",status:"active"}}};
    }
    const {bindingId,principal}=await bindDot(agentId);
    const otherId=randomUUID();
    await db.insert(agents).values({id:otherId,companyId,name:"Neighbor",adapterType:"paperclip_runner"});
    const other=await bindDot(otherId);
    await manage({...withdrawal,agentId:otherId}).expect(409);
    await db.update(heartbeatRuns).set({nativeIssueId:issueId,nativeSessionId:normalizedSessionId,
      runtimeMode:"native"}).where(eq(heartbeatRuns.id,runId));
    await db.insert(nativeRunFinalizations).values({runId,companyId,issueId,phase:"running",
      controllerGeneration:1,leaseOwner:"test",leaseExpiresAt:new Date(Date.now()+300000)});
    const ref={companyId,agentId,runId,bindingId,bindingGeneration:1,normalizedSessionId,turnId:randomUUID(),assignmentRevision:1};
    const times={acceptByUnixMs:Date.now()+60000,expiresAtUnixMs:Date.now()+300000};
    vi.stubEnv("PAPERCLIP_API_URL","https://paperclip.example.invalid");
    const runtime={db,agent:{companyId,id:agentId,name:"Dot"},runId};
    expect((await resolveNativeRuntimeMcpSnapshot({...runtime,runId:randomUUID()})).bindingId).toBeNull();
    const writers=async()=> (await gateway.listToolsForSession(token)).filter(t=>t.upstreamToolName==="discord_post_message");
    expect(await writers()).toHaveLength(0);
    await approve("discord_post_message").expect(400);
    const snapshot=await resolveNativeRuntimeMcpSnapshot(runtime);
    expect(snapshot.bindingId).toBeTruthy();
    const servers=await buildPaperclipRuntimeMcpServers({...runtime,expectedAssignmentDigest:snapshot.digest});
    expect(servers).toHaveLength(1);
    const named={gatewayPublicId:new URL(servers[0]!.url).pathname.split("/").pop()!,bearerToken:servers[0]!.token};
    const assigned=await createAssignedMcpTools({gateway,...named});
    const projected=assigned.definitions().filter(t=>typeof t.name==="string" && t.name.includes("discord_thread"));
    expect(projected).toHaveLength(1);
    const projectedName=String(projected[0]!.name);
    const port=dotRunnerBroker(db).port({binding:{companyId,agentId,runId},
      provider:{binding:{companyId,agentId,bindingId,bindingGeneration:1,...times}}});
    const mcp=createDotRunnerMcpTools(db);

    // The broker can redeliver while the Runner is still executing. Mirror
    // Runner command identity, while separate operation IDs reach the gateway.
    const dispatched=new Map<string,{digest:string,done:Promise<void>}>();
    const detach=await port.attach(async op=>{
      const prior=dispatched.get(op.requestId);
      if(prior){
        if(prior.digest!==op.digest) throw Error("changed operation");
        return prior.done;
      }
      const done=Promise.resolve().then(async()=>{
        const outcome=op.action==="accept" ? {status:"accepted"} :
          {result:await assigned.execute({tool:String(op.input.name),arguments:op.input.arguments})};
        await port.settle({sourceEventId:randomUUID(),payload:{binding:ref,requestId:op.requestId,outcome}});
      });
      dispatched.set(op.requestId,{digest:op.digest,done});
      return done;
    });
    try {
      await port.dispatch({sourceEventId:randomUUID(),payload:{binding:ref,...times,tools:projected}});
      const [row]=await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId,runId));
      const assignmentId=row!.id;
      const read="paperclip_dot_read", invoke="paperclip_dot_tool";
      const args=()=>({assignmentId,requestId:randomUUID(),name:projectedName,arguments:{channelId,threadId,limit:1}});
      expect(await mcp.callTool(principal,read,{assignmentId})).toMatchObject({result:{tools:expect.arrayContaining([{name:projectedName}].map(t=>expect.objectContaining(t)))}});
      await mcp.callTool(principal,"paperclip_dot_accept",{assignmentId,requestId:randomUUID()});
      expect(await mcp.callTool(principal,invoke,args())).toMatchObject({
        result:{result:{data:{name:thread.name,messages:[{authorId:requester,content:"earlier text"}]}}}});
      resolve.mockClear(); fetch.mockClear();
      const personal={...principal,actor:{type:"board" as const,userId:responsibleUserId},grant:{...principal.grant,purpose:"personal" as const,agentId:null}};
      expect(await mcp.listTools(personal)).toEqual([]);
      await expect(mcp.callTool(principal,invoke,{...args(),agentId:otherId})).rejects.toThrow();
      for(const denied of [personal,other.principal,principal]){
        if(denied===principal) await db.update(dotAgentBindings).set({generation:2}).where(eq(dotAgentBindings.id,bindingId));
        await expect(mcp.callTool(denied,read,{assignmentId})).rejects.toThrow();
        await expect(mcp.callTool(denied,invoke,args())).rejects.toThrow();
      }
      expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId,assignmentId))).toHaveLength(2);
      expect(resolve).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    } finally { await detach(); }

    expect(await list()).toHaveLength(1);
    await db.update(toolProfiles).set({status:"disabled"}).where(eq(toolProfiles.id,profileId));
    await expect(call()).rejects.toThrow();
    await db.update(toolProfiles).set({status:"active"}).where(eq(toolProfiles.id,profileId));
    await db.insert(toolPolicies).values({companyId,name:"Review history",policyType:"require_approval",
      selectors:{connectionId}});
    // Both retries must see approved before either transaction can claim it.
    async function raceApproval(invoke: typeof call, expected: object) {
      await expect(invoke()).rejects.toMatchObject({reasonCode:"approval_required"});
      const pending = await db.select().from(toolActionRequests).where(eq(toolActionRequests.status,"pending"));
      expect(pending).toHaveLength(1);
      const action = pending[0]!;
      const now = new Date();
      await db.update(issueThreadInteractions).set({status:"accepted",resolvedByUserId:responsibleUserId,
        resolvedAt:now}).where(eq(issueThreadInteractions.id,action.interactionId!));
      await db.update(toolActionRequests).set({status:"approved",decidedAt:now,resolvedAt:now,
        decidedByUserId:responsibleUserId,resolvedByUserId:responsibleUserId}).where(eq(toolActionRequests.id,action.id));
      const write = reviewChanges.writeToolReviewChange;
      let arrivals = 0;
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; release(); }, 5000);
      const spy = vi.spyOn(reviewChanges,"writeToolReviewChange").mockImplementation(async (...args) => {
        if (++arrivals === 2) { clearTimeout(timeout); release(); }
        await barrier;
        return write(...args);
      });
      try {
        const results = await Promise.allSettled([invoke(),invoke()]);
        expect(timedOut).toBe(false);
        expect(arrivals).toBeGreaterThanOrEqual(2);
        expect(results.filter(r=>r.status==="fulfilled")).toMatchObject([{value:{result:{data:expected}}}]);
        const loser = results.find(r=>r.status==="rejected");
        expect(loser?.reason).toBeInstanceOf(ToolGatewayHttpError);
        expect(loser?.reason).toMatchObject({status:409,reasonCode:"discord_replay_unavailable"});
        expect(loser?.reason.details).toEqual({});
        expect(loser?.reason.message).toBe("Discord approval already used. Check the original action before continuing.");
      } finally {
        clearTimeout(timeout);
        spy.mockRestore();
      }
    }
    fetch.mockClear();
    await raceApproval(call,{name:thread.name,messages:[{authorId:requester,content:"earlier text"}]});
    expect(fetch.mock.calls.filter(([url])=>String(url).endsWith(child+"/messages?limit=1"))).toHaveLength(1);
    // A completed approval cannot supply history or authorize another read.
    fetch.mockClear();
    await expect(call(randomUUID())).rejects.toMatchObject({reasonCode:"approval_required"});
    expect(fetch).not.toHaveBeenCalled();
    expect(await list()).toHaveLength(1);
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId,connectionId));
    expect(await list()).toHaveLength(0);
    await expect(call()).rejects.toThrow();
    expect(await review()).toEqual(receipt);
    expect(await list()).toHaveLength(0);
    await toolAccess.putConnectionInstalls(connectionId,{installs:[{targetType:"agent",targetId:agentId}]},actor);
    expect(await list()).toHaveLength(1);
    // Disable the reader with both installation and permitting profile intact.
    resolve.mockClear(); fetch.mockClear();
    const resources = await db.select().from(chatEndpointResources);
    const installs = await db.select().from(toolConnectionInstalls);
    await manage(withdrawal).expect(200, {catalogEntryId,status:"disabled"});
    await manage(withdrawal).expect(409);
    expect(await db.select().from(chatEndpointResources)).toEqual(resources);
    expect(await db.select().from(toolConnectionInstalls)).toEqual(installs);
    expect((await gateway.listToolsForNamedGateway(named)).some(t=>t.upstreamToolName==="discord_thread")).toBe(false);
    await expect(assigned.execute({tool:projectedName,arguments:{channelId,threadId,limit:1}})).rejects.toThrow();
    expect((await resolveNativeRuntimeMcpSnapshot(runtime)).bindingId).toBeNull();
    expect(await buildPaperclipRuntimeMcpServers({...runtime,expectedAssignmentDigest:snapshot.digest})).toEqual([]);
    expect(await list()).toHaveLength(0);
    await expect(call()).rejects.toThrow();
    await expect(review()).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    routes[child]={...thread,name:undefined};
    expect(await history()).toEqual({status:"unavailable"});
    routes[child]={...thread,parent_id:reply};
    expect(await history()).toEqual({status:"unavailable"});
    routes[child]=thread;
    thread.type=12;
    expect(await history()).toEqual({status:"unavailable"});
    thread.type=11;
    delete routes[child+"/thread-members/"+botId];
    expect(await history()).toEqual({status:"unavailable"});
    expect(reads).toBe(4);
    expect(fetch.mock.calls.every(([,init])=>init?.method==="GET")).toBe(true);
    expect(await db.select().from(chatEndpointLeases)).toHaveLength(0);
    expect(JSON.stringify(await db.select().from(chatActions))).not.toContain("fixture");
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.$client.end();
    await temp.cleanup();
  }
},90000);
