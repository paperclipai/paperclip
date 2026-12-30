import {beforeEach,describe,expect,it,vi} from "vitest";
import type {Db} from "@paperclipai/db";
const current=vi.hoisted(()=>({identity:null as null|{stackId:string;canonicalOrigin:string},instanceId:null as string|null,settingsReads:0,
  readDotAuthority: vi.fn(),
}));
vi.mock("../cloud-runtime-identity.js",()=>({getCloudRuntimeIdentity:()=>current.identity}));
vi.mock("../mcp-broker-plugin.js", () => ({
  resolveMcpBrokerInstanceId: async () => current.instanceId,
  sameMcpBrokerIdentity: (left: { instanceId: string }, right: { instanceId: string } | null) =>
    right !== null && left.instanceId === right.instanceId,
  resolveMcpBrokerClient: async () => {
    if (!current.instanceId) return { client: null, transientFailure: false };
    const identity = {
      instanceId: current.instanceId,
      environment: "test" as const,
      brokerBaseUrl: "https://connector.example.test",
      credentialGeneration: "gen-1",
      pluginId: "plugin-mcp",
      pluginKey: "paperclip.cloud-mcp-broker",
      processToken: null,
    };
    return {
      client: {
        pluginId: identity.pluginId,
        pluginKey: identity.pluginKey,
        processToken: null,
        identity,
        isAuthorityCurrent: () => true,
        getCurrentIdentity: async () => (current.instanceId ? { ...identity, instanceId: current.instanceId } : null),
        syncMcpClientMirror: vi.fn(),
        syncMcpRevocationIndex: vi.fn(),
        verifyMcpSubscriptionAuthority: current.readDotAuthority,
      },
      transientFailure: false,
    };
  },
}));
vi.mock("../instance-settings.js",()=>({instanceSettingsService:()=>({getExperimentalReadOnly:async()=>{current.settingsReads++;return{};}})}));
import {cloudEventAuthoritySchema,cloudEventValidationOrigin} from "./cloud-event-authority.js";
import {authorizeDotCloudEvent} from "./dot-cloud-event-authority.js";
import type {McpPrincipal} from "./oauth.js";
import {mcpClientMirrorGeneration} from "./client-mirror-contract.js";
const origin="https://tenant.example.test",central="https://my.example.test",config={origin,resource:origin+"/mcp/paperclip"},authority={token:"opaque-wrapper",expiresAt:Date.now()+60_000,transport:"tenant-personal-v1" as const};
function fixture(patch:Record<string,unknown>={}){
  const receipt={version:1 as const,instanceId:"instance",origin,revision:1,enabled:true,frontDoor:"tenant-personal-v1" as const,deviceStatus:{keyId:"a".repeat(64),generation:"b".repeat(64),count:0},generation:""};receipt.generation=mcpClientMirrorGeneration(receipt);
  const row={revision:1,enabled:true,remoteResponsibility:true,receipt,deviceCutoverAt:new Date(1),deviceCutoverStackId:"stack",...patch};let reads=0;
  return{db:{select:()=>{reads++;return{from:()=>({where:async()=>[row]})};}}as unknown as Db,reads:()=>reads};
}
describe("hosted event authority transport selection",()=>{
  beforeEach(()=>{current.identity={stackId:"stack",canonicalOrigin:origin};current.instanceId="instance";current.settingsReads=0;current.readDotAuthority.mockReset();});
  it("absent marker preserves the existing fixed central origin without tenant metadata reads",async()=>{
    const f=fixture();expect(await cloudEventValidationOrigin(f.db,config,central,{token:"central-wrapper",expiresAt:authority.expiresAt})).toBe(central);expect(f.reads()).toBe(0);expect(current.settingsReads).toBe(0);
  });
  it("current complete mirror derives the exact verified tenant endpoint",async()=>{
    const f=fixture();expect(await cloudEventValidationOrigin(f.db,config,central,authority)).toBe(origin);expect(f.reads()).toBe(1);expect(current.settingsReads).toBe(0);
  });
  it("unknown marker or caller URL never selects a validation endpoint",async()=>{
    for(const value of [{...authority,transport:"unknown"},{...authority,transport:null},{...authority,url:"https://attacker.example"}])expect(cloudEventAuthoritySchema.safeParse(value).success).toBe(false);
    const f=fixture();await expect(cloudEventValidationOrigin(f.db,config,central,{...authority,transport:"unknown"}as unknown as typeof authority)).rejects.toThrow("Invalid hosted");expect(f.reads()).toBe(0);
  });
  it("missing managed authority, connector or central enrollment fails closed",async()=>{
    const f=fixture();current.identity=null;await expect(cloudEventValidationOrigin(f.db,config,central,authority)).rejects.toThrow();current.identity={stackId:"stack",canonicalOrigin:origin};current.instanceId=null;await expect(cloudEventValidationOrigin(f.db,config,central,authority)).rejects.toThrow();current.instanceId="instance";await expect(cloudEventValidationOrigin(f.db,config,undefined,authority)).rejects.toThrow();expect(f.reads()).toBe(0);
  });
  it("pending, disabled, missing cutover and replaced instance receipts cannot use the tenant transport",async()=>{
    for(const patch of [{revision:2},{enabled:false},{remoteResponsibility:false},{deviceCutoverAt:null},{receipt:null}])await expect(cloudEventValidationOrigin(fixture(patch).db,config,central,authority)).rejects.toThrow();
    current.instanceId="replacement";await expect(cloudEventValidationOrigin(fixture().db,config,central,authority)).rejects.toThrow();current.instanceId="instance";
  });
  it("foreign issuer, authorization origin and Dot resource never reuse a personal marker",async()=>{
    for(const value of [{...config,origin:"https://old.example.test"},{...config,authorizationOrigin:"https://foreign.example.test"},{...config,resource:origin+"/mcp/runner"}])await expect(cloudEventValidationOrigin(fixture().db,value,central,authority)).rejects.toThrow();
  });
  it("validates hosted Dot subscription authority against the exact current local grant", async () => {
    const userId = "operator";
    const companyId = "11111111-1111-4111-8111-111111111111";
    const grantId = "22222222-2222-4222-8222-222222222222";
    const resource = `${origin}/mcp/runner`;
    const grant: McpPrincipal["grant"] = {
      id: grantId, userId, companyId, clientId: "tenant-client", purpose: "agent", agentId: null,
      scopes: ["paperclip:agent"], resource, revokedAt: null, revocationRevision: 0, revocationIndexReceipt: null,
      createdAt: new Date(),
    };
    const principal: McpPrincipal = {
      grant,
      actor: { type: "none", source: "mcp_oauth", companyId },
      company: { id: companyId, name: "Test company", issuePrefix: "TEST", status: "active" },
    };
    const oauth = { config: { origin, resource }, authorizeGrant: vi.fn().mockResolvedValue(principal) };
    const proof = { token: "dot-proof", expiresAt: Date.now() + 60_000, transport: "tenant-dot-v1" as const };
    const authority = {
      version: 1, stackId: "stack", instanceId: "instance", userId, companyId, grantId,
      clientId: "cloud-client", upstreamClientId: grant.clientId, resource, expiresAt: proof.expiresAt,
    };
    const db = {} as Db;
    current.readDotAuthority.mockResolvedValueOnce(authority);
    await authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db });
    expect(current.readDotAuthority).toHaveBeenCalledWith({ subject: userId, companyId, serialized: JSON.stringify({ proof: proof.token, resource }) });
    expect(oauth.authorizeGrant).toHaveBeenCalledWith(grantId);

    current.readDotAuthority.mockResolvedValueOnce({ ...authority, upstreamClientId: "another-client" });
    await expect(authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db })).rejects.toMatchObject({ code: -32602 });
    expect(oauth.authorizeGrant).toHaveBeenCalledTimes(1);

    current.readDotAuthority.mockResolvedValueOnce(authority);
    oauth.authorizeGrant.mockRejectedValueOnce(new Error("revoked while Cloud validated the proof"));
    await expect(authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db })).rejects.toMatchObject({ code: -32602 });
    expect(oauth.authorizeGrant).toHaveBeenCalledTimes(2);
  });

});
