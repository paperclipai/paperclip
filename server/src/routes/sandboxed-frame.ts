import { createHash } from "node:crypto";
import { Router, type Request, type Response } from "express";
import {
  ADAPTER_PARSER_WORKER_BOOTSTRAP,
  ADAPTER_PARSER_WORKER_PATH,
  ADAPTER_PARSER_WORKER_POLICY,
} from "@paperclipai/shared/adapter-parser-worker";
import {
  SANDBOXED_FRAME_DOCUMENT,
  SANDBOXED_FRAME_PATH,
  SANDBOXED_FRAME_READY,
  SANDBOXED_FRAME_WRITTEN,
  normalizeSandboxedFramePolicy,
} from "@paperclipai/shared";

/**
 * Asks for the document only after the host itself has loaded, so the frame
 * fires exactly two loads before the view runs: the host's, then the written
 * document's (whenever its own subresources finish). Any later load means the
 * frame left the view. Document.open() drops these listeners, so the host
 * accepts exactly one document.
 */
export const SANDBOXED_FRAME_BOOTSTRAP = `(function(){var written=false;addEventListener("message",function(event){if(written||event.source!==parent||event.origin!==location.origin)return;var data=event.data;if(!data||data.type!==${JSON.stringify(SANDBOXED_FRAME_DOCUMENT)}||typeof data.html!=="string")return;written=true;document.open();document.write(data.html);document.close();setTimeout(function(){parent.postMessage({type:${JSON.stringify(SANDBOXED_FRAME_WRITTEN)}},"*");},0);});function ready(){parent.postMessage({type:${JSON.stringify(SANDBOXED_FRAME_READY)}},"*");}if(document.readyState==="complete")ready();else addEventListener("load",ready);})();`;

const BOOTSTRAP_HASH = `'sha256-${createHash("sha256").update(SANDBOXED_FRAME_BOOTSTRAP, "utf8").digest("base64")}'`;

const FRAME_HOST_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><script>${SANDBOXED_FRAME_BOOTSTRAP}</script></head><body></body></html>`;

function sources(policy: string, directive: string): string[] | undefined {
  for (const part of policy.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name === directive) return values;
  }
  return undefined;
}

/**
 * The header policy for a frame host: always sandboxed (opaque origin, no
 * popups, forms or top navigation), embeddable only by the board's own
 * origin, and otherwise exactly the document's policy. When that policy runs
 * no inline scripts, the host's bootstrap is admitted by its hash alone.
 */
export function sandboxedFrameHostPolicy(policy: string): string {
  const scriptSources = sources(policy, "script-src") ?? sources(policy, "default-src") ?? [];
  let effective = policy;
  if (!scriptSources.includes("'unsafe-inline'")) {
    const explicit = sources(policy, "script-src");
    effective = explicit
      ? policy
          .split(";")
          .map((part) => (part.trim().startsWith("script-src ")
            ? `script-src ${explicit.filter((value) => value !== "'none'").concat(BOOTSTRAP_HASH).join(" ")}`
            : part.trim()))
          .join("; ")
      : `${policy}; script-src ${BOOTSTRAP_HASH}`;
  }
  return `sandbox allow-scripts; ${effective}; frame-ancestors 'self'`;
}

export function handleSandboxedFrame(req: Request, res: Response): void {
  const raw = typeof req.query.policy === "string" ? req.query.policy : null;
  const policy = normalizeSandboxedFramePolicy(raw);
  if (!policy) {
    res.status(400).type("text/plain").send("Invalid frame policy");
    return;
  }
  res
    .status(200)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": sandboxedFrameHostPolicy(policy),
      "Cache-Control": "private, max-age=3600",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    })
    .send(FRAME_HOST_HTML);
}

export function handleAdapterParserWorker(_req: Request, res: Response): void {
  res
    .status(200)
    .set({
      "Content-Type": "text/javascript; charset=utf-8",
      "Content-Security-Policy": ADAPTER_PARSER_WORKER_POLICY,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    })
    .send(ADAPTER_PARSER_WORKER_BOOTSTRAP);
}

export function sandboxedFrameRoutes(): Router {
  const router = Router();
  router.get(SANDBOXED_FRAME_PATH, handleSandboxedFrame);
  router.get(ADAPTER_PARSER_WORKER_PATH, handleAdapterParserWorker);
  return router;
}
