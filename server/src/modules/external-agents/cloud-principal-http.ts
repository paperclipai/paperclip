import express, { Router, type RequestHandler } from "express";
import type { Db } from "@paperclipai/db";
import { CLOUD_CONTROL_HEADER } from "../../services/cloud-runtime-identity.js";
import {
  McpOAuthError,
  type PublicMcpOAuth,
} from "../../services/public-mcp/oauth.js";
import { readDotOriginalTokenPrincipal } from "./original-token-principal.js";
import {
  dotPrincipalControlBodySchema,
  dotPrincipalControlPath,
  resolveDotPrincipalControlAuthority,
  sameDotPrincipalControlAuthority,
  verifyDotPrincipalControl,
  type DotPrincipalControlAuthority,
} from "./cloud-principal-authority.js";

const normalized = (path: string) =>
  (path.endsWith("/") ? path.slice(0, -1) : path).toLowerCase();
export function isDotPrincipalControlPost(req: {
  method: string;
  path: string;
}) {
  return (
    req.method === "POST" && normalized(req.path) === dotPrincipalControlPath
  );
}
export function dotPrincipalControlBodyParser(): RequestHandler {
  const raw = express.raw({
    type: "application/json",
    limit: "16kb",
    inflate: false,
  });
  return (req, res, next) => {
    if (!isDotPrincipalControlPost(req)) return next();
    if (!req.is("application/json")) {
      res.status(415).json({ error: "invalid_request" });
      return;
    }
    raw(req, res, (error) => {
      if (error) {
        res
          .status(error && typeof error === "object" && "status" in error && error.status === 413 ? 413 : 400)
          .json({ error: "invalid_request" });
        return;
      }
      next();
    });
  };
}
type DotPrincipalOAuth = Pick<
  PublicMcpOAuth,
  "mode" | "config" | "authenticate"
>;
export function dotPrincipalControlRoutes(
  oauth: DotPrincipalOAuth | null | (() => DotPrincipalOAuth | null),
  options: {
    db?: Db;
    readAuthority?: () => DotPrincipalControlAuthority | null | Promise<DotPrincipalControlAuthority | null>;
    now?: () => Date;
  } = {},
) {
  const router = Router(),
    readAuthority = options.readAuthority ?? (() => resolveDotPrincipalControlAuthority(options.db)),
    now = options.now ?? (() => new Date());
  router.use(async (req, res, next) => {
    if (normalized(req.path) !== dotPrincipalControlPath) return next();
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    if (req.method !== "POST") {
      res
        .set("Allow", "POST")
        .status(405)
        .json({ error: "method_not_allowed" });
      return;
    }
    const compact = req.get(CLOUD_CONTROL_HEADER)?.trim();
    if (!compact) {
      res.status(401).json({ error: "invalid_cloud_control_assertion" });
      return;
    }
    let body: ReturnType<typeof dotPrincipalControlBodySchema.parse>;
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length > 16_384)
        throw new Error();
      body = dotPrincipalControlBodySchema.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body)),
      );
    } catch {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    let claims: ReturnType<typeof verifyDotPrincipalControl>;
    try {
      claims = verifyDotPrincipalControl(compact, body, now());
    } catch {
      res.status(401).json({ error: "invalid_cloud_control_assertion" });
      return;
    }
    const owner = typeof oauth === "function" ? oauth() : oauth;
    if (!owner) {
      res.status(503).json({ error: "temporarily_unavailable" });
      return;
    }
    try {
      const before = await readAuthority();
      if (
        !before ||
        before.stackId !== claims.sub ||
        before.instanceId !== body.expectedInstanceId ||
        body.canonicalVerifiedResource !==
          before.canonicalOrigin + "/mcp/runner"
      )
        throw new Error();
      // A denial can trigger reconnection. Verify the same authority and
      // assertion lifetime before reporting either result.
      const principal = await readDotOriginalTokenPrincipal(owner, body).catch((error: unknown) => {
        if (error instanceof McpOAuthError) return error;
        throw error;
      });
      if (
        !sameDotPrincipalControlAuthority(before, await readAuthority()) ||
        claims.exp * 1000 <= now().getTime()
      )
        throw new Error();
      if (principal instanceof McpOAuthError) {
        // A broker can distinguish a confirmed denial from an older server
        // that also returned invalid_token on a failed database read.
        if (
          (principal.status === 401 && principal.code === "invalid_token") ||
          (principal.status === 400 && principal.code === "invalid_grant")
        ) {
          res.set("X-Paperclip-Principal-Decision", "denied-v1");
        }
        res.status(principal.status).json({ error: principal.code });
        return;
      }
      res.json({
        version: 1,
        requestId: claims.requestId,
        stackId: before.stackId,
        instanceId: before.instanceId,
        canonicalOrigin: before.canonicalOrigin,
        principal,
      });
    } catch {
      res.status(503).json({ error: "temporarily_unavailable" });
    }
  });
  return router;
}
