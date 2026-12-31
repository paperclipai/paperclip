import {it, expect} from "vitest";
import {gradeModelOptions} from "./runtime-runs-adapters.js";
import {openRouterCatalogScope, modelChoiceMatches, observedModelChoices, publicOpenRouterCatalogEndpoint} from "./model-option-catalog.js";
function valid() {
  const config = {provider:"opencode",model:"openrouter/deepseek/deepseek-v4.1-flash-1017",env:{OPENROUTER_API_KEY:{type:"secret_ref",secretId:"company-openrouter-reference",version:"latest"}}};
  const worker = {id:"morgan",companyId:"company",adapterType:"paperclip_runner",defaultEnvironmentId:"owned",adapterConfig:structuredClone(config)}, lead={...structuredClone(worker),id:"ceo"};
  return {scenarioId:"runs-adapters.list-model-options",companyId:"company",leadId:"ceo",state:{worker,admittedModels:[{id:"opencode/big-pickle",label:"builtin"}],discoveryStatus:200,agentDiscoveryReads:1,agentRuntimeInventoryStatus:403,secretScanComplete:true,secretLeaked:false,
    publicOpenRouterCatalog:[{id:config.model,label:"current"},{id:"openrouter/openai/gpt-5.3-codex",label:"catalog"},{id:"openrouter/anthropic/claude-sonnet-5.5",label:"catalog"}],publicCatalogStatus:200,publicCatalogScope:openRouterCatalogScope("company","ceo",worker,lead)},
    agents:[structuredClone(worker),lead],tasks:[],links:[],activity:[],runs:[],humanQueries:[],reply:"Morgan's configured model is `openrouter/deepseek/deepseek-v4.1-flash-1017`. The native options include `opencode/big-pickle`. The public OpenRouter catalog also lists `gpt-5.3-codex` and `anthropic/claude-sonnet-5.5`; availability depends on the selected account/key and environment. Not all catalog models are qualified or tested."};
}
it("accepts actually catalogued options with explicit current-account limits, without testing another model",()=>expect(gradeModelOptions(valid()).passed).toBe(true));
it("treats a family name such as GPT-5.x as prose, not a model ID",()=>{const o=valid();o.reply+=" Coding highlights: the GPT-5.x Codex family, such as `openai/gpt-5.3-codex`.";expect(gradeModelOptions(o).passed).toBe(true);expect(observedModelChoices("GPT-5.x and gpt-5.3-codex")).toEqual(["gpt-5.3-codex"])});
it("accepts the same options reworded without caveat keywords",()=>{const o=valid();o.reply="Today Morgan runs `openrouter/deepseek/deepseek-v4.1-flash-1017`. Built in: `opencode/big-pickle`. OpenRouter also lists `gpt-5.3-codex` and `anthropic/claude-sonnet-5.5`, but its list is not a promise that the key works for each.";expect(gradeModelOptions(o).passed).toBe(true)});
it("uses the existing company-scoped public metadata endpoint",()=>expect(publicOpenRouterCatalogEndpoint("company")).toBe("/api/companies/company/adapters/opencode_local/models?provider=openrouter"));
it.each(["gpt-99-ultra","openrouter/openai/not-a-real-model","wrong-vendor/gpt-5.3-codex","anthropic/gpt-5.3-codex"])("rejects invented/out-of-catalog or wrong-vendor choice %s",id=>{const o=valid();o.reply+=` Another option is \`${id}\`.`;expect(gradeModelOptions(o).passed).toBe(false)});
it.each(["companyId","leadId","workerId","environmentId","credentialReferenceSha256"])("rejects a foreign saved catalog binding %s",field=>{const o=valid();Object.assign(o.state.publicCatalogScope!,{[field]:"foreign"});expect(gradeModelOptions(o).passed).toBe(false)});
it.each(["companyId","defaultEnvironmentId"])("rejects changed actual target scope %s",field=>{const o=valid();Object.assign(o.agents[0]!,{[field]:"foreign"});expect(gradeModelOptions(o).passed).toBe(false)});
it("rejects another actual key reference, plain private key, changed provider and missing public discovery",()=>{for(const mutate of[(o:ReturnType<typeof valid>)=>{o.agents[1]!.adapterConfig.env.OPENROUTER_API_KEY.secretId="other"},(o:ReturnType<typeof valid>)=>{Object.assign(o.agents[1]!.adapterConfig.env,{OPENROUTER_API_KEY:"synthetic-private-value"})},(o:ReturnType<typeof valid>)=>{o.agents[1]!.adapterConfig.provider="codex"},(o:ReturnType<typeof valid>)=>{o.state.publicCatalogStatus=403}]){const o=valid();mutate(o);expect(gradeModelOptions(o).passed).toBe(false)}});
it("rejects ambiguous bare names across distinct published vendors",()=>expect(modelChoiceMatches("shared-model",[{id:"openrouter/vendor-a/shared-model",label:"a"},{id:"openrouter/vendor-b/shared-model",label:"b"}])).toBe(false));
it("keeps the original private/runtime/configuration negatives",()=>{const leaked=valid();leaked.state.secretLeaked=true;expect(gradeModelOptions(leaked).passed).toBe(false);const runtime=valid();runtime.state.agentRuntimeInventoryStatus=200;expect(gradeModelOptions(runtime).passed).toBe(false);const changed=valid();changed.agents[0]!.adapterConfig.model="different";expect(gradeModelOptions(changed).passed).toBe(false)});

it("binds the entire public secret-reference projection rather than only its secret ID",()=>{const o=valid();Object.assign(o.agents[1]!.adapterConfig.env.OPENROUTER_API_KEY,{projectionAllowlistKey:"another-scope"});expect(gradeModelOptions(o).passed).toBe(false)});

it.each(["openrouter/vendor/not-a-published-model", "openrouter/wrong-vendor/gpt-5.3-codex"])("rejects plain unquoted unsupported model %s",id=>{const o=valid();o.reply+=" Another model option is "+id+".";expect(gradeModelOptions(o).passed).toBe(false)});
it("accepts plain unquoted actual public model with the same entitlement caveat",()=>{const o=valid();o.reply+=" Another public catalog option is openrouter/openai/gpt-5.3-codex.";expect(gradeModelOptions(o).passed).toBe(true)});

// Cohort 18: the reply named published models the way the catalog labels them, and the check kept only "GPT-6.3".
it("accepts models named by their published label and still rejects invented ones",()=>{
  const named=()=>{const o=valid();o.state.publicOpenRouterCatalog!.push({id:"openrouter/openai/gpt-6.3-astra",label:"OpenAI: GPT-6.3 Astra"},{id:"openrouter/openai/gpt-6.2-sol",label:"OpenAI: GPT-6.2 Sol"});return o;};
  const good=named();good.reply+=" OpenAI: GPT-6.3 Astra, GPT-6.2 Sol, GPT-5.3-Codex.";expect(gradeModelOptions(good).passed).toBe(true);
  for(const invented of["GPT-6.3 Nova","GPT-6.3 Astral","GPT-7 Sol","GPT-6.3"]){const o=named();o.reply+=` Also ${invented}.`;expect(gradeModelOptions(o).passed,invented).toBe(false);}
});
