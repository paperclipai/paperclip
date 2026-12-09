import type { Request, Router } from "express";
import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import { createOAuthSecretSchema, updateOAuthSecretSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource } from "./authz.js";
import { logActivity, secretService } from "../services/index.js";
import type { secretOAuthService } from "../services/secret-oauth.js";
import { isOAuthSecretRow } from "../services/secret-oauth-hook.js";
import { unauthorized } from "../errors.js";

type SecretOAuthRouteDeps = {
  oauthRedirectUri: (req: Request, forInitiation?: boolean) => string;
  service: ReturnType<typeof secretOAuthService>;
};

function boardUserId(req: Request): string {
  assertBoard(req);
  if (req.actor.userId) return req.actor.userId;
  throw unauthorized("A signed-in board user is required for an OAuth sign-in");
}

export async function oauthSecretReturnPath(db: Db, companyId: string, secretId: string, outcome: "connected" | "failed",
  code?: string | null,
  providerError?: string | null,
) {
  const [company] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId)).limit(1);
  const params = new URLSearchParams({ oauth: outcome, secret: secretId });
  if (code) params.set("code", code);
  if (providerError) params.set("provider_error", providerError);
  return `/${company?.issuePrefix ?? ""}/company/settings/secrets?${params.toString()}`;
}

export function registerSecretOAuthRoutes(router: Router, db: Db, deps: SecretOAuthRouteDeps) {
  const secrets = secretService(db);
  const svc = deps.service;

  async function accessibleOAuthSecret(req: Request, res: Parameters<typeof getAccessibleResource>[1]) {
    assertBoard(req);
    const fetched = await secrets.getById(req.params.id as string);
    return getAccessibleResource(
      req,
      res,
      fetched && fetched.scope === "company" && !fetched.systemPurpose && isOAuthSecretRow(fetched) ? fetched : null,
      "OAuth secret not found",
    );
  }

  router.get("/companies/:companyId/secrets/oauth", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    res.json({ redirectUri: deps.oauthRedirectUri(req, true), grants: await svc.list(companyId) });
  });

  router.post("/companies/:companyId/secrets/oauth", (req, _res, next) => {
    assertBoard(req);
    assertCompanyAccess(req, req.params.companyId as string);
    next();
  }, validate(createOAuthSecretSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = req.actor.userId ?? "board";
    const created = await svc.create(companyId, req.body, { userId, agentId: null });
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "secret.created",
      entityType: "secret",
      entityId: created.secret.id,
      details: { name: created.secret.name, provider: created.secret.provider, oauth: true },
    });
    res.status(201).json(created);
  });

  router.patch("/secrets/:id/oauth", validate(updateOAuthSecretSchema), async (req, res) => {
    const secret = await accessibleOAuthSecret(req, res);
    if (!secret) return;
    const userId = req.actor.userId ?? "board";
    const { grant: updated, removedSecrets } = await svc.update(secret.id, req.body, { userId, agentId: null });
    for (const removed of removedSecrets) {
      await logActivity(db, {
        companyId: removed.companyId,
        actorType: "user",
        actorId: userId,
        action: "secret.deleted",
        entityType: "secret",
        entityId: removed.id,
        details: { name: removed.name, oauthSecretId: secret.id },
      });
    }
    await logActivity(db, {
      companyId: secret.companyId,
      actorType: "user",
      actorId: userId,
      action: "secret.oauth_updated",
      entityType: "secret",
      entityId: secret.id,
      details: { name: secret.name, status: updated.status },
    });
    res.json(updated);
  });

  router.post("/secrets/:id/oauth/authorize", async (req, res) => {
    const secret = await accessibleOAuthSecret(req, res);
    if (!secret) return;
    const started = await svc.startAuthorization(secret.id, {
      redirectUri: deps.oauthRedirectUri(req, true),
      userId: boardUserId(req),
      sessionId: req.actor.sessionId ?? null,
    });
    await logActivity(db, {
      companyId: secret.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.oauth_sign_in_started",
      entityType: "secret",
      entityId: secret.id,
      details: { name: secret.name },
    });
    res.set("Cache-Control", "no-store");
    res.json({ authorizationUrl: started.authorizationUrl, redirectUri: started.redirectUri });
  });

  router.post("/secrets/:id/oauth/refresh", async (req, res) => {
    const secret = await accessibleOAuthSecret(req, res);
    if (!secret) return;
    const userId = req.actor.userId ?? "board";
    const refreshed = await svc.refresh(secret.id, { force: true, actor: { userId, agentId: null } });
    await logActivity(db, {
      companyId: secret.companyId,
      actorType: "user",
      actorId: userId,
      action: "secret.oauth_refreshed",
      entityType: "secret",
      entityId: secret.id,
      details: { name: secret.name },
    });
    res.json(refreshed);
  });
}
