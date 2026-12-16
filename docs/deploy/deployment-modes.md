---
title: Deployment Modes
summary: local_trusted vs authenticated (private/public)
---

Paperclip supports two runtime modes with different security profiles. Reachability is configured separately with `bind`.

## `local_trusted`

The default mode. Optimized for single-operator local use.

- **Host binding**: loopback only (localhost)
- **Bind**: `loopback`
- **Authentication**: no login required
- **Use case**: local development, solo experimentation
- **User identity**: auto-created local user user

```sh
# Set during onboard
pnpm paperclipai onboard
# Choose "local_trusted"
```

## `authenticated`

Login required. Supports two exposure policies.

### `authenticated` + `private`

For private network access (Tailscale, VPN, LAN).

- **Authentication**: login required via Better Auth
- **URL handling**: auto base URL mode (lower friction)
- **Host trust**: private-host trust policy required
- **Bind**: choose `loopback`, `lan`, `tailnet`, or `custom`

```sh
pnpm paperclipai onboard
# Choose "authenticated" -> "private"
```

Allow custom Tailscale hostnames:

```sh
npx paperclipai allowed-hostname my-machine
```

### `authenticated` + `public`

For internet-facing deployment.

- **Authentication**: login required
- **URL**: explicit public URL required
- **Security**: stricter deployment checks in doctor
- **Bind**: usually `loopback` behind a reverse proxy; `lan/custom` is advanced

```sh
pnpm paperclipai onboard
# Choose "authenticated" -> "public"
```

## Sign-up modes

In `authenticated` mode, the sign-up mode controls who can create an account:

| Mode | Effect |
|------|--------|
| `open` (default) | Anyone who can reach the instance can create an account. A new account has no company access until an invite is accepted. |
| `invite` | An account can be created only from a valid invite link. The invite must exist, must not be revoked, accepted, or expired, and must allow human joins. Other sign-ups get `403` with the code `SIGN_UP_REQUIRES_INVITE`. The sign-in page shows that registration is by invitation only. |
| `disabled` | Nobody can create an account, including invited people. |

Set the mode with the `PAPERCLIP_AUTH_SIGN_UP` environment variable or `auth.signUp` in the config file:

```json
{ "auth": { "signUp": "invite" } }
```

The server reads the first value that is set, in this order:

1. `PAPERCLIP_AUTH_SIGN_UP`
2. `PAPERCLIP_AUTH_DISABLE_SIGN_UP=true` (blocks file settings)
3. `auth.signUp`
4. Other explicit `PAPERCLIP_AUTH_DISABLE_SIGN_UP` values (`open`)
5. `auth.disableSignUp` (legacy: `true` means `disabled`)

Existing configurations that set only the legacy flag keep their behavior. `PAPERCLIP_AUTH_DISABLE_PASSWORD=true` disables password sign-in and sign-up in every mode. An invitation cannot enable password authentication.

On a self-hosted authenticated instance, instance administrators can change **Account registration** in **Instance Settings → General**. This affects future sign-ups across all companies, not existing sessions or company membership. Choosing Open requires confirmation. Each server reads the saved mode during sign-up, so no restart is needed. Reload an already open sign-in page to refresh its options.

Explicit environment settings, `auth.signUp`, `auth.disableSignUp: true` and disabled password authentication lock the control. Removing an override restores the saved policy, or Open if none was saved. The legacy file default `disableSignUp: false` is not a lock. Cloud-managed and local-trusted instances do not offer this control.

Invite mode also accepts the bootstrap CEO invite from `paperclipai auth bootstrap-ceo`, so a new instance can start in invite mode.

Each invite can register **one account**. Registration atomically binds the invite to
that user; a failed credential transaction does not use it up. If the response is
lost or acceptance fails, sign in with the credentials you just chose and reopen
the invite. Only that user can finish acceptance. Human company invitations grant
the configured membership and role automatically on acceptance; they do not wait
for an additional administrator approval. Registration itself grants no membership.

Links remain bearer secrets, not email-bound invitations: whoever first uses a
valid link can register. Deliver links privately and revoke mistakes. No mailbox
verification is added. Reverse proxies must not log `x-paperclip-invite-token`.
The application redacts that header. These semantics require the registration
claim migration and an upgraded server; do not enable invite enrollment while old
server processes are still serving requests.

This mode builds on [PR #15539](https://github.com/paperclipai/paperclip/pull/15539)
by Vyacheslav Scherbinin, with single-account claims and admission hardening.

## Instance ownership claim

When migrating from `local_trusted` to `authenticated`, Paperclip emits a one-time claim URL at startup:

```
/board-claim/<token>?code=<code>
```

A signed-in user visits this URL to claim instance ownership. This:

- Promotes the current user to instance admin
- Demotes the auto-created local administrator
- Ensures active company membership for the claiming user

## Changing Modes

Update the deployment mode:

```sh
pnpm paperclipai configure --section server
```

Runtime override via environment variable:

```sh
PAPERCLIP_DEPLOYMENT_MODE=authenticated PAPERCLIP_BIND=lan pnpm paperclipai run
```
