import { expect, it } from "vitest";
import { stripTypeScriptTypes } from "node:module";
import { createHash } from "node:crypto";
import { startOpenCodeMcpBridge } from "../drivers/opencode/mcp-bridge.js";
import { readFile } from "node:fs/promises";
import { createOpenCodeFinishDiagnosticForwarder } from "./opencode-proxy-finish-diagnostics.js";
import { createOpenCodeProxyOutput } from "./opencode-proxy-output.js";
const offered = { schema: "paperclip.opencode.finish-input-diagnostic/v1", stage: "offered", schemaSha256: "a".repeat(64) };
const rejected = { ...offered, stage: "input_rejected", callIdSha256: "b".repeat(64), validationCategory: "continuation", rootShape: "object", continuationShape: "string" };
it("retains closed diagnostics through normal warning output before an empty-response failure", async () => {
  const frames: unknown[] = [], output = createOpenCodeProxyOutput(frame => frames.push(frame));
  const forward = createOpenCodeFinishDiagnosticForwarder(output.send);
  forward.diagnostic(JSON.stringify(offered));
  expect(frames).toEqual([]);
  expect(forward.bind("actual-session")).toBe(true);
  expect(frames).toEqual([]);
  forward.diagnostic(JSON.stringify(rejected));
  output.send({ method: "turn/completed", params: { threadId: "actual-session", turn: { status: "failed", error: { code: "opencode_empty_response" } } } });
  expect(frames).toEqual([
    { method: "warning", params: { threadId: "actual-session", message: JSON.stringify(offered) } },
    { method: "warning", params: { threadId: "actual-session", message: JSON.stringify(rejected) } },
    expect.objectContaining({ method: "turn/completed" }),
  ]);
  const source = await readFile(new URL("./opencode-app-server-proxy.ts", import.meta.url), "utf8");
  expect(source).toContain("finishDiagnostics.diagnostic(message)");
  expect(source).toContain("finishDiagnostics.bind(session.ids().driverSessionId)");
  expect(source).toContain('process.stderr.write(`[opencode] ${message}\\n`)');
});
it("rejects unbound rejections, foreign binding/schema, unknown fields and arbitrary text", () => {
  const frames: unknown[] = [], forward = createOpenCodeFinishDiagnosticForwarder(frame => frames.push(frame));
  forward.diagnostic(JSON.stringify(rejected));
  forward.diagnostic("arbitrary private text");
  forward.diagnostic(JSON.stringify({ ...offered, threadId: "foreign" }));
  expect(frames).toEqual([]);
  forward.diagnostic(JSON.stringify(offered));
  expect(forward.bind("actual-session")).toBe(true);
  expect(forward.bind("foreign-session")).toBe(false);
  for (const invalid of [{ ...rejected, schemaSha256: "c".repeat(64) }, { ...rejected, input: "private" }, { ...rejected, rootShape: {} }, { ...rejected, rootShape: ["object"] }, { ...rejected, continuationShape: "invalid" }]) forward.diagnostic(JSON.stringify(invalid));
  expect(frames).toHaveLength(0);
  for (let i = 0; i < 12; i++) forward.diagnostic(JSON.stringify(rejected));
  forward.diagnostic(JSON.stringify(offered));
  expect(frames).toHaveLength(9);
  expect(JSON.stringify(frames)).not.toMatch(/private|foreign/);
});

it("forwards from the actual proxy open callback instead of losing normal semantic failure diagnostics to stderr", async () => {
  const source=await readFile(new URL("./opencode-app-server-proxy.ts",import.meta.url),"utf8");
  const body=stripTypeScriptTypes(source.slice(source.indexOf("async function open("),source.indexOf("function threadResponse(")));
  const frames:unknown[]=[],stderr:string[]=[],output=createOpenCodeProxyOutput(frame=>frames.push(frame));
  let diagnostic:(message:string)=>void=()=>{};
  const added:boolean[]=[];
  class Driver {
    constructor(options:{addCompletionTools:boolean;onDiagnostic:(message:string)=>void}) { diagnostic=options.onDiagnostic; added.push(options.addCompletionTools); }
    async openSession() { diagnostic(JSON.stringify(offered));return {ids:()=>({driverSessionId:"actual-session",providerSessionId:"actual-session"})}; }
  }
  const invoke=new Function("OpenCodeServerDriver","createOpenCodeFinishDiagnosticForwarder","send","process","tools",`
    let session=null,driver,eventPump,cwd,activeModel,activeCompletionContract;
    const openCodeProxyCompletionContract=()=>undefined;
    const activeRunId="run",launchBinding={},resolve=x=>x,text=(x,f="")=>typeof x==="string"?x:f,record=x=>x;
    const runtimeDirectory=()=>"/synthetic",withoutAmbientOpenCodeCommand=()=>({}),parseOpenCodeProxyPermissionMode=()=>"allow",openCodeProxyTaskEnvelope=()=>({});
    const openCodeProxyCompletionFeedback=()=>()=>{},requestController=()=>{},pumpEvents=async()=>{},failProxy=()=>{},threadResponse=id=>({thread:{id}});
    ${body}
    return open({model:"provider/model",cwd:"/synthetic",...(tools?{dynamicTools:tools}:{})},false);
  `);
  const openWith=(tools:unknown,send:(value:Record<string,unknown>)=>void)=>invoke(Driver,createOpenCodeFinishDiagnosticForwarder,send,{env:{},cwd:()=>"/synthetic",stderr:{write:(message:string)=>stderr.push(message)}},tools);
  // Only a controller that sends no catalog gets the completion tools added.
  await openWith(undefined,()=>{});
  stderr.length=0;
  await openWith([],output.send);
  expect(added).toEqual([true,false]);
  expect(frames).toEqual([]);
  diagnostic(JSON.stringify(rejected));
  diagnostic("unrelated private diagnostic");
  output.send({method:"turn/completed",params:{threadId:"actual-session",turn:{status:"failed",error:{code:"opencode_empty_response"}}}});
  expect(frames).toHaveLength(3);
  expect(frames.slice(0,2)).toEqual([offered,rejected].map(value=>({method:"warning",params:{threadId:"actual-session",message:JSON.stringify(value)}})));
  expect(stderr).toHaveLength(3);
  expect(JSON.stringify(frames)).not.toContain("unrelated private diagnostic");
});

it("keeps healthy open and success silent", () => {
  const frames:unknown[]=[],output=createOpenCodeProxyOutput(frame=>frames.push(frame));
  const forward=createOpenCodeFinishDiagnosticForwarder(output.send);
  forward.diagnostic(JSON.stringify(offered));forward.bind("healthy-session");
  output.send({method:"turn/completed",params:{threadId:"healthy-session",turn:{status:"completed"}}});
  expect(frames).toEqual([{method:"turn/completed",params:{threadId:"healthy-session",turn:{status:"completed"}}}]);
});

it("retains the actual MCP producer's offered schema and rejected shape records", async () => {
  const frames:Array<{params:{message:string}}>=[];
  const forward=createOpenCodeFinishDiagnosticForwarder(frame=>frames.push(frame));
  const bridge=await startOpenCodeMcpBridge({handler:async()=>({accepted:true}),onDiagnostic:forward.diagnostic});
  const rpc=async(id:number,method:string,params?:unknown)=>(await fetch(bridge.url,{method:"POST",headers:{Authorization:`Bearer ${bridge.secret}`,"Content-Type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id,method,params})})).json() as Promise<{result:{tools:Array<{name:string;inputSchema:unknown}>;isError?:boolean}}>;
  try {
    expect(frames).toEqual([]);forward.bind("actual-session");expect(frames).toEqual([]);
    const tools=await rpc(1,"tools/list"),schema=tools.result.tools.find((tool:{name:string})=>tool.name==="paperclip_finish")!.inputSchema;
    const report={reportedWorkDisposition:"done",summary:"Synthetic complete response",completionClaim:{contractRevision:"1",objectiveSatisfied:true,criteria:[],remainingWork:[]},evidence:[],verification:[]};
    const result=await rpc(2,"tools/call",{name:"paperclip_finish",arguments:{...report,continuation:"SYNTHETIC_PRIVATE_INPUT"}});
    expect(result.result.isError).toBe(true);
    const finishFrames=frames.filter(frame=>frame.params.message.includes("finish-input-diagnostic"));
    expect(finishFrames).toHaveLength(2);
    const [actualOffered,actualRejected]=finishFrames.map(frame=>JSON.parse(frame.params.message));
    expect(actualOffered).toEqual({...offered,schemaSha256:createHash("sha256").update(JSON.stringify(schema)).digest("hex")});
    expect(actualRejected).toEqual({...actualOffered,stage:"input_rejected",callIdSha256:createHash("sha256").update("2").digest("hex"),validationCategory:"continuation",rootShape:"object",continuationShape:"string"});
    expect(JSON.stringify(frames)).not.toContain("SYNTHETIC_PRIVATE_INPUT");
  } finally {await bridge.close();}
});

it("forwards closed tool delivery records after binding and drops any record that could carry tool data", () => {
  const frames: unknown[] = [], forward = createOpenCodeFinishDiagnosticForwarder(frame => frames.push(frame));
  const delivery = { schema: "paperclip.opencode.tool-delivery-diagnostic/v1", callIdSha256: "d".repeat(64),
    socketRequestIndex: 1, socketIdleMs: null, handlerMs: 512, outcome: "result", written: true };
  forward.diagnostic(JSON.stringify(delivery));
  expect(frames).toEqual([]);
  expect(forward.bind("actual-session")).toBe(true);
  for (const invalid of [{ ...delivery, result: "private" }, { ...delivery, callIdSha256: "3" }, { ...delivery, outcome: "private" }, { ...delivery, outcome: ["result"] },
    { ...delivery, socketIdleMs: -1 }, { ...delivery, handlerMs: "512" }, { ...delivery, written: "yes" }]) forward.diagnostic(JSON.stringify(invalid));
  expect(frames).toEqual([]);
  forward.diagnostic(JSON.stringify({ ...delivery, socketRequestIndex: 2, socketIdleMs: 5270 }));
  expect(frames).toEqual([{ method: "warning", params: { threadId: "actual-session",
    message: JSON.stringify({ ...delivery, socketRequestIndex: 2, socketIdleMs: 5270 }) } }]);
});

it("forwards delivery records with argument names and drops names that could carry values", () => {
  const frames: { params: { message: string } }[] = [];
  const forward = createOpenCodeFinishDiagnosticForwarder(frame => frames.push(frame as never));
  forward.bind("session");
  const delivery = { schema: "paperclip.opencode.tool-delivery-diagnostic/v1", callIdSha256: "e".repeat(64),
    socketRequestIndex: 1, socketIdleMs: null, handlerMs: 4, outcome: "result", written: true,
    argumentNames: ["operationId", "pathParams", "query", "responseText"], argumentNamesTruncated: false, undeclaredArgumentCount: 0 };
  for (const bad of [
    { ...delivery, argumentNames: ["body value"] },
    { ...delivery, argumentNames: "operationId" },
    { ...delivery, argumentNames: Array.from({ length: 20 }, (_, n) => `${n}${"a".repeat(60)}`) },
    { ...delivery, argumentNamesTruncated: "no" },
    { ...delivery, undeclaredArgumentCount: -1 },
    { ...delivery, undeclaredArgumentCount: "1" },
  ]) forward.diagnostic(JSON.stringify(bad));
  expect(frames).toEqual([]);
  forward.diagnostic(JSON.stringify(delivery));
  forward.diagnostic(JSON.stringify({ ...delivery, argumentNames: null }));
  expect(frames.map(frame => JSON.parse(frame.params.message).argumentNames)).toEqual([delivery.argumentNames, null]);
});

it("forwards closed input-coercion records and drops any that could carry values", () => {
  const frames: { params: { message: string } }[] = [];
  const forward = createOpenCodeFinishDiagnosticForwarder(frame => frames.push(frame as never));
  forward.bind("session");
  const record = { schema: "paperclip.runner.tool-input-coerced/v1", tool: "paperclip_finish", callIdSha256: "c".repeat(64), coercion: "json_string_to_object", paths: ["/continuation", "/evidence/0"] };
  forward.diagnostic(JSON.stringify(record));
  for (const bad of [
    { ...record, value: "secret" },
    { ...record, paths: ["/continuation value"] },
    { ...record, paths: [] },
    { ...record, coercion: "other" },
    { ...record, tool: "x y" },
  ]) forward.diagnostic(JSON.stringify(bad));
  expect(frames.map(frame => JSON.parse(frame.params.message))).toEqual([record]);
});

it("forwards provider response measurements and drops any record that could carry model output", () => {
  const frames: { params: { message: string } }[] = [];
  const forward = createOpenCodeFinishDiagnosticForwarder(frame => frames.push(frame as never));
  forward.bind("session");
  const measured = { schema: "paperclip.opencode.provider-response-diagnostic/v1", outcome: "trailing_output_ended",
    providerRequestId: "gen-1-abc", elapsedMs: 16_000, usableIdleMs: 15_000, frameIdleMs: 3, frames: 900, emptyFrames: 0, keepAlives: 2,
    reasoningChars: 40, textChars: 0, toolArgumentChars: 300, ignoredArgumentChars: 5_000, whitespaceChars: 5_010,
    toolCalls: 1, incompleteToolCalls: 0, tailRepeatPercent: 100, finishReason: null, completionTokens: null };
  const { frames: _frames, ...missing } = measured;
  for (const bad of [{ ...measured, content: "private" }, { ...measured, outcome: "private" }, { ...measured, textChars: "private" },
    { ...measured, providerRequestId: "private words" }, { ...measured, finishReason: "private words" }, missing]) forward.diagnostic(JSON.stringify(bad));
  expect(frames).toEqual([]);
  forward.diagnostic(JSON.stringify(measured));
  expect(frames.map(frame => JSON.parse(frame.params.message))).toEqual([measured]);
});
