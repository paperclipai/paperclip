---
title: Self-hosted Deployment Notes
summary: Pitfalls and diagnostics for self-hosted Paperclip deployments
---

This page collects deployment findings from self-hosted Paperclip installations.
Some items are workarounds for version-specific behavior, not universal
requirements. Check each linked issue and the behavior of your Paperclip image
before you apply a workaround.

## Model credentials on older builds: the `env_file` pattern

### Symptom

On builds before the fix for
[#19887](https://github.com/paperclipai/paperclip/issues/19887), an agent whose
API key or base URL is bound through the UI can fail its environment check.
Required variables appear unset, the adapter falls back to its default base URL,
and the agent stays in `verifying`. In those builds, adapter verification reads
the adapter config `env` block and the Paperclip server process environment,
but not UI-bound values. Issue #19887 closed as completed on 2026-11-07.

### Workaround

Put the provider variables in the server container environment through a Compose
`env_file` on the service that runs Paperclip:

```yaml
services:
  server:
    env_file:
      - /opt/paperclip/server.env
```

The service is named `server` in `docker/docker-compose.yml`. The quickstart
file `docker/docker-compose.quickstart.yml` names its service `paperclip`; use
`paperclip` in place of `server` in the commands below and pass the quickstart
file to `docker compose`.

Put the provider variables in `/opt/paperclip/server.env`:

```dotenv
OPENAI_API_KEY=sk-...
OPENAI_BASE_URL=https://api.example.com/v1
```

Restrict the file to the deployment identity that runs Compose (for example,
mode `600`), exclude it from backups, and recreate the server container after a
change:

```sh
chmod 600 /opt/paperclip/server.env
docker compose up -d --force-recreate server
docker compose exec -T server sh -lc 'test -n "$OPENAI_API_KEY" && echo KEY_PRESENT; echo "BASE=$OPENAI_BASE_URL"'
```

The check prints only whether the key is present and the base URL. Container
environment values can be visible through `docker inspect`, so protect access
to the Docker host and the environment file. Prefer Paperclip secret references
where the adapter path supports them. To keep provider credentials out of
Paperclip, see
[Run agents on custom endpoints with the Hermes gateway](#run-agents-on-custom-endpoints-with-the-hermes-gateway).

## Public MCP needs a canonical public URL

The Assistant Connection (MCP) card can stay on "Couldn't load your connection
status" if `PAPERCLIP_PUBLIC_URL` is set to an intranet HTTP address. Public MCP
configuration requires a bare HTTPS origin with no path, query, or fragment.
HTTP is accepted for loopback development only (`localhost`, `127.0.0.1`, or
`[::1]`). A rejected value can leave the management endpoint unavailable, which
makes the card's status error persistent. Paperclip logs a warning when it
skips public MCP setup. See
[#19924](https://github.com/paperclipai/paperclip/issues/19924) and
[#14933](https://github.com/paperclipai/paperclip/issues/14933).

Set `PAPERCLIP_PUBLIC_URL` to the HTTPS origin that users and integrations use,
for example:

```dotenv
PAPERCLIP_PUBLIC_URL=https://paperclip.example.com
```

If you do not have an HTTPS origin, leave public MCP unavailable. Do not use an
intranet HTTP hostname as a substitute. Until the status surface distinguishes
this configuration failure, a stuck connection card on an HTTP deployment can be
a configuration symptom, not a transient loading problem.

## Heartbeat defaults: idle agents can skip timer wakes

An agent with no assigned work can produce no timer-triggered runs when
`runtime_config.heartbeat.skipTimerWhenNoActionableWork` is `true`. The
new-agent UI sets this value to `true` by default, while the backend fallback
for a missing value is `false`. Saving Run Policy settings can keep the stored
value instead of replacing it. See
[#19905](https://github.com/paperclipai/paperclip/issues/19905) and
[discussion #3401](https://github.com/paperclipai/paperclip/discussions/3401).

To diagnose this pattern, inspect `agent_wakeup_requests` for the agent.
Repeated `heartbeat.timer.no_actionable_work` requests with zero heartbeat runs
show that timer wakes are skipped because Paperclip found no actionable work.
This setting is separate from whether heartbeats are enabled and from the timer
interval.

## Diagnose container DNS failures after host reboot

On a `systemd-resolved` host, containers can inherit the host stub resolver
address `127.0.0.53`. That loopback address belongs to the host network
namespace and can be unreachable from a container. After a hard reboot, this can
stop containers from resolving Compose service names such as `db` and cause the
Paperclip server to restart repeatedly. The general failure pattern is
documented in [docker/for-linux #979](https://github.com/docker/for-linux/issues/979).

If containers cannot resolve names but the host can, check the resolver
configuration in the affected container. After the host resolver is healthy,
recreate the containers with Compose. You can also set DNS for the affected
Compose services or set a default DNS server in the Docker daemon configuration.

The original report observed this once after a hard reboot and did not capture
the container resolver file before recovery. The `systemd-resolved` stub is a
plausible cause, but it was not forensically confirmed in that incident.

## Run agents on custom endpoints with the Hermes gateway

When an adapter passes verification but its model credentials do not reach
runtime calls, Hermes can own provider authentication. Run Hermes Agent as an
API server and configure its provider key and custom endpoint in Hermes. In the
Paperclip agent, select `hermes_gateway` and set:

```json
{
  "apiBaseUrl": "http://127.0.0.1:8642",
  "apiKey": "<HERMES_API_SERVER_KEY>"
}
```

Use the Hermes `API_SERVER_KEY` here and store it through Paperclip secret
reference. It is the gateway key, not the model provider key. The model key
stays in Hermes configuration, so Paperclip does not need the provider
credential. Use a base URL without `/v1`: the adapter appends `/v1/runs` and the
related run paths. Loopback HTTP (for example `http://localhost` or
`http://127.0.0.1`) is allowed. For any non-loopback gateway, including another
Compose service or a LAN host, use an `https://` URL reachable from the
Paperclip server. The adapter and its environment test reject non-loopback plain
HTTP with `hermes_gateway_plain_http_remote_denied`. The unsafe,
development-only `dangerouslyAllowInsecureRemoteHttp` option bypasses this
check; do not enable it for a gateway that carries real credentials.

The following version and configuration details come from the reporter's
installation and were validated on 2026-11-10. Verify them against your Hermes
release:

- Hermes Agent `0.19.0` advertised run submission support but returned 404 for
  `POST /v1/runs`. The reporter verified create, poll, events, and stop against
  `0.22.x`. Use Hermes `0.22.x` or later, or the current `stable` image, and
  confirm that its API supports the run endpoints that Paperclip calls.
- Store the gateway key as a secret reference and confirm its value. A
  mismatched key causes 401 responses on adapter calls. Current builds append a
  hint to check that `adapterConfig.apiKey` matches the Hermes `API_SERVER_KEY`
  for the running gateway.
- Set the Hermes run-mode name in its `config.yaml`. In the reported setup,
  setting only the environment variable left the run mode unset.

The gateway adapter creates runs with `POST /v1/runs`, reads run status with
`GET /v1/runs/{id}`, streams events from `GET /v1/runs/{id}/events`, and stops
runs with `POST /v1/runs/{id}/stop`. See the
[Hermes adapter overview](/adapters/overview#hermes-local-vs-gateway),
[#8924](https://github.com/paperclipai/paperclip/issues/8924), and
[`HERMES_GATEWAY_ONBOARDING.md`](https://github.com/paperclipai/paperclip/blob/master/doc/HERMES_GATEWAY_ONBOARDING.md)
for related setup and version-pairing context.
