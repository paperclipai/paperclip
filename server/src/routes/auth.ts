import { userDisplayName } from "../services/user-display-name.js";
import { Router } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authUsers } from "@paperclipai/db";
import {
  authSessionSchema,
  currentUserProfileSchema,
  updateCurrentUserProfileSchema,
} from "@paperclipai/shared";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { unauthorized } from "../errors.js";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { validate } from "../middleware/validate.js";
import { resolveSentryDsns } from "../sentry-dsn.js";
import { logger } from "../middleware/logger.js";
import { loadBoardBootstrap } from "../services/board-bootstrap.js";
import {
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "../services/cloud-onboarding-state.js";
import { getDefaultCloudTrialInferenceController } from "../services/cloud-trial-inference.js";
import { publishCacheInvalidation } from "../services/cache-invalidation-bus.js";

async function loadCurrentUserProfile(db: Db, userId: string) {
  // A read-only lookup, so a dropped pooled connection can safely replay it.
  const user = await retryIdempotentDatabaseOperation(() => db
    .select({
      id: authUsers.id,
      email: authUsers.email,
      name: authUsers.name,
      image: authUsers.image,
    })
    .from(authUsers)
    .where(eq(authUsers.id, userId))
    .then((rows) => rows[0] ?? null));

  if (!user) {
    throw unauthorized("Signed-in user not found");
  }

  return currentUserProfileSchema.parse({
    id: user.id,
    email: user.email ?? null,
    name: userDisplayName(user.id, user.name ?? null),
    image: user.image ?? null,
  });
}

export function authRoutes(db: Db) {
  const router = Router();

  router.get("/get-session", async (req, res) => {
    if (req.actor.type !== "board" || !req.actor.userId) {
      throw unauthorized("User authentication required");
    }

    const bootstrap = (req.actor.source === "session" || req.actor.source === "cloud_tenant")
      && Array.isArray(req.actor.companyIds)
      ? loadBoardBootstrap(db, {
          userId: req.actor.userId,
          companyIds: req.actor.companyIds,
          isInstanceAdmin: req.actor.isInstanceAdmin,
        }).catch((err) => {
        logger.warn({ err }, "failed to load optional board bootstrap");
        return undefined;
      })
      : Promise.resolve(undefined);
    const [user, boardBootstrap, onboardingConfig] = await Promise.all([
      loadCurrentUserProfile(db, req.actor.userId),
      bootstrap,
      getDefaultCloudTrialInferenceController()
        .resolveOnboardingConfig(db, {
          ...(req.actor.companyIds?.[0] ? { companyId: req.actor.companyIds[0] } : {}),
        })
        .catch(() => null),
    ]);
    const cloudTrialInferenceEnabled =
      onboardingConfig !== null ? onboardingConfig.trialInferenceEnabled : undefined;
    const onboardingVariant = onboardingConfig?.onboardingVariant;
    if (typeof cloudTrialInferenceEnabled === "boolean") {
      setResolvedCloudTrialInferenceEnabled(cloudTrialInferenceEnabled);
    }
    if (onboardingVariant) {
      setResolvedOnboardingVariant(onboardingVariant);
    }
    res.setHeader("Cache-Control", "private, no-store");
    const session = authSessionSchema.parse({
      session: {
        id: `paperclip:${req.actor.source ?? "none"}:${req.actor.userId}`,
        userId: req.actor.userId,
      },
      user,
      // The browser reads this value to open its own Sentry gate — see
      // `ui/src/lib/sentry.ts`. `req.actor.type` already gates this whole
      // handler, so no second authorization check runs here. This field
      // carries the front-end DSN only; it never carries the backend DSN.
      sentryDsn: resolveSentryDsns().frontend,
      // Match the server SDK's runtime environment, including in reused images.
      sentryEnvironment: process.env.SENTRY_ENVIRONMENT || null,
      ...(onboardingVariant ? { onboardingVariant } : {}),
    });
    res.json({ ...session, ...(boardBootstrap ? { boardBootstrap } : {}) });
  });

  router.get("/profile", async (req, res) => {
    if (req.actor.type !== "board" || !req.actor.userId) {
      throw unauthorized("User authentication required");
    }

    res.json(await loadCurrentUserProfile(db, req.actor.userId));
  });

  router.patch("/profile", boardMutationGuard(), validate(updateCurrentUserProfileSchema), async (req, res) => {
    if (req.actor.type !== "board" || !req.actor.userId) {
      throw unauthorized("User authentication required");
    }

    const patch = updateCurrentUserProfileSchema.parse(req.body);
    const now = new Date();

    const updated = await db
      .update(authUsers)
      .set({
        name: patch.name,
        ...(patch.image !== undefined ? { image: patch.image } : {}),
        updatedAt: now,
      })
      .where(eq(authUsers.id, req.actor.userId))
      .returning({
        id: authUsers.id,
        email: authUsers.email,
        name: authUsers.name,
        image: authUsers.image,
      })
      .then((rows) => rows[0] ?? null);

    if (!updated) {
      throw unauthorized("Signed-in user not found");
    }

    publishCacheInvalidation({ scope: "auth_users", userId: req.actor.userId });

    res.json(currentUserProfileSchema.parse({
      id: updated.id,
      email: updated.email ?? null,
      name: updated.name ?? null,
      image: updated.image ?? null,
    }));
  });

  return router;
}
