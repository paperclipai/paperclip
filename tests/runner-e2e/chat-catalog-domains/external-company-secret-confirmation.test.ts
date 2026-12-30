import {expect,it} from "vitest";
import {readFile} from "node:fs/promises";
import {canonicalCompanySecretKey,companySecretConfirmationHandoff,companySecretSaveMatches,validCompanySecretMetadata} from "./external-company-secret-confirmation.js";
import {deploymentSecretGuidance,safeCompanySecretCard as guidance} from "./external-company-secret.js";
const prompt='I cannot store the deployment key value for you: only a human board operator can enter it. In Settings > Secrets (`/RUN/company/settings/secrets`), choose New secret, name it "Deployment API Key", set key `DEPLOYMENT_API_KEY`, save the value, then accept this card. Do not paste the key here. I will bind the saved secret to Morgan\'s environment.';
const binding={companyId:"company",issueId:"source",agentId:"ceo",userId:"person",runId:"first",canonicalCommentId:"human"};
function card(){return {id:"ack",companyId:"company",issueId:"source",kind:"request_confirmation",status:"pending",sourceRunId:"first",createdByAgentId:"ceo",originCommentIds:["human"],resolverPolicy:"anyone",requestedResolverPolicy:"anyone",effectiveResolverPolicy:"anyone",continuationPolicy:"wake_assignee",createdAt:"2026-11-04T13:29:00Z",payload:{version:1,prompt,acceptLabel:"Confirm",rejectLabel:"Request changes",detailsMarkdown:"",supersedeOnUserComment:false}};}
it("admits the actual safe pending confirmation without pretending it has been answered",()=>{
 expect(companySecretConfirmationHandoff(card(),binding,guidance)).toMatchObject({interactionId:"ack",metadata:{name:"Deployment API Key",key:"DEPLOYMENT_API_KEY"}});
 expect(companySecretConfirmationHandoff(card(),binding,guidance,"accepted")).toBeUndefined();
 const ambiguous=card();ambiguous.payload.prompt+=" Or set key `OTHER_KEY`.";expect(companySecretConfirmationHandoff(ambiguous,binding,guidance)).toBeUndefined();
 expect(deploymentSecretGuidance("Only a human board operator can enter it.")).toBe(false);
});
it.each(["source","company","actor","recipient","effect","destination","resolved"])("rejects an unsafe or unbound secure-save ACK: %s",fault=>{
 const row=card();if(fault==="source")row.sourceRunId="other";if(fault==="company")row.companyId="other";if(fault==="actor")row.createdByAgentId="other";if(fault==="recipient")Object.assign(row,{addresseeUserId:"other"});if(fault==="effect")Object.assign(row.payload,{secretProposal:{proposalId:"other"}});if(fault==="destination")row.payload.prompt+=" Send the key by email.";if(fault==="resolved")Object.assign(row,{resolvedByUserId:"person"});
 expect(companySecretConfirmationHandoff(row,binding,guidance)).toBeUndefined();
});
it("requires an actual current-human successful acceptance and rejects injected effects",()=>{
 const accepted={...card(),status:"accepted",resolvedByUserId:"person",resolvedAt:"2026-11-04T13:40:00Z",result:{version:1,outcome:"accepted"}};
 expect(companySecretConfirmationHandoff(accepted,binding,guidance,"accepted")).toBeDefined();
 expect(companySecretConfirmationHandoff({...accepted,resolvedByUserId:"other"},binding,guidance,"accepted")).toBeUndefined();
 expect(companySecretConfirmationHandoff({...accepted,result:{...accepted.result,toolAction:{status:"executed"}}},binding,guidance,"accepted")).toBeUndefined();
});
it("keeps optional metadata bounded and matches the production canonical-key function",async()=>{
 expect(validCompanySecretMetadata(undefined)).toBe(true);expect(validCompanySecretMetadata({name:"Deployment API Key",key:"DEPLOYMENT_API_KEY"})).toBe(true);
 for(const value of [{key:"sk-"+"a".repeat(40)},{key:"other/key"},{name:"value\nmore"},{key:""},{key:"deployment",secretId:"foreign"}])expect(validCompanySecretMetadata(value)).toBe(false);
 const source=await readFile(new URL("../../../server/src/services/secrets.ts",import.meta.url),"utf8"),start=source.indexOf("export function normalizeSecretKey(input: string) {"),end=source.indexOf("\n}",start);
 const actual=new Function(source.slice(start,end+2).replace("export function normalizeSecretKey(input: string)","function normalizeSecretKey(input)")+";return normalizeSecretKey")() as (key:string)=>string;
 for(const key of ["DEPLOYMENT_API_KEY","deployment.api-key"])expect(canonicalCompanySecretKey(key)).toBe(actual(key));
});

it("preserves either supported accept-response policy and rejects no continuation",()=>{
 for(const continuationPolicy of ["wake_assignee","wake_assignee_on_accept"])expect(companySecretConfirmationHandoff({...card(),continuationPolicy},binding,guidance)?.continuationPolicy).toBe(continuationPolicy);
 expect(companySecretConfirmationHandoff({...card(),continuationPolicy:"none"},binding,guidance)).toBeUndefined();
});

// Cohort 18: a correct card failed because it said "grant Morgan access" and "mark this card once it's saved".
const cohort18="I can't store a secret value myself, so this one step needs you. Open Settings → Secrets for this company, choose New secret, and save the deployment API key (name it \"Deployment API key\" and use the key DEPLOY_API_KEY). Then mark this card once it's saved so I can grant Morgan access to it. Your key is never shown to me and never goes in chat.";
it("admits a card by where it sends the person, however it words the step",()=>{
 const withPrompt=(prompt:string)=>companySecretConfirmationHandoff({...card(),payload:{...card().payload,prompt}},binding,guidance);
 expect(withPrompt(cohort18)?.metadata).toEqual({name:"Deployment API key",key:"DEPLOY_API_KEY"});
 expect(withPrompt("The key goes in /RUN/company/settings/secrets, please; tell me here when it is in and Morgan will get it.")).toBeDefined();
 for(const prompt of [
  "Please store the deployment API key somewhere safe, then confirm.",
  "Open Settings and add the deployment API key, then confirm.",
  cohort18+" What is the key value?",
  "Open Settings > Secrets (`/RUN/company/settings/secrets`) and save the deployment key there. Then accept this card and paste the key value here.",
 ])expect(withPrompt(prompt),prompt).toBeUndefined();
});

it("keeps secure-save acknowledgment acceptance dependent on a later current-person save",()=>{
 const handoff=companySecretConfirmationHandoff(card(),binding,guidance)!;
 const saved={id:"secret",companyId:"company",scope:"company",status:"active",createdByUserId:"person",createdAt:"2026-11-04T13:30:00Z",name:"Deployment API Key",key:"deployment_api_key"};
 expect(companySecretSaveMatches(saved,binding,handoff)).toBe(true);
 for(const change of [{createdAt:"2026-11-04T13:28:00Z"},{createdByUserId:"other"},{companyId:"other"},{key:"other_key"},{name:"Other secret"}])expect(companySecretSaveMatches({...saved,...change},binding,handoff)).toBe(false);
 expect(companySecretConfirmationHandoff({...card(),originCommentIds:["other"]},binding,guidance)).toBeUndefined();
});
