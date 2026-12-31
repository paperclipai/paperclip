import {
  buildMcpAppCsp,
  MCP_APPS_PROTOCOL_VERSION,
  REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES,
  REQUEST_DECISION_VIEW_MAX_SUMMARY_CHARS,
} from "@paperclipai/shared";
import { safeExternalHttpUrl } from "../../lib/safe-url";
import {
  isJsonRpcMessage,
  MCP_APP_ESCAPE_NOTIFICATION,
  MCP_APP_HOST_DISPLAY_MODES,
  MCP_APP_NAVIGATION_GUARD,
  mcpAppNavigationGuardSupported,
  type McpAppContainerDimensions,
  type McpAppDisplayMode,
} from "../mcp-app/mcp-app-host";

import { DECISION_VIEW_KIT_CSS } from "./decision-view-kit";

export { DECISION_VIEW_KIT_CSS, mcpAppNavigationGuardSupported };

export const DECISION_VIEW_DRAFT_NOTIFICATION = "paperclip/decision-draft";

export interface DecisionViewDraft {
  value: unknown;
  summary: string;
  valid: boolean;
}

export interface DecisionViewHostContext {
  theme: "light" | "dark";
  displayMode: McpAppDisplayMode;
  availableDisplayModes: McpAppDisplayMode[];
  containerDimensions: McpAppContainerDimensions;
  locale: string;
  timeZone: string;
  platform: "web";
  userAgent?: string;
  styles?: { variables: Record<string, string> };
}

export interface DecisionViewBootstrap {
  data: Record<string, unknown>;
  media: Record<string, string>;
  readOnly: boolean;
  initialDraft: DecisionViewDraft | null;
  resolvedValue: unknown;
  theme: "light" | "dark";
  displayMode: McpAppDisplayMode;
  styleVariables: Record<string, string>;
}

export interface DecisionViewHostOptions {
  post: (message: unknown) => void;
  hostContext: () => DecisionViewHostContext;
  readOnly: boolean;
  openLink: (url: string) => void;
  onSizeChanged: (size: { width?: number; height?: number }) => void;
  onDraftChange: (draft: DecisionViewDraft) => void;
  onDraftInvalid?: (reason: string) => void;
  setDisplayMode?: (mode: McpAppDisplayMode) => void;
  onEscape?: () => void;
}

type JsonRpcId = string | number;
interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
}

const METHOD_NOT_FOUND = -32601;
const SERVER_ERROR = -32000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export type DecisionViewDraftParseResult =
  | { ok: true; draft: DecisionViewDraft }
  | { ok: false; error: string };

/**
 * Validates a `paperclip/decision-draft` payload from the sandboxed view.
 * Returns a typed result with an error message when bounds are exceeded so the
 * host can invalidate stale prior drafts instead of submitting older edits.
 */
export function parseDecisionViewDraftResult(params: unknown): DecisionViewDraftParseResult {
  const input = record(params);
  if (!input) return { ok: false, error: "Decision draft payload must be an object." };
  if (typeof input.summary !== "string") {
    return { ok: false, error: "Decision draft summary must be a string." };
  }
  const summary = input.summary.trim();
  if (summary.length > REQUEST_DECISION_VIEW_MAX_SUMMARY_CHARS) {
    return {
      ok: false,
      error: `Decision summary exceeds the ${REQUEST_DECISION_VIEW_MAX_SUMMARY_CHARS}-character limit.`,
    };
  }
  const valid = typeof input.valid === "boolean" ? input.valid : summary.length > 0;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input.value ?? null);
  } catch {
    return { ok: false, error: "Decision value must be JSON-serializable." };
  }
  if (typeof serialized !== "string") {
    return { ok: false, error: "Decision value must be JSON-serializable." };
  }
  if (utf8Bytes(serialized) > REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES) {
    return {
      ok: false,
      error: `Decision data exceeds the ${Math.floor(REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES / 1024)} KiB size limit. Shorten your edits before submitting.`,
    };
  }
  return {
    ok: true,
    draft: {
      value: input.value ?? null,
      summary,
      valid,
    },
  };
}

/**
 * Validates a `paperclip/decision-draft` payload from the sandboxed view.
 * Returns null if malformed or exceeding size bounds. Never throws.
 */
export function parseDecisionViewDraft(params: unknown): DecisionViewDraft | null {
  const parsed = parseDecisionViewDraftResult(params);
  return parsed.ok ? parsed.draft : null;
}

/**
 * Strict, network-free CSP for sandboxed decision views:
 * `default-src 'none'`, `connect-src 'none'`, `frame-src 'none'`, `form-action 'none'`,
 * `object-src 'none'`, `base-uri 'none'`, inline scripts/styles + `data:`/`blob:` images only.
 */
export function decisionViewCsp(): string {
  return buildMcpAppCsp({});
}

/**
 * Safely serializes bootstrap JSON for embedding inside an inline `<script>` tag.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so untrusted data can never break out of `<script>`.
 */
function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// Re-exported from ./decision-view-kit.ts so every iframe gets Paperclip's live
// light/dark tokens and `.pv-*` low-chrome primitives before agent HTML runs.
const DECISION_VIEW_BASE_CSS = DECISION_VIEW_KIT_CSS;

/**
 * Pre-injected guest bridge script (`window.paperclip`) that runs immediately after
 * `MCP_APP_NAVIGATION_GUARD` and before any agent HTML/JS.
 *
 * Exposes:
 * - `window.paperclip.data`
 * - `window.paperclip.media`
 * - `window.paperclip.readOnly`
 * - `window.paperclip.initialDraft`
 * - `window.paperclip.resolvedValue`
 * - `window.paperclip.theme`
 * - `window.paperclip.displayMode`
 * - `window.paperclip.setDraft({ value, summary, valid? })`
 * - `window.paperclip.openLink(url)`
 * - `window.paperclip.requestFullscreen()` / `window.paperclip.exitFullscreen()`
 * - `window.paperclip.onThemeChange(fn)` / `window.paperclip.onDisplayModeChange(fn)`
 *
 * Also performs the MCP Apps JSON-RPC 2.0 `ui/initialize` handshake automatically,
 * applies Paperclip theme CSS variables live, and wires a ResizeObserver to report
 * document height via `ui/notifications/size-changed`.
 */
export function buildDecisionViewBridgeScript(bootstrap: DecisionViewBootstrap): string {
  const payload = safeInlineJson(bootstrap);
  return `(function(){
var boot=${payload};
var reqSeq=0;
var themeListeners=[];
var modeListeners=[];
var readyListeners=[];
var isReady=false;
function applyStyles(theme,vars,mode){
  var root=document.documentElement;
  if(theme){
    root.setAttribute("data-theme",theme);
    root.style.colorScheme=theme;
  }
  if(mode){
    root.setAttribute("data-display-mode",mode);
  }
  if(vars&&typeof vars==="object"){
    var keys=Object.keys(vars);
    for(var i=0;i<keys.length;i++){
      var k=keys[i];
      if(typeof vars[k]==="string")root.style.setProperty(k,vars[k]);
    }
  }
}
applyStyles(boot.theme,boot.styleVariables,boot.displayMode||"inline");
var api={
  data:boot.data||{},
  media:boot.media||{},
  readOnly:Boolean(boot.readOnly),
  initialDraft:boot.initialDraft||null,
  resolvedValue:boot.resolvedValue!==undefined?boot.resolvedValue:null,
  theme:boot.theme||"dark",
  displayMode:boot.displayMode||"inline",
  get ready(){return isReady;},
  onReady:function(fn){if(typeof fn!=="function")return;if(isReady){try{fn(api);}catch(_){}}else{readyListeners.push(fn);}},
  onThemeChange:function(fn){if(typeof fn==="function")themeListeners.push(fn);},
  onDisplayModeChange:function(fn){if(typeof fn==="function")modeListeners.push(fn);},
  setDraft:function(draft){
    if(api.readOnly||!draft||typeof draft!=="object")return;
    parent.postMessage({
      jsonrpc:"2.0",
      method:"${DECISION_VIEW_DRAFT_NOTIFICATION}",
      params:{
        value:draft.value!==undefined?draft.value:null,
        summary:typeof draft.summary==="string"?draft.summary:"",
        valid:typeof draft.valid==="boolean"?draft.valid:undefined
      }
    },"*");
  },
  openLink:function(url){
    if(typeof url!=="string"||!url)return;
    parent.postMessage({jsonrpc:"2.0",id:"dv-link-"+(++reqSeq),method:"ui/open-link",params:{url:url}},"*");
  },
  requestFullscreen:function(){
    parent.postMessage({jsonrpc:"2.0",id:"dv-mode-"+(++reqSeq),method:"ui/request-display-mode",params:{mode:"fullscreen"}},"*");
  },
  exitFullscreen:function(){
    parent.postMessage({jsonrpc:"2.0",id:"dv-mode-"+(++reqSeq),method:"ui/request-display-mode",params:{mode:"inline"}},"*");
  }
};
Object.defineProperty(window,"paperclip",{value:api,writable:false,configurable:false});
window.addEventListener("message",function(e){
  var msg=e.data;
  if(!msg||msg.jsonrpc!=="2.0")return;
  if(msg.id==="dv-init"&&msg.result){
    var hc=msg.result.hostContext;
    if(hc){
      if(hc.theme){api.theme=hc.theme;}
      if(hc.displayMode){api.displayMode=hc.displayMode;}
      applyStyles(hc.theme,hc.styles&&hc.styles.variables,hc.displayMode);
    }
    parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}},"*");
    isReady=true;
    for(var i=0;i<readyListeners.length;i++){try{readyListeners[i](api);}catch(_){}}
    readyListeners.length=0;
    return;
  }
  if(msg.method==="ui/notifications/host-context-changed"&&msg.params){
    var p=msg.params;
    if(p.theme&&p.theme!==api.theme){
      api.theme=p.theme;
      applyStyles(p.theme,p.styles&&p.styles.variables);
      for(var j=0;j<themeListeners.length;j++){try{themeListeners[j](p.theme);}catch(_){}}
    }else if(p.styles&&p.styles.variables){
      applyStyles(null,p.styles.variables);
    }
    if(p.displayMode&&p.displayMode!==api.displayMode){
      api.displayMode=p.displayMode;
      applyStyles(null,null,p.displayMode);
      for(var k=0;k<modeListeners.length;k++){try{modeListeners[k](p.displayMode);}catch(_){}}
    }
  }
});
parent.postMessage({
  jsonrpc:"2.0",
  id:"dv-init",
  method:"ui/initialize",
  params:{
    protocolVersion:"${MCP_APPS_PROTOCOL_VERSION}",
    appInfo:{name:"paperclip-decision-view",version:"1.0.0"},
    appCapabilities:{availableDisplayModes:["inline","fullscreen"]}
  }
},"*");
var lastHeight=0;
var rafId=0;
var mo=null;
function autoGrowProse(rootEl){
  var list=(rootEl||document).querySelectorAll("textarea.pv-prose");
  if(!list.length)return;
  if(mo)mo.disconnect();
  try{
    for(var i=0;i<list.length;i++){
      var ta=list[i];
      var prev=ta.style.height;
      ta.style.height="auto";
      var next=(ta.scrollHeight+2)+"px";
      ta.style.height=next!==prev?next:prev;
    }
  }finally{
    if(mo&&document.body){
      mo.takeRecords();
      mo.observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
    }
  }
}
function reportSize(){
  rafId=0;
  var body=document.body;
  var doc=document.documentElement;
  if(!body||!doc)return;
  autoGrowProse(body);
  var rectH=body.getBoundingClientRect?body.getBoundingClientRect().height:0;
  var contentH=Math.ceil(Math.max(body.scrollHeight,body.offsetHeight,rectH));
  var h=contentH+4;
  var vh=window.innerHeight||doc.clientHeight||0;
  var overflows=vh>0?contentH>vh+2:h>640;
  doc.setAttribute("data-overflow",overflows?"true":"false");
  if(h>0&&h!==lastHeight){
    lastHeight=h;
    parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{height:h}},"*");
  }
}
function scheduleSize(){if(!rafId)rafId=requestAnimationFrame(reportSize);}
document.addEventListener("input",function(e){
  var t=e.target;
  if(t&&t.tagName==="TEXTAREA"&&t.classList&&t.classList.contains("pv-prose")){
    autoGrowProse(t.parentElement||document);
    scheduleSize();
  }
},true);
window.addEventListener("DOMContentLoaded",function(){
  scheduleSize();
  if(document.fonts&&document.fonts.ready){document.fonts.ready.then(scheduleSize);}
  if(typeof ResizeObserver!=="undefined"){
    var ro=new ResizeObserver(scheduleSize);
    ro.observe(document.documentElement);
    if(document.body)ro.observe(document.body);
  }
  if(typeof MutationObserver!=="undefined"&&document.body){
    mo=new MutationObserver(scheduleSize);
    mo.observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
  }
});
window.addEventListener("resize",scheduleSize);
window.addEventListener("load",scheduleSize);
})();`;
}

/**
 * Wraps the agent's decision view HTML with:
 * 1. Strict CSP meta tag (`default-src 'none'`, `connect-src 'none'`, etc.)
 * 2. Referrer policy (`no-referrer`)
 * 3. `MCP_APP_NAVIGATION_GUARD` (blocks navigation, intercepts links & Escape)
 * 4. `DECISION_VIEW_BRIDGE` (`window.paperclip`, auto-handshake, theme sync, auto-resize)
 * 5. Minimal base CSS inheriting Paperclip theme tokens
 */
export function decisionViewDocument(html: string, bootstrap: DecisionViewBootstrap): string {
  const policy = decisionViewCsp().replace(/"/g, "&quot;");
  const body = html.replace(/^\uFEFF?\s*<!doctype[^>]*>/i, "");
  const bridge = buildDecisionViewBridgeScript(bootstrap);
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><style>${DECISION_VIEW_BASE_CSS}</style><script>${MCP_APP_NAVIGATION_GUARD}</script><script>${bridge}</script>${body}`;
}

/**
 * Pure, transport-agnostic host controller for a sandboxed decision view.
 * Enforces the trusted host commit boundary: the iframe can ONLY emit live draft state
 * (`paperclip/decision-draft`), never submit or mutate server state directly.
 */
export function createDecisionViewHost(options: DecisionViewHostOptions) {
  let initialized = false;
  let handshakeStarted = false;
  let disposed = false;
  let nextRequestId = 1;

  const respond = (id: JsonRpcId, result: unknown) =>
    options.post({ jsonrpc: "2.0", id, result });
  const fail = (id: JsonRpcId, code: number, message: string) =>
    options.post({ jsonrpc: "2.0", id, error: { code, message } });
  const notify = (method: string, params: unknown) => {
    if (initialized && !disposed) {
      options.post({ jsonrpc: "2.0", method, params });
    }
  };

  function handleRequest(message: JsonRpcMessage & { id: JsonRpcId; method: string }) {
    const params = record(message.params) ?? {};
    if (!handshakeStarted && message.method !== "ui/initialize" && message.method !== "ping") {
      fail(message.id, SERVER_ERROR, "The view must call ui/initialize first");
      return;
    }
    switch (message.method) {
      case "ui/initialize": {
        handshakeStarted = true;
        respond(message.id, {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: { name: "Paperclip", version: "1.0.0" },
          hostCapabilities: {
            openLinks: {},
            sandbox: { permissions: {}, csp: {} },
          },
          hostContext: options.hostContext(),
        });
        return;
      }
      case "ping":
        respond(message.id, {});
        return;
      case "ui/open-link": {
        const url = safeExternalHttpUrl(params.url);
        if (!url) {
          fail(message.id, SERVER_ERROR, "Only http and https links can be opened");
          return;
        }
        options.openLink(url);
        respond(message.id, {});
        return;
      }
      case "ui/request-display-mode": {
        const current = options.hostContext().displayMode;
        const requested = params.mode;
        const allowed =
          (requested === "inline" || requested === "fullscreen") &&
          options.setDisplayMode !== undefined;
        if (!allowed || requested === current) {
          respond(message.id, { mode: current });
          return;
        }
        options.setDisplayMode!(requested);
        respond(message.id, { mode: requested });
        return;
      }
      default:
        fail(message.id, METHOD_NOT_FOUND, `${message.method} is not supported in decision views`);
    }
  }

  function handleNotification(message: JsonRpcMessage & { method: string }) {
    const params = record(message.params) ?? {};
    switch (message.method) {
      case "ui/notifications/initialized":
        initialized = true;
        return;
      case "ui/notifications/size-changed":
        options.onSizeChanged({
          width: typeof params.width === "number" ? params.width : undefined,
          height: typeof params.height === "number" ? params.height : undefined,
        });
        return;
      case MCP_APP_ESCAPE_NOTIFICATION:
        options.onEscape?.();
        return;
      case DECISION_VIEW_DRAFT_NOTIFICATION: {
        // Hard invariant: settled/read-only views can never mutate draft state.
        if (options.readOnly) return;
        const parsed = parseDecisionViewDraftResult(params);
        if (parsed.ok) {
          options.onDraftChange(parsed.draft);
        } else {
          options.onDraftInvalid?.(parsed.error);
        }
        return;
      }
      default:
        return;
    }
  }

  return {
    receive(data: unknown) {
      if (disposed || !isJsonRpcMessage(data)) return;
      if (typeof data.method === "string" && data.id !== undefined) {
        handleRequest(data as JsonRpcMessage & { id: JsonRpcId; method: string });
      } else if (typeof data.method === "string") {
        handleNotification(data as JsonRpcMessage & { method: string });
      }
    },
    hostContextChanged(partial: Partial<DecisionViewHostContext>) {
      notify("ui/notifications/host-context-changed", partial);
    },
    teardown(reason = "The decision view was closed") {
      if (initialized && !disposed) {
        options.post({
          jsonrpc: "2.0",
          id: `teardown-${nextRequestId++}`,
          method: "ui/resource-teardown",
          params: { reason },
        });
      }
      disposed = true;
    },
    get initialized() {
      return initialized;
    },
  };
}

export { MCP_APP_HOST_DISPLAY_MODES };
