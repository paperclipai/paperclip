# Social sign-in (Google)

A self-hosted Paperclip instance signs people in with email and password by
default. Google sign-in is an operator opt-in: it appears on the login screen
only when the instance is configured with a full Google OAuth pair.

## What it adds

- A **"Continue with Google"** button on the login screen, shown next to the
  email form. It is rendered from `GET /api/auth/providers`, so an instance
  without a configured provider never offers the button.
- **Account linking**: a Google sign-in for an email that already has a
  password account links the two identities instead of failing. The email has
  to match exactly — accounts are never merged across providers.
- Everything else is unchanged: sessions, board access, agent permissions and
  the activity log behave the same for a Google session.

## Enabling it

### 1. A Google OAuth client

In the Google Cloud console, create an **OAuth client ID** of type *Web
application* and add the instance's public URL as an authorized redirect URI:

```
https://<your-public-host>/api/auth/callback/google
```

The public host must be the one the browser actually uses. For a tailnet-only
instance that is the Tailscale Serve name (for example
`https://task.tail86782b.ts.net`), not the bare IP: the OAuth handshake
completes in the user's browser, so the URL needs a valid TLS certificate and
must resolve from that browser.

### 2. The instance configuration

Set both halves of the pair in the server's environment:

```sh
PAPERCLIP_AUTH_GOOGLE_CLIENT_ID=<client-id>.apps.googleusercontent.com
PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET=<client-secret>
```

`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are accepted as fallbacks.

The provider stays **off** unless both are present. A client id without its
secret would render a button that can never finish the handshake, so an
incomplete pair is treated as "not configured" instead of a runtime failure.

### 3. The public base URL

The OAuth callback is built from the instance's public base URL, which also
decides whether the session cookie is `Secure`:

```sh
PAPERCLIP_AUTH_PUBLIC_BASE_URL=https://<your-public-host>
```

Without it the callback URL points at the loopback address and the provider
redirects the browser somewhere the instance does not serve.

### 4. The hostname

The instance only answers for the hostnames it knows. Add the public host to
the allowlist:

```sh
paperclipai allowed-hostname <your-public-host>
```

## Operating notes

- **The secret is a secret.** Store the client secret in the instance's secret
  store (or the process environment), not in a file inside the repository.
- **A self-hosted instance has no Cloud tenant.** The "Continue to Paperclip
  Cloud" path and the social path are independent: a configured Google provider
  does not move the instance into the cloud.
- **Turning it off** is removing the two environment variables and restarting
  the server. The login screen goes back to email and password; existing
  Google-linked accounts keep their sessions until they expire.

## Verifying it

1. `curl -s http://<host>:<port>/api/auth/providers` answers with
   `{"providers":[{"id":"google","label":"Google"}]}` when the provider is on,
   and `{"providers":[]}` when it is off.
2. Open the login screen in a private window: the button appears next to the
   form.
3. Sign in with a Google account and confirm the board opens with the same
   company membership the email account had.
