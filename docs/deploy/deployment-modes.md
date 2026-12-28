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

### Use a Windows browser with a WSL server

In WSL 2 with mirrored networking, a Windows browser can reach Paperclip on
`127.0.0.1` even when Linux cannot identify the client process. By default
that connection gets no implicit board access.

You can select one Windows process when you start a `local_trusted` server.
**Every request from that process gets board access.** Browser tabs,
profiles and automation can share a network process. Use a dedicated browser
that only you control. Never select a proxy or a process that an agent uses.
Use `authenticated` mode if you cannot isolate the client.

1. In Chrome or Edge, open the browser task manager with **Shift+Esc**.
   Find the process ID of **Network Service**. Check that it belongs to the
   browser you want to trust.
2. In Windows PowerShell, replace `1234` with that process ID. Copy the
   command this prints.

   ```powershell
   $client = Get-Process -Id 1234
   "PAPERCLIP_WSL_TRUSTED_PROCESS=$($client.Id):$($client.StartTime.ToFileTimeUtc()) npx paperclipai run"
   ```

3. Run the printed command in WSL. Open the IPv4 loopback URL on the port
   that Paperclip prints, for example `http://127.0.0.1:3100`.

Paperclip checks the Windows user, session, process start time and both ends
of each new connection. This can take a few seconds. The check requires WSL
interop, `/usr/bin/wslinfo`, and Windows PowerShell on the standard `/mnt/c`
mount. If the check fails, the client gets no implicit access. Linux clients
still use the Linux process checks.

Paperclip reuses one PowerShell process until it has been idle for 30 seconds.
It accepts at most 64 outstanding Windows checks. New connections get no
implicit access when the queue is full or a check takes over 6.5 seconds
including queue time. A failed helper pauses lookups for five seconds.
Retry with a new connection after the pause. A successful check applies
only to the original connection.

Repeat the steps if the network process restarts. To remove this access,
restart Paperclip without the variable.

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
