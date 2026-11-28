# Route patterns

## 1. Route module shape

Route modules export a factory that takes `Db` (and optionally services/options) and returns an
Express `Router`. `server/src/routes/goals.ts` is the smallest complete example:

```ts
import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { createGoalSchema, updateGoalSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { goalService, logActivity } from "../services/index.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";

export function goalRoutes(db: Db) {
  const router = Router();
  const svc = goalService(db);

  router.get("/companies/:companyId/goals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.list(companyId));
  });

  router.post("/companies/:companyId/goals", validate(createGoalSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const goal = await svc.create(companyId, req.body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.created",
      entityType: "goal",
      entityId: goal.id,
      details: { title: goal.title },
    });
    res.status(201).json(goal);
  });

  return router;
}
```

Conventions:

- Paths are declared **without** the `/api` prefix; `/api` is mounted by `createApp` or by the route
  test harness.
- Company-scoped collections live under `/companies/:companyId/<resource>`; single resources use a
  top-level path and resolve their company through the loaded row.
- Route parameters are cast to `string` because Express types them as unions.
- Services are constructed once per router factory, not per request.
- `res.json(...)` for success; `res.status(201).json(...)` for creation; `res.status(204).end()` for a
  bodyless delete if that is the domain convention.

## 2. Mounting

Inside `server/src/app.ts`, feature routers mount on the child `api` router:

```ts
api.use("/companies", companyRoutes(db, opts.storageService));
api.use(goalRoutes(db));
api.use(issueRoutes(db, opts.storageService, { /* deps */ }));
app.use("/api", api);
```

Add the import near the existing route imports and the mount near related domains. Some routers mount a
prefix (`/companies`), others declare full paths themselves. Match the owning domain.

If a router needs services or storage, pass them from `createApp`; do not import the app or a singleton
from inside the route module.

## 3. Validation

`server/src/middleware/validate.ts`:

```ts
export function validate(schema: ZodSchema) {
  return (req, _res, next) => {
    req.body = schema.parse(req.body);
    next();
  };
}
```

- Schemas come from `packages/shared/src/validators/` and are exported from the shared barrel.
- Query strings are parsed with a dedicated schema (`z.object(...).parse(req.query)`) or an existing
  helper — do not trust raw query values.
- `validateIssueMutationBody` exists for the single documented 422 semantics branch on issue mutations;
  do not use it as a general replacement.

## 4. Error handling

Throw from `server/src/errors.ts`:

```ts
import { conflict, notFound } from "../errors.js";
throw notFound("Goal not found");
throw conflict("Already checked out", { retryable: false });
```

`server/src/middleware/error-handler.ts` maps `HttpError`, `ZodError`, known service errors, storage and
provider failures to the response body. Route code should not construct error JSON itself.

## 5. Activity logging

`logActivity(db, entry)` writes the audit entry. Required fields in practice:

- `companyId`
- `actorType` (`"user"` or `"agent"`), `actorId`, `agentId`
- `action` — stable `<entity>.<verb>` string
- `entityType`, `entityId`
- `details` — small, non-secret, useful diff/context

Do not log secrets, credentials, raw attachment bytes, or full provider errors. If the activity must be
published to live clients, use the existing activity publication path rather than inventing a second
log.

## 6. Testing routes

`server/src/__tests__/helpers/route-test-harness.ts` provides:

- `describeEmbeddedPostgres` — `describe` when embedded Postgres is supported, otherwise `describe.skip`.
- `useEmbeddedPostgres(prefix)` — starts a migrated cluster and exposes `.db` inside tests.
- `seedCompanyWithBoardAccess(db, name)` — company + owner membership + default grants + a board actor.
- `routeApp(db, actor, ...routerFactories)` — Express app with JSON body parsing, a fixed `req.actor`,
  routers mounted under `/api`, and the real error handler.
- `resetCompanyIssueFixtures(db)` — clears issues, grants, memberships, and companies.

Example:

```ts
import request from "supertest";
import { describe, expect, it } from "vitest";
import { goalRoutes } from "../routes/goals.js";
import {
  describeEmbeddedPostgres, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("goal routes", () => {
  const ctx = useEmbeddedPostgres("paperclip-goal-routes-");

  it("creates a goal for the company", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Acme");
    const app = routeApp(ctx.db, actor, goalRoutes);
    const res = await request(app)
      .post(`/api/companies/${companyId}/goals`)
      .send({ title: "Ship v1", level: "company" });
    expect(res.status).toBe(201);
    expect(res.body.companyId).toBe(companyId);
  });
});
```

Prove the denial path too: an actor outside the company must receive `403`, and an unauthenticated
request `401`.

## 7. Long-running or streamed routes

- Wake/trigger routes return after admission, not after the run completes. The run is observable through
  runs/activity.
- SSE/WebSocket endpoints live under `server/src/realtime/`; do not implement ad-hoc streaming in a
  domain route.
- File upload routes use `multer` (already used in `issues.ts`) with explicit size limits.
- For large lists, use an existing bounded projection or pagination helper; do not return unbounded rows.
  See `server/src/services/issue-summaries.ts` and the `limit`/`cursor` schemas in shared.

## 8. Adding documentation

`docs/api/*.md` is the public API reference. Update the matching page when you add or change a public
endpoint: method, path, parameters, body, response, and error codes. `docs/docs.json` controls navigation.
