# better-auth: the subset Paperclip uses, and how to reimplement it in Rust

Scope: ADR-005 (drop-in compatible) and ADR-010 (reimplement only the better-auth subset Paperclip
uses, so existing users stay logged in and existing passwords verify).

Pinned versions, from `node_modules/.pnpm`:

| Package | Version | Abbreviation used below |
|---|---|---|
| `better-auth` | 1.7.16 | `BA` = `node_modules/.pnpm/better-auth@1.7.16_*/node_modules/better-auth/dist` |
| `@better-auth/core` | 1.7.16 | `CORE` = `node_modules/.pnpm/@better-auth+core@1.7.16_*/node_modules/@better-auth/core/dist` |
| `@better-auth/utils` | 0.5.1 | `UT` = `node_modules/.pnpm/@better-auth+utils@0.5.1/node_modules/@better-auth/utils/dist` |
| `better-call` (router, cookies) | 1.4.5 | `BC` = `node_modules/.pnpm/better-call@1.4.5_zod@4.6.7/node_modules/better-call/dist` |
| `@better-auth/drizzle-adapter` | 1.7.16 | (only maps models to the drizzle tables) |

All Paperclip paths are relative to the repo root.

---

## 1. Configuration used

`better-auth` is only constructed in `server/src/auth/better-auth.ts:246-373`, and only when
`deploymentMode === "authenticated"` (`server/src/index.ts:871-902`). In `local_trusted` mode there
is no better-auth instance at all (see section 5).

The options passed to `betterAuth()` (`server/src/auth/better-auth.ts:265-325`):

| Option | Value | Source |
|---|---|---|
| `baseURL` | `config.authPublicBaseUrl` only when `authBaseUrlMode === "explicit"`, otherwise the key is deleted | `better-auth.ts:247, 266, 327-329` |
| `secret` | `process.env.BETTER_AUTH_SECRET ?? process.env.PAPERCLIP_AGENT_JWT_SECRET`, startup throws if neither is set | `better-auth.ts:250-256` |
| `trustedOrigins` | `deriveAuthTrustedOrigins(config, {listenPort})` plus comma-split `BETTER_AUTH_TRUSTED_ORIGINS`, deduplicated | `better-auth.ts:189-216`, `index.ts:879-885` |
| `database` | `drizzleAdapter(db, {provider: "pg", schema: {user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications}})` | `better-auth.ts:269-277` |
| `account.additionalFields.issuer` | `{type: "string", required: false, input: false, returned: false}` | `better-auth.ts:278-282` |
| `databaseHooks.account.create.before` | sets `issuer` to `"local:credential"` when `providerId === "credential"` and no issuer was given, otherwise `null` | `better-auth.ts:52-55, 283-291` |
| `emailAndPassword` | `{enabled: true, requireEmailVerification: false, disableSignUp: config.authDisableSignUp}` | `better-auth.ts:292-296`; `authDisableSignUp` comes from `PAPERCLIP_AUTH_DISABLE_SIGN_UP === "true"` or `config.json` `auth.disableSignUp` (`server/src/config.ts:242-246`) |
| `rateLimit` | `{enabled}`: `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED` `"true"`/`"false"` overrides; otherwise enabled iff `deploymentMode === "authenticated"`, so in practice always on | `better-auth.ts:72-92, 297-301` |
| `advanced.cookiePrefix` | `paperclip-<instanceId>` (instanceId from `PAPERCLIP_INSTANCE_ID`, default `default`) | `better-auth.ts:57-63, 65-70`; `packages/shared/src/home-paths.ts:22-28` |
| `advanced.useSecureCookies` | set to `false` only when `shouldDisableSecureAuthCookies()` is true; otherwise **left unset** | `better-auth.ts:65-70, 94-124, 257-263` |
| `plugins` | `[workspaceLoginHandoffPlugin]` only when `PAPERCLIP_WORKSPACE_HANDOFF_KEY` is set (managed workspace instance); otherwise no plugins | `better-auth.ts:306-324`, `server/src/auth/workspace-login-handoff.ts:45, 229-231` |

Not configured (so the defaults apply): no `session` block (so `expiresIn` is 7 days, `updateAge`
is 1 day, `freshAge` is 1 day, and the cookie cache is **off**), no `socialProviders`, no
`secondaryStorage`, no `advanced.database.generateId`, no `advanced.ipAddress`, no `basePath`
(so `/api/auth`), no `emailVerification`, no `user` additional fields, no `organization`, `bearer`,
`jwt`, `magicLink`, `apiKey`, `twoFactor` or other plugins. Defaults:
`BA/context/create-context.mjs:146-149` (session), `:170-175` (rate limit window 10 s, max 100,
memory storage), `:186-187` (password length 8 to 128); cookie defaults in
`BA/cookies/index.mjs:47-75`.

**Second instance (managed loopback).** When the public URL and
`PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL` are both https and secure cookies are not already disabled,
Paperclip builds a second better-auth instance that is identical except for
`useSecureCookies: false`. It routes each request to one instance or the other by whether the
request URL is http loopback (`better-auth.ts:332-372`). So the same deployment can issue cookies
both with and without the `__Secure-` prefix, depending on how the request arrived.

**Mounting.** `app.use("/api/auth", authRoutes(db))` is registered **before**
`app.all("/api/auth/{*authPath}", betterAuthHandler)` (`server/src/app.ts:700-703`). The handler
is `toNodeHandler(auth)` (`better-auth.ts:375-380`), which builds the Web `Request` URL from
`x-forwarded-proto` (or socket TLS) and the `Host` header (`BC/node.mjs:3-10`).

**Server-side session resolution.** `resolveBetterAuthSession*` calls `auth.api.getSession({headers})`
and keeps only `session.id`, `session.userId`, `user.id`, `user.email` and `user.name`
(`better-auth.ts:382-418`). It is called:
- by the actor middleware for every request with no `Authorization: Bearer` header in authenticated
  mode, after the cloud-tenant header check (`server/src/middleware/auth.ts:318-363`);
- by the live-events websocket upgrade when no bearer or `?token=` is present
  (`server/src/realtime/live-events-ws.ts:152-200`).

---

## 2. Endpoints used

Called by the UI or the app:

| Endpoint | Caller | Served by |
|---|---|---|
| `POST /api/auth/sign-in/email` `{email, password}` (JSON; the form's `action` attribute is a no-JS fallback that sends a urlencoded body) | `ui/src/api/auth.ts:185-187`, `ui/src/pages/Auth.tsx:145`, `ui/src/pages/InviteLanding.tsx:725` | better-auth `BA/api/routes/sign-in.mjs:240-368` |
| `POST /api/auth/sign-up/email` `{name, email, password}` | `ui/src/api/auth.ts:189-191`, same pages | better-auth `BA/api/routes/sign-up.mjs:143-266` |
| `POST /api/auth/sign-out` `{}` | `ui/src/api/auth.ts:210-219` (reads `success`, `redirectTo`) | better-auth `BA/api/routes/sign-out.mjs:15-93` |
| `GET /api/auth/workspace-handoff/exchange?ticket=…` | browser redirect minted by the control plane (`server/src/auth/workspace-login-handoff.ts` `buildWorkspaceHandoffExchangeUrl`) | Paperclip plugin endpoint `server/src/auth/workspace-login-handoff-plugin.ts:93-219` |
| `GET /api/auth/get-session` | UI everywhere (`ui/src/api/auth.ts:166-183`) | **Paperclip's own route** `server/src/routes/auth.ts:52-106`. It shadows better-auth's `/get-session` because it is mounted first, and returns `{session: {id: "paperclip:<source>:<userId>", userId}, user, sentryDsn, …, boardBootstrap?}`, not better-auth's shape |
| `GET`/`PATCH /api/auth/profile` | `ui/src/api/auth.ts:193-208` | Paperclip's own route `server/src/routes/auth.ts:108-150` (direct `user` table read/write) |
| (internal) `auth.api.getSession({headers})` | actor middleware and websocket upgrade | better-auth `BA/api/routes/session.mjs:12-237`, called as a function, not over HTTP |

`cli/src` calls no better-auth endpoint (grep of `cli/src` for `/api/auth`, `better-auth`,
`authClient` finds only env-var reads). There is no `authClient` (better-auth client SDK) anywhere
in `ui/src`.

**Reachable but unused.** Because the whole `/api/auth/*` tree is forwarded, better-auth also
serves its full base router: change-password, set-password, update-user, delete-user,
list-sessions, revoke-session(s), request-password-reset, reset-password, verify-email,
update-session, sign-in/social, callback, link-social, list-accounts, unlink-account,
refresh-token, get-access-token, account-info, ok and error (`BA/api/index.mjs:114-147`). Nothing
in Paperclip calls them. Several do nothing useful without email or social configuration, but
`change-password`, `update-user`, `list-sessions` and `revoke-session(s)` are live for a signed-in
user. See the open questions.

---

## 3. Tables

Defined in `packages/db/src/schema/auth.ts`, created by
`packages/db/src/migrations/0014_many_mikhail_rasputin.sql`. All ids are `text`. All timestamps
are `timestamptz`.

**`user`** (`auth.ts:3-11`): `id` text PK, `name` text NOT NULL, `email` text NOT NULL,
`email_verified` bool NOT NULL default false, `image` text, `created_at` NOT NULL, `updated_at`
NOT NULL. There is **no unique index on `email`**: no migration creates an index on `"user"`,
`"session"` or `"verification"` (grep of `packages/db/src/migrations/*.sql`).

**`session`** (`auth.ts:13-22`): `id` text PK, `expires_at` NOT NULL, `token` text NOT NULL (no
index), `created_at` NOT NULL, `updated_at` NOT NULL, `ip_address` text, `user_agent` text,
`user_id` FK to `user.id` ON DELETE CASCADE.

**`account`** (`auth.ts:24-45`): `id` text PK, `issuer` text (nullable since migration 0465),
`account_id` NOT NULL, `provider_id` NOT NULL, `user_id` FK to `user` ON DELETE CASCADE,
`access_token`, `refresh_token`, `id_token`, `access_token_expires_at`,
`refresh_token_expires_at`, `scope`, `password` text (the scrypt hash), `created_at`, `updated_at`.
Unique index `account_provider_account_id_uq (provider_id, account_id)`
(`migrations/0465_better_auth_account_identity.sql`). History: migration 0230 added `issuer` NOT
NULL, backfilled it with `local:credential` (or `local:oauth:<provider_id>`), and indexed it unique
with `account_id`. Migration 0465 dropped that index and the NOT NULL
(`migrations/0230_better_auth_account_issuer.sql`, `0465_…sql`). In 1.7.16 core no longer knows
`issuer` (no hit in `CORE/db` other than `schema-diff.mjs`); Paperclip keeps writing it through
the additional field and hook.

**`verification`** (`auth.ts:47-54`): `id` text PK, `identifier` NOT NULL, `value` NOT NULL,
`expires_at` NOT NULL, `created_at`, `updated_at` (both nullable). Its only current use is the
workspace-handoff nonce reservation (`identifier = "workspace-login-handoff:<jti>"`,
`value = "consumed"`, `workspace-login-handoff-plugin.ts:146-161`).

No plugin tables: there are no organization, apikey, jwks or two-factor tables. The rate limiter
uses memory storage, so there is no `rateLimit` table either (`BA/context/create-context.mjs:175`).

Paperclip-owned auth tables (section 5): `board_api_keys`
(`packages/db/src/schema/board_api_keys.ts`), `agent_api_keys` (`agent_api_keys.ts`),
`cli_auth_challenges` (`cli_auth_challenges.ts`), `instance_user_roles`
(`instance_user_roles.ts`).

Paperclip also writes `user` directly, outside better-auth:
- the `local-board` principal (`id="local-board"`, `email="local@paperclip.local"`,
  `name="Board"`, `email_verified=true`; `server/src/index.ts:472-495`);
- cloud-tenant users, by upsert (`server/src/middleware/auth.ts:705-725`);
- profile edits (`server/src/routes/auth.ts:116-150`).

It reads `session` directly in `server/src/services/case-handoff-authority.ts:82-86`, which checks
that the session row with `actor.sessionId` still exists and has not expired.

---

## 4. Wire formats (exact)

### 4.1 Password hash (`account.password`, where `provider_id = 'credential'`)

The Node path is `UT/password.node.mjs:1-32`, selected by the `"node"` export condition in the
`@better-auth/utils` package.json `./password` entry. It is re-exported by
`BA/crypto/password.mjs:1-14`.

- Algorithm: scrypt with `N = 16384` (log2 N = 14), `r = 16`, `p = 1`, `dkLen = 64`
  (`password.node.mjs:3-8`).
- Salt: `randomBytes(16).toString("hex")`, a **32-character lowercase hex string**. The scrypt
  salt input is **the UTF-8 bytes of that hex string** (32 bytes of ASCII), not the 16 decoded
  bytes (`password.node.mjs:11, 23`).
- Password input: `password.normalize("NFKC")`, then UTF-8 (`password.node.mjs:11`).
- Stored format: `"<salt_hex32>:<key_hex128>"`, all lowercase (`password.node.mjs:24`), for
  example `a1b2…(32):9f…(128)`.
- Verify: split on `:`, recompute, then compare the **hex strings with `===`**. This comparison
  is not constant-time (`password.node.mjs:26-30`). A malformed hash throws (`:28`).
- The pure-JS fallback (`UT/password.mjs:1-31`, @noble scrypt) produces the same format, so all
  existing rows have one format.
- Limits enforced before hashing: length 8 to 128 (JS string length, i.e. UTF-16 code units) for
  sign-up, and at most 128 for sign-in (`BA/utils/password.mjs:4-15`,
  `BA/context/create-context.mjs:186-187`).
- Timing equalisation: on unknown email, or a credential account with no password, sign-in still
  hashes the supplied password once (`sign-in.mjs:319-330`).

### 4.2 IDs and session token

- Generator: `createRandomStringGenerator("a-z","A-Z","0-9")(size || 32)`
  (`CORE/utils/id.mjs:3-5`), which uses rejection sampling over `crypto.getRandomValues`
  (`UT/random.mjs:11-38`). The alphabet is 62 characters, each id is 32 characters long, and
  bytes ≥ 248 are rejected.
- Ids for `user`, `session`, `account` and `verification` come from that generator through the
  adapter (`CORE/db/adapter/get-id-field.mjs:58-63`). The exception is a reserved verification
  row, whose id is `base64url_nopad(SHA-256("reserve:" + identifier))`
  (`BA/db/internal-adapter.mjs:920-937`, `CORE/db/adapter/get-id-field.mjs:25-31`).
- Session token: `generateId(32)` (`BA/db/internal-adapter.mjs:297`). It is **stored raw** in
  `session.token`, not hashed, and looked up by equality
  (`internal-adapter.mjs:348-385`, `findOne {field: "token"}` joined with `user`).
- New session row (`internal-adapter.mjs:271-300`):
  - `ip_address`: `getIP(headers) || ""`;
  - `user_agent`: `headers.get("user-agent") || ""`, so an empty string rather than NULL;
  - `expires_at`: now + 604800 s, or + 86400 s when `rememberMe === false`;
  - `created_at` and `updated_at`: now.

  `getIP` reads only `x-forwarded-for`, and only when it holds exactly one valid IP (no
  `trustedProxies` is configured). Otherwise it returns `127.0.0.1` when NODE_ENV is
  `dev`/`development`/`test`, and null in other environments
  (`CORE/utils/ip.mjs:174-221`).

### 4.3 Signed session cookie

- **Name**: `[__Secure-]paperclip-<instanceId>.session_token`
  (`BA/cookies/index.mjs:23, 28-32, 49`). The `__Secure-` prefix is added iff:
  - `advanced.useSecureCookies` is set: its value decides (Paperclip only ever sets `false`);
  - otherwise, `baseURL` is set: the prefix is added iff `baseURL` starts with `https://`;
  - otherwise: the prefix is added iff `NODE_ENV === "production"`
    (`CORE/env/env-impl.mjs:30-32`).
- **Attributes**: `Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`, plus `Secure` iff the prefix
  is used (`BA/cookies/index.mjs:33-42, 49`, `BC/cookies.mjs:44-77`). Max-Age is omitted when
  `dont_remember` is in effect (`cookies/index.mjs:173`). There is no `Domain` attribute (cross
  subdomain cookies are off).
- **Value**: `encodeURIComponent(token + "." + base64std(HMAC-SHA256(key = UTF-8(secret), msg = UTF-8(token))))`
  (`BC/crypto.mjs:7-31`).
  - The signature uses standard base64 **with padding** (`btoa`), so it is always 44 characters
    ending in `=`.
  - On the wire `+`, `/` and `=` become `%2B`, `%2F` and `%3D`; for example
    `Ab3…32chars.k9%2F…%3D`.
  - `secret` is the raw configured string (`ctx.context.secret`, `BA/context/create-context.mjs:70-81`).
    It is not derived.
- **Read / verify** (`BC/context.mjs:38-48`, `BC/cookies.mjs:21-43`):
  1. Parse the `Cookie` header. The first occurrence of a name wins, a value wrapped in quotes is
     unquoted, and values are percent-decoded.
  2. Split at the **last** `.`. The token must be non-empty, and the signature must be exactly
     44 characters and end with `=`; otherwise the result is `null`.
  3. Base64-decode the signature (`atob`) and verify with WebCrypto HMAC verify, which is
     constant-time.
  4. A bad signature gives `false` and is treated like no cookie.
- **Other cookies with the same prefix and attributes**:
  - `…dont_remember`: signed value `"true"`, set only when `rememberMe:false` is sent; the UI
    never sends it (`cookies/index.mjs:179`).
  - `…session_data`: the cookie cache. It is disabled here, so it is never set, and it is
    **cleared** if one arrives (`session.mjs:42-46`).
  - On sign-out, or on an invalid or expired session, `deleteSessionCookie` sends Max-Age=0 for
    `session_token`, `session_data` (and its chunks) and `dont_remember`
    (`cookies/index.mjs:236-257`).

### 4.4 Session lookup and refresh (`getSession`, `BA/api/routes/session.mjs:32-237`)

1. Send `cache-control: no-store` and `pragma: no-cache`. A POST is rejected unless
   `deferSessionRefresh` is set, which it is not (`:33-37`).
2. If the signed `session_token` cookie is missing or invalid, return `null` (`:40, 46`).
3. `findSession(token)` joins `user`. If there is no row, or `expires_at < now`: delete the
   cookies, **delete the session row**, and return `null` (`:155-165`).
4. If the `dont_remember` cookie is set, return without refreshing (`:170-177`).
5. Refresh rule: `expires_at - expiresIn + updateAge <= now`, i.e. the session is more than one day
   old relative to its last extension (`:178-183`). When it holds:
   - `UPDATE session SET expires_at = now + 7d, updated_at = now WHERE token = …`;
   - re-set the cookie with Max-Age 604800 (`:198-220`).

   If the update returns nothing, the cookies are deleted and the response is 401
   `FAILED_TO_GET_SESSION` (`:203-208`).
6. Response body: `{session: {id, expiresAt, token, createdAt, updatedAt, ipAddress, userAgent, userId}, user: {id, name, email, emailVerified, image, createdAt, updatedAt}}`.

   **Trap:** Paperclip calls this as `auth.api.getSession({headers})` from middleware, not
   through the HTTP handler. The DB row gets extended, but the refreshed `Set-Cookie` is **not**
   forwarded to the browser. `resolveBetterAuthSessionFromHeaders` discards everything except
   ids, name and email (`server/src/auth/better-auth.ts:389-410`), and the handler's
   `/get-session` is shadowed (section 2). So the browser cookie keeps the Max-Age from sign-in
   (7 days) while the DB row may live longer. In practice a user is logged out 7 days after
   sign-in. Confirm by replay before copying it.

### 4.5 Sign-in, sign-up, sign-out responses

- **sign-in/email** (`sign-in.mjs:305-368`):
  1. Validate the email with zod `z.email()`; failure is 400 `INVALID_EMAIL`.
  2. Look up the user by `email.toLowerCase()` with SQL equality, then recheck with NFC plus
     lowercase (`internal-adapter.mjs:599-616`).
  3. Require an account with `provider_id = 'credential' AND account_id = user.id`.
  4. On failure the response is 401 `{"code":"INVALID_EMAIL_OR_PASSWORD","message":"Invalid email or password"}`
     (`CORE/error/index.mjs:19-29`, `CORE/error/codes.mjs:11`).
  5. On success: create the session, set the cookie, and return
     `{redirect:false, token, url: undefined, user}`. When `callbackURL` was sent, the `Location`
     header is set and `redirect` is true.
- **sign-up/email** (`sign-up.mjs:143-266`, in a transaction):
  1. When disabled, return 400 `EMAIL_PASSWORD_SIGN_UP_DISABLED`.
  2. Lowercase the email. An existing user gives 422 `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`.
  3. Insert the user (`email_verified=false`), then insert the account
     `{provider_id:"credential", account_id:user.id, password:hash, issuer:"local:credential"}`
     (the issuer comes from the Paperclip hook).
  4. Auto sign-in: create the session and cookie, and return `{token, user}`.
- **sign-out** (`sign-out.mjs:41-93`):
  1. Verify the cookie, then `DELETE FROM session WHERE token = …`.
  2. Expire the cookies and return `{"success":true}`. The `url` and `redirect` fields are only
     present with social providers.

### 4.6 CSRF / origin checks (`BA/api/middlewares/origin-check.mjs`)

- **`originCheckMiddleware`** runs on every non-GET/HEAD/OPTIONS request (`:43-70`). Its
  `validateOrigin` (`:96-118`) only enforces when the request carries a `Cookie` header:
  1. Take `Origin`, falling back to `Referer`.
  2. If `Origin` is `"null"` and `Sec-Fetch-Site` is `same-origin`, use the base URL inferred
     from the request instead.
  3. If the value is missing or `"null"`, return 403 `MISSING_OR_NULL_ORIGIN`.
  4. Otherwise it must match a trusted origin, or the response is 403 `INVALID_ORIGIN`.

  The middleware also validates `callbackURL`, `redirectTo`, `errorCallbackURL` and
  `newUserCallbackURL` in the body or query against the trusted origins.
- **`formCsrfMiddleware`**, on sign-in and sign-up (`:123-153`):
  - with a cookie, run `validateOrigin`;
  - otherwise, if any `Sec-Fetch-*` header is present: reject
    `Sec-Fetch-Site: cross-site` together with `Sec-Fetch-Mode: navigate` (403
    `CROSS_SITE_NAVIGATION_LOGIN_BLOCKED`), and force `validateOrigin` in all other cases;
  - otherwise, if `Origin` or `Referer` is present, force `validateOrigin`.
- **Trusted origins**, per request (`BA/auth/base.mjs:29-50`, `BA/context/helpers.mjs:60-85`):
  - the origin of `baseURL`. When `baseURL` is unset, that is the origin of the request URL built
    from `x-forwarded-proto` and `Host`, so same-origin is always trusted in auto mode
    (`BA/utils/url.mjs:68-87`);
  - `BETTER_AUTH_URL` (and its `NEXT_PUBLIC_`, `PUBLIC_` and `NUXT_` variants, and `BASE_URL`)
    when the option is unset (`url.mjs:71-72`);
  - Paperclip's array: `https://` and `http://` for each `allowedHostnames` entry, with `:port`
    variants (`server/src/auth/better-auth.ts:189-216`);
  - `BETTER_AUTH_TRUSTED_ORIGINS`. It is added twice, once by Paperclip and once by better-auth
    itself (`helpers.mjs:82-84`).

  Matching uses `matchesOriginPattern` with wildcard support (`BA/auth/trusted-origins.mjs`).

### 4.7 Rate limiting (`BA/api/rate-limiter/index.mjs`)

- Enabled in authenticated mode. Memory storage, per process.
- Key: `"<ip or 'no-trusted-ip'>|<path relative to /api/auth>"` (`:236-248`, `CORE/utils/ip.mjs:228-230`).
- Default rule: 100 requests per 10 s. Paths starting with `/sign-in`, `/sign-up`,
  `/change-password` or `/change-email` get 3 per 10 s. `/request-password-reset`,
  `/send-verification-email`, `/forget-password*` and `/email-otp/*` get 3 per 60 s (`:296-319`).
- Algorithm (`:25-62`): fixed window anchored on `lastRequest`. A new window starts when
  `now - lastRequest >= window`.
- Over the limit: 429 with body `{"message":"Too many requests. Please try again later."}`,
  headers `Content-Type: application/json` and `X-Retry-After: <seconds>` (`:64-73`).
- IP: only a single-entry `x-forwarded-for` counts. Without one, in production every client
  shares the `no-trusted-ip` bucket per path (`:241-247`), so sign-in is capped at 3 per 10 s
  instance-wide.
- Applies only to the HTTP handler, not to `auth.api.getSession` (`BA/api/index.mjs:174`).

### 4.8 Cookie cache / JWT / JWE

Not used. `session.cookieCache` is unset, so the compact, JWT and JWE encoders in
`BA/cookies/index.mjs:76-168` never run, and a stray `session_data` cookie is only ever cleared.
No JOSE crate is needed for better-auth parity.

### 4.9 Error body shape

`APIError.from(status, {code, message})` produces a JSON body `{"code": "...", "message": "..."}`
(`CORE/error/index.mjs:19-29`). The UI reads `code`, `message`, or `error` / `error.message`
(`ui/src/api/auth.ts:53-80`).

---

## 5. Paperclip's own auth paths (not better-auth, but in scope for the port)

The order of checks in `actorMiddleware` (`server/src/middleware/auth.ts:275-622`):

1. **`local_trusted` implicit board**: `actor = {type:"board", userId:"local-board", isInstanceAdmin:true, source:"local_implicit"}`
   (`:280-291`). It is kept only if `localAgentProcessBoundary().grantsImplicitBoard(req.socket)`
   holds (`:365-368`), and the same check guards the websocket (`live-events-ws.ts:157-160`).
   That check maps the loopback socket to the peer PID (Linux `/proc/net/tcp`, `lsof`, etc.)
   and rejects it when the peer's process ancestry carries the agent-run env markers
   `PAPERCLIP_RUN_ID`, `PAPERCLIP_AGENT_ID`, `PAPERCLIP_AGENT_KEY_ID`,
   `PAPERCLIP_RUNNER_INSTANCE_ID` (`server/src/middleware/local-agent-process-boundary.ts:1-60, 448-451`).
   At startup the `local-board` user row is ensured (`server/src/index.ts:472-500`).
2. **Routine webhooks and the public MCP gateway path** bypass actor auth (`:293-316`).
3. **Cloud tenant trusted headers** (authenticated mode, no bearer): enabled when
   `PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN` is set. The `x-paperclip-cloud-tenant-token` header is
   compared in constant time, then the `x-paperclip-cloud-user-id`, `-user-email`, `-stack-id`,
   `-stack-role`, `-user-name` and `-paperclip-company-*` headers are read; the user, company and
   membership are upserted and `source:"cloud_tenant"` is set (`:320-328, 657-880`).
4. **Better-auth session** (section 4): `source:"session"`, plus instance-admin role and company
   memberships (`:331-362`).
5. **Bearer token** (`:371-603`), tried in this order:
   1. **Agent run JWT** (`server/src/agent-auth-jwt.ts`):
      - HS256 over `base64url(header).base64url(claims)`, with
        `header = {"alg":"HS256","typ":"JWT"}` (`:151-163`).
      - Signing key: the **hex string** `HMAC-SHA256(master, "jwt:<instanceId>:<companyId>")`,
        used as the UTF-8 key bytes (`:91-93`). Master is
        `PAPERCLIP_AGENT_JWT_SECRET || BETTER_AUTH_SECRET`, trimmed. **This is the opposite
        precedence from better-auth's secret** (`:41`).
      - Verification also accepts a legacy signature keyed by the raw master unless
        `PAPERCLIP_AGENT_JWT_DISABLE_LEGACY_FALLBACK` is set (`:202-208`).
      - Claims: `sub`, `company_id`, `adapter_type`, `run_id`, `responsible_user_id?`,
        `authorizing_user_id?`, `key_scope?`, `iat`, `exp`, `iss` (default `paperclip`), `aud`
        (default `paperclip-api`), `instance_id`.
      - TTL: `PAPERCLIP_AGENT_JWT_TTL_SECONDS`, default 48 h (`:40-62`).
      - `iss`, `aud` and `instance_id` are checked only when present (`:229-244`).
      - The run-id header must match the `run_id` claim (`auth.ts:458-471`).
   2. **Board API key**: the token looks like `pcp_board_<48 hex>`
      (`server/src/services/board-auth.ts:44-46`). It is stored as `sha256_hex(token)` in
      `board_api_keys.key_hash` and must be unrevoked and unexpired
      (`board-auth.ts:34-36, 163-176`). Default TTL is 30 days (`:27, 64-66`). `last_used_at` is
      touched with a debounce (`:178-200`). Sets `source:"board_key"` with company, profile and
      scope restrictions (`auth.ts:380-415`).
   3. **Agent API key**: `pcp_<48 hex>` (`board-auth.ts:48-50`). Its `sha256_hex` is looked up in
      `agent_api_keys.key_hash`, which must be unrevoked and unexpired. `last_used_at` is
      updated, and `responsible_user_id` is required. Sets `source:"agent_key"`
      (`auth.ts:418-423, 560-603`).
   4. If none of these match: 401.
6. **CLI auth challenges** (`npx paperclipai auth login`):
   - `POST /api/cli-auth/challenges` creates a challenge; `GET …/:id`, `…/:id/approve`,
     `…/:id/cancel`, `GET /api/cli-auth/me` and `POST /api/cli-auth/revoke-current` complete the
     flow (`server/src/routes/access.ts:2640-3117`).
   - The secret is `pcp_cli_auth_<48 hex>`, stored as `sha256_hex` in
     `cli_auth_challenges.secret_hash` and compared in constant time. The pending board or agent
     key hash is pre-stored. The challenge TTL is 10 minutes
     (`board-auth.ts:28, 52-54, 328-395`).
7. **Board claim** (taking over an instance that started in `local_trusted`): an **in-memory**
   challenge with `token = 24 random bytes as hex`, `code = 12 random bytes as hex` and a 24 h TTL
   (`server/src/board-claim.ts:11, 26-31`). It is served by `GET /api/board-claim/:token` and
   `POST …/claim` (which needs `source:"session"`) (`access.ts:2653-2700`), and initialised after
   better-auth starts (`index.ts:901`). `first-admin-claim.ts` grants `instance_admin` to the
   first user under a table lock.
8. **Bootstrap CEO invite** (CLI): `pcp_bootstrap_<48 hex>`, stored as `sha256_hex`
   (`cli/src/commands/auth-bootstrap-ceo.ts:1-15`).
9. **Workspace login handoff** (better-auth plugin, managed workspaces only;
   `server/src/auth/workspace-login-handoff.ts`):
   - Ticket format: `wh1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(key, "wh1.<payload>"))>`
     (`:285-289`). The payload is `{v, jti, sub, email, ws, cid, iid, aud, iss, iat, exp, next}`.
     The TTL is 90 s and the allowed clock skew is 30 s (`:34-37`).
   - Base64url must round-trip canonically (`:112-119`). The verify order is: signature first,
     then the parsed payload (`:322-380`).
   - Key: `PAPERCLIP_WORKSPACE_HANDOFF_KEY`, derived on the control plane as
     `hex(HMAC(root, "paperclip.workspace-login-handoff.wh1\n<iid>\n<wsid>"))`, where `root` is
     `PAPERCLIP_WORKSPACE_HANDOFF_SECRET` or
     `hex(HMAC(BETTER_AUTH_SECRET||PAPERCLIP_AGENT_JWT_SECRET, "paperclip.workspace-login-handoff.root.wh1"))`
     (`:170-224`).
   - On success it reserves the nonce in `verification`, creates a better-auth session for the
     cloned user (after checking active company membership), sets the signed cookie, and responds
     with a 302 that carries `Cache-Control: no-store` and `Referrer-Policy: no-referrer`
     (`workspace-login-handoff-plugin.ts:93-219`).
10. Other HMAC tokens derived from the same secrets exist (`server/src/runtime-tools-token.ts:17-30`,
    `services/tool-content-guards.ts`, `services/sandbox-absence-proof.ts`, …). They belong to
    their own units, but they share the secret-precedence rules.

---

## 6. Rust crates

Versions are the current stable versions on crates.io (queried 2026-12-05). Pick one `digest`
generation: `hmac` 0.13, `sha2` 0.11 and `scrypt` 0.12 all sit on `digest` 0.11.

| Primitive | Crate | Use |
|---|---|---|
| scrypt N=2^14, r=16, p=1, 64-byte output | `scrypt` 0.12.0, https://docs.rs/scrypt/0.12.0/scrypt/fn.scrypt.html | `Params::new(14, 16, 1)` (https://docs.rs/scrypt/0.12.0/scrypt/struct.Params.html) then `scrypt(pw_nfkc_utf8, salt_hex_ascii, &params, &mut [0u8; 64])`. Use the raw function, **not** the `password-hash`/PHC API, because the stored format is `salt:hex`. It costs about 32 MiB per hash, so run it in `spawn_blocking` |
| NFKC normalisation | `unicode-normalization` 0.1.26, https://docs.rs/unicode-normalization | `pw.nfkc().collect::<String>()` (and NFC for the email recheck) |
| HMAC-SHA256 | `hmac` 0.13.0 + `sha2` 0.11.3, https://docs.rs/hmac, https://docs.rs/sha2 | cookie signature, agent JWT, handoff ticket, key derivations; `Mac::verify_slice` is constant-time |
| SHA-256 hex (API key hashes) | `sha2` 0.11.3 + `hex` 0.4.3, https://docs.rs/hex | `hex::encode(Sha256::digest(token))` |
| Base64 standard padded (cookie sig), base64url no-pad (JWT, handoff, reservation id) | `base64` 0.23.1, https://docs.rs/base64 | `engine::general_purpose::STANDARD`, `URL_SAFE_NO_PAD`. Node's `Buffer.from(x,"base64url")` is lenient, but the handoff code requires a canonical round-trip, so decode strictly and re-encode |
| Constant-time compare | `subtle` 2.6.1, https://docs.rs/subtle | board, CLI and cloud token compares (`timingSafeEqual` equivalents) |
| Random ids and tokens | `rand` 0.10.4 or `getrandom` 0.4.3, https://docs.rs/rand, https://docs.rs/getrandom | replicate the 62-char rejection-sampling generator; `randomBytes(n).hex` for `pcp_*` tokens |
| Cookie parse and serialise | `cookie` 0.18.3, https://docs.rs/cookie, or hand-written | must reproduce better-call's first-wins parsing, `encodeURIComponent` value encoding and attribute order (`Max-Age; Path; HttpOnly; Secure; SameSite=Lax`) |
| Percent encoding | `percent-encoding` 2.3.2, https://docs.rs/percent-encoding | JS `encodeURIComponent` set: encode everything except `A-Z a-z 0-9 - _ . ! ~ * ' ( )` |
| JWT/JWE | **not needed**. The agent JWT is a fixed HS256 layout and easier to hand-roll with `hmac` plus `base64` than to fit `jsonwebtoken` 12.0.0 (https://docs.rs/jsonwebtoken) around the hex-string key and the legacy fallback. `josekit` 0.11.1 is only needed if the cookie cache (JWE) is ever enabled |

---

## 7. Semantic traps

1. **The scrypt salt is the ASCII hex string, not bytes.** Decoding the salt before hashing makes
   every existing password fail (`UT/password.node.mjs:11, 23`).
2. **NFKC before hashing**, and the length limits count UTF-16 code units (JS `.length`), not
   bytes or chars.
3. **The cookie signature is padded standard base64 (44 characters)** and the whole
   `token.sig` value is `encodeURIComponent`-encoded. The reader rejects any signature that is not
   44 characters or does not end with `=` (`BC/context.mjs:44-46`).
4. **The `__Secure-` prefix depends on NODE_ENV** when no `baseURL` is set and secure cookies are
   not explicitly disabled. The Rust app has no NODE_ENV, so it must read `NODE_ENV` the same way
   or users get a different cookie name and are logged out (`BA/cookies/index.mjs:23`).
5. **There are two cookie identities in managed mode** (secure and non-secure instance, chosen
   per request; `better-auth.ts:332-372`). Both names must keep working.
6. **The cookie name includes the instance id** (`paperclip-<PAPERCLIP_INSTANCE_ID>.session_token`).
   Worktree instances must not collide.
7. **Secret precedence differs per feature.**
   - better-auth: `BETTER_AUTH_SECRETS` (versioned list, first entry wins) > the `secret` option
     (`BETTER_AUTH_SECRET ?? PAPERCLIP_AGENT_JWT_SECRET`, with `??` so an empty string wins) >
     `AUTH_SECRET` (`BA/context/create-context.mjs:70-81`; the `AUTH_SECRET` fallback never
     triggers because Paperclip always passes `secret`).
   - agent JWT: `PAPERCLIP_AGENT_JWT_SECRET?.trim() || BETTER_AUTH_SECRET?.trim()`.

   Replicate each one exactly, including whether the value is trimmed.
8. **The session token is stored raw.** A DB read leaks live sessions. Keep it for compatibility,
   and do not "improve" it by hashing unless you accept logging everyone out.
9. **Session refresh writes the DB but not the cookie** in Paperclip's server-side path (4.4).
   Choose deliberately: replicate it, or also emit `Set-Cookie`. Emitting it is strictly
   friendlier, and no existing session breaks.
10. **An expired session is deleted on read** (`session.mjs:155-165`). This is a side effect of
    every request that carries a stale cookie.
11. **`/api/auth/get-session` is Paperclip's**, not better-auth's. Its response shape is
    Paperclip-specific (`server/src/routes/auth.ts:81-105`).
12. **Email handling.** Sign-up lowercases (JS `toLowerCase`, Unicode-aware). Lookup is SQL
    equality on the lowercased input, then an NFC plus lowercase recheck. Users inserted by
    Paperclip directly (cloud tenant) are lowercased too (`auth.ts:668`). `user.email` has no
    unique constraint, so duplicates are only prevented by the sign-up check.
13. **The credential account match is `account_id = user.id`**, not the email
    (`sign-in.mjs:318`). Sign-up writes `issuer = 'local:credential'`; keep writing it.
14. **Origin checks only fire when a `Cookie` header is present** (or for sign-in and sign-up via
    Fetch-Metadata). The request's own origin is trusted when no base URL is set, and that origin
    comes from `x-forwarded-proto` plus `Host`, which a client can spoof.
15. **The rate-limit IP comes only from a single-entry `x-forwarded-for`.** Behind no proxy, the
    whole instance shares one 3-per-10-s sign-in bucket. Both behaviours must be reproduced, or
    the change documented.
16. **Unknown-user sign-in still hashes** (timing equalisation); keep it.
17. **`findVerificationValue` deletes all expired verification rows** as a side effect
    (`internal-adapter.mjs:786-790`). The nonce reservation id is deterministic
    (`base64url(SHA-256("reserve:"+identifier))`), so a primary-key conflict means replay.
18. **The agent JWT key is a hex string used as UTF-8 key bytes**, not the 32 raw bytes
    (`agent-auth-jwt.ts:91-93`). The same holds for the derived handoff and root keys.
19. **Session `ip_address` and `user_agent` are `""`, not NULL**, when unknown.

---

## 8. Recommended Rust scope

Implement (an `auth` crate or module, axum handlers mounted at `/api/auth/*` **after** the
Paperclip `get-session` and `profile` routes):

1. Password: `hash(pw) -> "salt:key"` and `verify(hash, pw)`, byte-exact with 4.1. Add a golden
   test against hashes produced by the Node app (generate a few with
   `@better-auth/utils/password` during recording).
2. Session store over the existing `session` table: create (4.2), find by token joined with
   `user`, refresh (4.4), delete, and delete-expired-on-read.
3. Signed cookie codec (4.3), the cookie name and Secure rules including the managed-loopback dual
   identity, and expiry of `session_token`, `session_data` and `dont_remember`.
4. Endpoints:
   - `POST /sign-in/email`, `POST /sign-up/email` and `POST /sign-out`, with the bodies, status
     codes and error codes in 4.5. Accept both JSON and `application/x-www-form-urlencoded`.
   - `GET /get-session`, better-auth shape, kept for parity even though it is shadowed.
   - `GET /workspace-handoff/exchange`, only when the handoff key is set.
5. Origin and CSRF checks (4.6), and the per-process rate limiter (4.7).
6. A `resolve_session(headers) -> Option<(session_id, user_id, name, email)>` function for the
   actor middleware and the websocket upgrade.
7. All of Paperclip's own paths in section 5. These are plain Paperclip code and are ported with
   their routes.

Do not implement: cookie cache (compact, JWT, JWE), social or OAuth, email verification, password
reset, secondary storage, organization, bearer, jwt or apiKey plugins, and `BETTER_AUTH_SECRETS`
rotation, unless the user wants the "reachable but unused" endpoints kept (see question 1).

Verification: record with `rust-anything record` across sign-up, sign-in, an authenticated
request, a session older than 1 day (refresh), an expired session, sign-out, a bad origin, and 4
rapid sign-ins (rate limit). Then replay against Rust, and check that a cookie minted by Node
authenticates against Rust and the reverse.

---

## 9. Open questions for the user

1. The unused but reachable better-auth endpoints (change-password, update-user, list-sessions,
   revoke-session(s), set-password, delete-user, …) are live today for any signed-in user. Should
   the Rust app drop them (return 404), or keep them for parity? Nothing in the UI or CLI calls
   them.
2. Session refresh in the server-side path extends the DB row but never re-sends the cookie, so
   users are logged out 7 days after sign-in (4.4, trap 9). Replicate it exactly, or emit the
   refreshed cookie?
3. Rate limiting keys on a single-entry `x-forwarded-for` only, so without a proxy all clients
   share one sign-in bucket. Keep this exactly, or key on the socket peer address when no trusted
   header exists?
4. `BETTER_AUTH_SECRETS` (versioned secrets) and the `BETTER_AUTH_URL`/`BASE_URL` env fallbacks
   are honoured implicitly by better-auth. Does any deployment rely on them? If none does, the
   Rust app can support only `BETTER_AUTH_SECRET`/`PAPERCLIP_AGENT_JWT_SECRET` plus Paperclip's
   own URL config.
5. `NODE_ENV` decides the `__Secure-` cookie prefix when no base URL is set. Should the Rust app
   keep reading `NODE_ENV` for this (compatible), or derive it from Paperclip config (cleaner, but
   it could rename the cookie and log users out once)?
6. The password verify comparison is not constant-time in better-auth. Use a constant-time
   compare in Rust? It is behaviourally identical, so this is a recommendation rather than a
   question; say if you object.
