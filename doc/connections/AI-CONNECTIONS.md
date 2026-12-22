# AI Connections

AI accounts use the existing Apps/Connections substrate. Manage them at
`/:company/apps`; select their use beside an agent's harness/model settings.
Onboarding, new-agent setup, account creation/reconnect, and inline task requests
reuse `AdapterLoginPanel`, its existing login controllers, and `AdapterLoginChrome`.
For a subscription on an agent computer (Claude, Codex or Grok, when the
computer's driver supports that adapter), Connections selects an
eligible computer in the chosen company and sign-in environment when the user
starts sign-in. The session keeps that computer until it ends. Connection
ownership and permissions still come from the account setup.
Onboarding and new-agent setup retain upstream's `SavedProviderKeySelect` and
`useSavedProviderKeys`, including saved-key references and account-specific Codex
homes. Managed default/shared accounts are additional choices in that same
selector. Selecting “Sign in to another account” survives background refreshes;
Claude authorization paste keeps upstream's immediate Connecting feedback.
The onboarding sign-in link and footer use the same action. Either opens the
provider in a new tab and disables the footer with Waiting for auth… for OpenAI
or Waiting for code… for Claude. The Claude code field stays available. A Claude code entered without a paste event can be sent
with Submit code in the footer or Enter in the field. These actions submit to
the current login session and do not open another provider window.
Failed or expired sign-ins show a short message and a Retry sign-in footer
button. Retry releases the old session before starting a fresh sign-in. It keeps
the onboarding setup and clears the old code.

When the selected environment does not support browser sign-in and no saved
subscription is available, onboarding disables Connect and keyboard submission.
It explains the limitation and directs the user back to use an API key or choose
another model. Saved subscriptions and API-key connections remain available.

Returning from Review to Connect can change the existing agent's connection.
Connect verifies and saves the current selection before returning to Review;
it does not create another agent. A new API account selected in onboarding becomes
the user's provider default, so a previous subscription does not override that
choice. A failed default selection can retry the saved account without creating
another connection. Failed verification or saving keeps the user on Connect.
Switching back to subscription explicitly selects the completed subscription
account again. Browser sign-in uses its saved session result; local sign-in uses
its saved account result. Reusing the entered API key selects that account again.
Default changes for the same company and provider run in order. Connect waits
for earlier changes before deciding whether the selected account is already the
default. A failed or lost response cannot count as a confirmed default selection.
The unchanged-setup shortcut expires when another default selection is attempted,
including one that finishes after Back.
An agent that already uses a connected account cannot switch to a legacy secret
binding. Selecting one stays on Connect and directs the user to choose a connected
API account or connect a new key. Unmanaged setup can still reuse saved secrets.

New-agent Connect offers three persistent tiles: the provider's subscription,
the provider's API key, and Advanced. All three stay visible while the selected
mode's form is shown below. Advanced opens the existing compatible-connection
picker and provider setup. Execution environment selection lives in Configure.

Back from subscription sign-in cancels that attempt and pending prompt or status
reads. A session returned after Back is released instead of reopening sign-in. If an
aborted read hides the session ID, a separate owner lookup releases the attempt
before a replacement can start. Cleanup checks the abandoned environment and
account intent, so a conflicting settings sign-in stays active.
Selecting a subscription again starts a fresh attempt. Reloading the page can
resume a sign-in that is still in progress. After Claude stores the credential,
you can immediately start sign-in for another account.

Storybook's simulated controllers and page annotations do not run in the app.

## Task recovery after account repair

A pending AI connection request is rechecked against the agent's saved account
selection. Reconnecting an account, changing the personal default, changing the
agent's account or harness, and changing account eligibility or the human audience
notify the existing connection continuation worker after the write commits.

The source must be a failed authentication or missing-account run on the same
task and agent, addressed to the current responsible user. Setup requests keep
their existing completion path.

For tasks in progress or in review, the worker expires an obsolete request when
the selected account is healthy and both the responsible user and agent have
access. This is a system observation, not a human approval. It changes no
credential, grant, default or agent binding. A resumed run uses a fresh provider
session and normal task admission. Separate questions and approvals still block
continuation. Manual blocks, closed tasks, and reassignment remain protected.
A blocked task resumes only when that same failed run still owns its active AI
configuration recovery action. Accounts that still need explicit adoption retain
their setup request.
If another failure or blocker takes over after retirement, the obsolete delivery
settles without waking the task.
Earlier retired cards recheck current account access without needing to own a
later block. A later repair can therefore resume through its own recovery action.
After an explicit provider change, an expired request for the old provider does
not constrain the new selection. Pending requests and access checks for the
current provider still block continuation when required.

Database fixture coverage is in `ai-connections.test.ts`. It covers
repair, permission failures, separate review gates, duplicate delivery and
transaction commit/rollback notifications. It does not establish live provider
login or deployed recovery.

## Compatibility and selection

The shared `AI_CONNECTION_CAPABILITIES` contract defines these combinations:

| Provider | Sign-in method | Existing harness |
| --- | --- | --- |
| Claude / Anthropic | Claude subscription token or Anthropic API key | Claude |
| OpenAI | ChatGPT/Codex subscription or OpenAI API key | Codex |
| OpenRouter (legacy, no routing metadata) | API key | OpenCode or Pi, with an `openrouter/` model |
| Google | Gemini API key; separate local Antigravity sign-in | Gemini CLI / Pi (API key); Antigravity candidate (pending execution acceptance) |
| Grok / xAI | Grok subscription or xAI API key | Grok |

Native runner supports the corresponding existing Codex, OpenCode, and Claude
ACP profiles. Connections creation and reconnect mount `AgentProviderConnection`,
the same provider tiles, method controls, API entry, and `AdapterLoginPanel` used
by agent setup. Supported sandbox environments use onboarding's existing browser
sign-in controllers. Self-hosted Claude and Codex installations use the same
browser sign-in presentation with a local login runner and require no sandbox.
Environment selection does not change agent execution settings.
API keys are validated against fixed provider endpoints; redirects
and caller-supplied validation URLs are rejected.

In **Connectors**, expand a provider's accounts. A crown beside an account's name
marks your saved default for that provider in this company. Hover, focus, or tap
the crown for its label. In another personal account's menu, choose **Set as
default for OpenAI**, **Set as default for Claude**, or the matching provider.
Subscription and API-key accounts share one provider default. The current default
has a disabled **Default for {provider}** menu item. The list API's `canSetDefault`
flag projects human self-service configure authority once per list request.
Agent list responses omit this optional UI field and retain their existing
write authorization. Shared accounts, other owners,
routed profiles, and callers without permission do not receive this action.

While saving, the previous crown stays visible and other default writes for that
provider are disabled. After success, scoped account data and agent selectors
refresh from the server. Failed writes retain the previous selection and offer
an explicit Retry for the same grant, with eligibility checked again. Returning
to the tab refreshes defaults changed elsewhere. An unavailable selected account
keeps its crown and **Default unavailable** state until it is reconnected or
explicitly replaced. Changing the preference grants no access and affects the
next normal run admission; pinned selections and active runs retain their accounts.

`runtimeConfig.aiConnection` contains `provider`, `mode`, and `method`. For responsible-user selections, `method` is a legacy wire hint retained for rolling upgrades; the resolver uses the selected account’s actual method:

- `responsible_user`: resolve the run's responsible user's personal provider default, using that account's subscription or API key. The `method` hint does not restrict the responsible user's account.
- `shared`: use the named `connectionId` and `grantId`, with audience and agent
  access checks.
- `delegated`: an explicit personal account selection (the wire name is retained
  for compatibility). It cannot bypass human access; a personal credential
  remains available only for its owner’s tasks.

“Which humans can use this credential?” is the sole permission for whose work
can use the account. “Just me” means the personal owner; shared accounts allow
selected company members or every company member. The separate agent-access
setting determines which agents can use it. There is no additional AI agent
authorization, and old delegation records do not override the human audience.

A connection choice never changes the harness or model. For a routed connection,
the selected connection owns its provider routing.
Changing the harness removes an incompatible binding from the unsaved form.
Compatible API accounts stay available for multi-provider harnesses before a model
is chosen. Once a model is selected, account choices use that model and the saved
connection's routing and sign-in method. An incompatible saved choice is disabled
with a reason. Changing only the model may require a compatible account choice.
Agent configuration cannot grant access to another account.

New OpenCode and Pi agents use harness sign-in by default. Managed connections
are optional; **Use harness sign-in** clears the selection during setup. OpenCode
model discovery and manual model entry support providers outside OpenRouter.
The missing-default message includes **Connect an account** beside the error.

Agent account choices and legacy-adoption confirmations show the sign-in method,
personal or company-shared scope, and available account or owner identity beside
the connection name. Accounts with the same provider name can be distinguished
before selection. These labels use existing authorized account metadata, never
credentials or authentication paths.

Personal defaults are unique per company, user, and provider. A Claude bot can use one user’s subscription and another user’s API key without changing its harness or model. Explicit shared selections remain pinned to the selected account and method.
The first successful personal connection sets a default only when none exists.
The additive `ai_provider_defaults` table preserves the legacy per-method preferences. Migration selects each user’s most recently updated provider preference (including unavailable accounts), and rerunning it never overwrites a provider default. New writes maintain the legacy table for older servers. A database trigger propagates older servers’ explicit default updates to the provider default. Inserting an additional method default does not replace an existing provider default.

Revocation retains the unavailable default; connecting another account does not
silently replace it. Change it explicitly on the account detail page.

Agent settings offer **Reconnect account** when the current personal default
needs attention. This repairs the same connection and keeps its default and
agent access. **Connect another account** states that the new account will
become the user's provider default. It selects the returned grant before
adopting the binding and retains the actual sign-in method. A failed default
update stays visible and can be retried without another login. New account
setup shows an agent-access checkbox, enabled for all company agents by default
for connection managers. The owner can limit access to the current agent. This access applies only to
the owner's tasks. Reconnect never expands existing access.

## Claude subscription renewal

Local Claude browser sign-in uses `claude auth login` in a connection-specific
home. Paperclip stores the access token, refresh token, expiry and subscription
metadata in the encrypted credential secret. On macOS, it reads only that home's
namespaced Keychain item, with the credential file as fallback when the item is
absent. It never imports the operator's ambient login. When the sign-in attempt
completes, is cancelled, is replaced or expires, Paperclip deletes that Keychain
item together with the home. If the item cannot be deleted, the home is kept and
the cleanup is tried again.

When a run or account probe uses a credential with less than two hours left,
the server renews it under the existing company credential mutation lock. The
rotated pair is saved before the access token is returned. A new broad login
credential is first renewed with only `user:inference`. Runs never receive the
broader login token. If the provider refuses that scope, execution waits for
repair. A renewed pair that still carries `user:profile` or an `org:` scope is
saved and the connection asks for sign-in, since another exchange would only
revoke it. A renewed pair with another extra scope keeps the connection
selectable: runs wait, the account list shows why, and the next renewal clears
it. Account probes can report `permission_denied` because the narrowed token
has no `user:profile` permission, as with the previous setup-token flow. Legacy and native
runs receive only the access token through `CLAUDE_CODE_OAUTH_TOKEN`. Renewal
preserves the session epoch and records `ai_connection.credential_refreshed`.
There is no background renewal scan.

A temporary provider failure keeps a still-valid access token. Once the token
expires, a temporary failure defers execution; a refused refresh requests sign-in.
A run that reports a refused token whose stored pair has already expired does not
request sign-in either: the next use renews the pair.
Save retries retain the successful exchange in memory and never exchange the
same refresh token again. If all save attempts fail, the server keeps the pair
in memory for the next credential use. Recovery first saves that pair, then
renews it if it expired or is near expiry. A reconnect discards the pending pair.
As with the server-side Codex quota exchange, a process
loss after the provider exchange and before the vault commit can require sign-in.

### Renewal waits for running work

The provider revokes the previous access token as soon as it issues a new one,
and a running Claude process cannot replace the token it started with. An early
renewal therefore waits while another run of the same grant is `running`: the
new run receives the current token, which is still valid. A run counts as a
holder from just before it receives the token until its status is final. That
includes a run that restart recovery reconnects to a live runner. The server
renews when no other run holds the token, both when a run starts and once a
run's status is final and its local process has exited, so a busy connection is
renewed after its last run ends. Once less than five minutes remain, renewal no longer waits; the other
runs would lose the token at expiry either way.

Existing bare-token connections and long-lived setup tokens retain their current
format. The discarded refresh token cannot be recovered from a bare access token.
Reconnect an affected connection once to obtain a renewable credential. An
unexpired long-lived setup token needs no change.

## Storage and API

AI connections pair `connectionPurpose: ai` with `transport: runtime_auth`.
Database checks and the shared discriminator enforce the pair. These entries
cannot participate in tool discovery, MCP gateways, execution, or channels.
Anthropic offers Claude subscription and Claude API key; the unsupported duplicate REST API option is excluded. Catalog
validation also pairs AI metadata with runtime authentication and rejects unsupported
sign-in methods. Provider artwork and source provenance live in
`ui/public/brands/apps/manifest.json`; OpenRouter uses its official sign-in assets,
and OpenAI/Grok reuse the repository's pinned Lobe Icons source and license.

Provider/method metadata lives in `config.ai`. Credentials live on the existing
grant through encrypted vault secret references, with existing consumer bindings.
Safe provider-reported account identity is optional; secret references, tokens,
and authentication paths are never account labels.

Permissions shows account details separately from the connection's maintenance
controls: the provider account email and organization when available, the sign-in
method, and personal or company-shared access. A Paperclip owner name is not
evidence of the provider login. Anthropic setup tokens can permit inference while
denying profile access; in that case the screen explains that Anthropic did not
permit reading the account email. A profile denial does not mark a connected
credential as disconnected.

OpenAI subscription connections also show the selected **ChatGPT workspace**.
The lookup uses OpenAI's Codex accounts endpoint and matches the workspace ID
saved with that connection. It does not select the first or default workspace,
or infer a workspace from an email or Paperclip access. A personal workspace
without a provider name shows **Personal workspace** only when OpenAI reports
its type. Missing names, ambiguous matches, and denied lookups show an unavailable
state while keeping the saved email and connection controls. API keys and routed
connections do not use this lookup.
The endpoint and response formats follow OpenAI's [Codex backend client](https://github.com/openai/codex/blob/58627e6feac9f69cbbb405d85f4f7343eca75a35/codex-rs/backend-client/src/client.rs#L525)
and [account response types](https://github.com/openai/codex/blob/58627e6feac9f69cbbb405d85f4f7343eca75a35/codex-rs/backend-client/src/types.rs#L130).

`GET /api/companies/:companyId/ai-connections/:connectionId/identity?grantId=...`
checks company membership, connection-management authority, and the selected
credential's human audience before opening the credential. The response contains
only safe account labels and bounded status messages. The provider profile reads
have a 15-second headers/body deadline and no redirects. Each runs separately from
the account/grants reads, so profile loading or failure cannot block account
maintenance. The UI reuses an observation for five minutes, scoped to the company,
connection, grant, and grant update time. Reconnect requires a new observation.

Company-scoped `/api/companies/:companyId/ai-connections` operations provide list,
API-key creation/reconnect, personal defaults, completed login references, and
active-run attribution. The list includes `canManageConnections`, evaluated by
the same server permission check as creation, including custom
`tools:manage_connections` grants. Existing Connections operations handle naming,
access, and revocation. Mutation authorization is enforced server-side. OpenAPI documents the new board-only
operations. Agent-originated configuration and environment tests resolve the
authenticated request’s responsible user; an agent ID is never a personal-account
owner. A missing responsible identity blocks personal-default resolution.

Subscription login attempts retain their company, owner, method, access intent,
and reconnect target in the existing durable authentication session. Duplicate
completion returns the same connection/grant. Abandoned or expired attempts cannot
save a healthy connection. Reconnect preserves the connection ID, bindings,
customized name, and access settings. A completed connection remains even if
subsequent agent creation fails or is cancelled.

Account adoption during Save and the agent runtime test use the selected agent
environment, or the instance default when no override is set. An unavailable
remote environment blocks validation rather than probing the server host. The
runtime test accepts the form’s prospective adapter selection before it is saved.
For a saved-agent test, omitting `environmentId` uses the agent’s saved override.
Sending `environmentId: null` tests a change back to the instance default.

Saved-agent lifecycle verification checks managed account access before it
allocates a test execution environment. Missing defaults, revoked accounts, and
incompatible selections fail without creating a sandbox. The managed probe
checks account access again after allocation so changes during setup still apply.

## On-demand usage limits

The AI account detail has **Check usage**. It reads the selected account only
when requested; opening the account, listing connections, and starting either
runner do not invoke this probe. There is no scheduling, provider selection,
quota enforcement, credit purchase, or automatic retry attached to it.

`aiConnectionService(db).probeUsage(companyId, userId, connectionId, grantId?)`
is the common server operation for legacy and native runner connections.
`GET /api/companies/:companyId/ai-connections/:connectionId/usage?grantId=...`
exposes it to board users. The UI client calls `aiConnectionsApi.probeUsage`.
The optional grant ID must belong to this connection; omit it only when exactly
one authorized grant exists. The company membership, personal owner/shared human
audience, connection lifecycle, and credential ownership checks run before any
provider request. Agent API keys cannot call this board endpoint. Internal
execution callers must also use the normal runner connection selection checks
for agent installation and responsible-user authority before using its result.

The returned `AiConnectionUsage` contains a timestamp and probe status (`ok`,
`unsupported`, `unavailable`, or `error`), provider/source, every reported limit
window, model/feature scope, exact window duration when known, reset time,
utilization/remaining percentage, absolute allowance when reported, and overage
settings/balance. The list summary advertises `usageProbeSupported`.
`limitReached` describes that window; `allowed` preserves explicit provider
admission for its limit group. A model-specific exhausted window must not be
treated as an account-wide denial. Codex workspace spend controls are also
returned when present. Percentages remain provider percentages: 0.5 means 0.5%,
99.99 stays below exhaustion, and values above 100 remain visible.

Capability means the provider has a probe implementation, not that every token
has permission to read it. Claude `setup-token` credentials characterized in
this repo request only `user:inference`; the provider can require `user:profile`
for [usage access](https://github.com/anthropics/claude-code/issues/13724).
A 403 returns `permission_denied` with no limits, distinct from expired
authentication or exhausted capacity. Minting another inference-only token
does not establish usage access. This probe cannot add scopes to a stored token.

| Connection | Read-only source | Observations |
| --- | --- | --- |
| Codex subscription | `GET https://chatgpt.com/backend-api/wham/usage` with stored access token and account ID | Primary/secondary windows, additional feature/model limits, provider admission, workspace spend control, credit balance |
| Claude subscription | `GET https://api.anthropic.com/api/oauth/usage`, with stored OAuth token and `anthropic-beta: oauth-2025-04-20` | Legacy and structured session/weekly/scoped windows, monthly extra usage, structured spend when legacy extra usage is absent |
| Grok subscription | `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits`, with stored token and `x-xai-token-auth: xai-grok-cli` | Included-plan utilization/period when reported, separately reported on-demand allowance and prepaid balance in USD cents |
| OpenRouter API key | `GET https://openrouter.ai/api/v1/key` | Key credit cap, reset cadence, free-model daily request cap when returned |
| Boundless API key | `GET https://api.inference.boundless.network/v1/credits` (or EU origin) | Team credit balance/spend and per-key budget cap when returned |
| Other API-key methods | No supported single-key allowance endpoint | Explicit `unsupported`; no provider or secret read |

These subscription sources are provider-client endpoints, not a promise of a
stable public API. Codex's current endpoint/shape is grounded in the official
[backend client](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client.rs)
and [response models](https://github.com/openai/codex/blob/main/codex-rs/codex-backend-openapi-models/src/models/rate_limit_status_payload.rs).
Claude uses the same OAuth endpoint as the existing adapter probe; official
[usage documentation](https://code.claude.com/docs/en/costs) describes plan windows,
extra usage, and usage-check rate limiting. Grok's endpoint, optional fields, and
USD-cent units follow its official
[billing implementation](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/extensions/billing.rs).
It prefers `creditUsagePercent` and `currentPeriod`, with `used`/`monthlyLimit`
as the legacy included-allowance fallback. The official
[Grok commands](https://docs.x.ai/build/modes-and-commands) describe its usage screen.
OpenRouter documents its
[key limits endpoint](https://openrouter.ai/docs/api/reference/limits).

Unknown values are `null`, never assumed zero. A present Grok `Cent` message `{}`
means zero under its documented proto3 encoding; an absent message or omitted
included-usage percentage remains unknown. Claude's `is_active` dashboard flag
does not establish whether requests are allowed. Named Claude limit groups keep
their own identities and scopes, including `session` and `weekly_all` groups.
They do not replace the legacy account-wide windows. An enabled extra-usage switch or remaining
spend allowance does not establish a funded usable balance; overage `available`
stays unknown unless the provider confirms it or reports it disabled/exhausted.
An unlimited OpenRouter key does not establish account balance. A Grok reset
timestamp alone does not establish weekly/monthly cadence. API rate limiting
of the *probe* is an error, not an exhausted subscription. Malformed/empty
responses and network failures return no fresh limits. Responses are `no-store`,
bounded to 256 KiB and 15 seconds, use fixed endpoints with redirects disabled,
and contain neither credentials nor raw provider errors. Expired credentials
report `authentication_required`; the probe does not exchange refresh tokens
or change connection health.

The Costs dashboard uses the company quota endpoint. It reads each authorized
managed subscription separately, retaining the last successful observation on
transient errors. For managed Codex accounts, a 401 can trigger one persisted
OAuth refresh; it defers while potentially competing OpenAI work is active.
Refresh takes the company secret-mutation lock before database row locks and
requires those row locks immediately, before exchanging a single-use token.
Reconnect and runtime credential write-back follow the same lock order.
Credential resolution checks its version after any database wait and reloads a
rotated value before giving it to a new run. Unknown utilization has no progress
bar, but any provider-reported reset time remains visible.

Verification:

```sh
pnpm exec vitest run server/src/services/ai-connection-usage.test.ts server/src/__tests__/ai-connections.test.ts ui/src/components/ai-connections/AiConnectionUsagePanel.test.tsx server/src/__tests__/openapi-routes.test.ts
pnpm check:token-gates
```

Fixtures prove normalization, credential isolation and manual UI behavior. Live
provider/account entitlement qualification is separate; provider-side omissions
remain unknown and must not be used downstream as proof of available capacity.
On 2026-10-02, a real local Codex access token was saved to an encrypted,
disposable test connection. The actual connection usage HTTP route returned 200
with `status: ok`, a weekly window at 100% used, its reset time, denied included
usage, and available overage credits. The same stored connection passed selection
checks for both `codex_local` and `paperclip_runner` with the native Codex provider.
This verifies the connection API/vault/provider path and both selection paths;
it does not claim a live runner turn or browser acceptance test. The disposable
database and vault home were removed after verification.
After the operator signed in again on 2026-10-02, real Claude Keychain and Grok
file credentials were saved to encrypted disposable connections. Both the
provider requests and actual connection usage HTTP route returned 200 with
`status: ok`. Selection checks passed for `claude_local`, native Claude,
ACP Claude, `grok_local`, and ACP Grok through `paperclip_runner`.
Claude returned session and weekly usage at 0%, a scoped weekly window, and
enabled extra usage. Grok returned a weekly period and zero on-demand allowance
and prepaid balance, but omitted included-plan usage; it remains unknown rather
than being reported as 0% or available capacity. The live shapes prompted
regressions for Claude structured limits/spend and Grok legacy usage, monetary
units, absent percentages, and proto3 zero messages. The disposable database
and encrypted vault were removed. These checks started no provider turn and
exchanged no refresh tokens.

## Runtime isolation

Provider authentication failures, including `acpx_auth_required`, adapter login
requirements, and expired/invalidated refresh tokens, create an AI connection
card as the failed run is finalized. The card names the provider and uses the
same inline connection/reconnect controls as missing-account setup. Pending
cards are deduplicated. Creating a repair card persists a blocked run classification
that suppresses immediate and periodic generic retries until the responsible user
repairs the connection. Unsupported providers and failures that could not create
a card retain their existing recovery path. Typed provider authentication failures
and the runtime's `provider_invalid_credentials` code enter this same repair path.
Managed repair follows the run's recorded account attribution, including proxy
accounts whose driver reports an upstream provider. Unmanaged adoption requires
a compatible provider. Tool permission errors and provider quota failures do not
request model authentication.

An exhausted provider allowance with typed `quota_exhausted` evidence and no
reported reset asks the user to review billing and usage, then retry. It does
not create an estimated cooldown or an automatic provider retry. The task links
to Apps to review the connected AI account. Rate limits without a reset retain
their default cooldown; allowance limits with a reported reset retain their
scheduled retry. Older untyped quota failures retain their existing recovery.

Pre-dispatch `configuration_incomplete` failures also show this card when every
missing binding is a personal `user_secret_ref` for the same compatible AI
provider. This includes a teammate who has no value for an onboarding
`ANTHROPIC_API_KEY` definition. The card asks that person to connect their own
account. It does not use another teammate's secret. Mixed gaps, company secrets,
and unrelated tool credentials keep the existing operator recovery path.
After explicit, validated adoption, the durable delivery reopens only the
blocked task whose latest failure and active configuration recovery still match
the card. A newer failure, reassignment, manual hold, or restricted external chat
does not resume through an old card.

Codex CLI authentication failures are classified from protocol error events and
process diagnostics. Command output and agent messages may quote application
errors such as "expired refresh token" during a source review; those quotes do
not invalidate the selected AI connection. A non-authentication provider failure
keeps its original message and does not request sign-in again on that basis.

An attributed managed credential is marked as needing reauthorization only if
its stored generation still matches the failed run. Late failures cannot
invalidate a refreshed or reconnected credential. Repair preserves the selected
account and its permissions when the same sign-in method is selected. The card
also lets the user switch between API key and subscription authentication for
providers that support both. Switching creates a separate account, then selects
it as the user's provider default or validates and updates the agent's explicit
account binding. The original account is retained. Accepting the card resumes with a fresh session
through the existing durable continuation delivery.

For compatible legacy agents, the card offers the responsible person's provider
connection without changing authentication automatically. After connecting,
**Use connection and continue** checks agent-update permissions and validates in
the agent's execution environment before committing the agent binding, connection
install, audit, and card completion in one transaction. A failed validation or
completion leaves the request pending and the old agent configuration and access
intact. Unsupported harness/provider routes are not guessed.

Codex ACP terminal failures with category `limit` and explicit usage-exhaustion
wording enter provider-quota recovery. A supported reset clock uses the existing
Codex parser; when none is available, recovery uses its existing quota backoff.
Context, turn, rate, storage-capacity and configured-budget limits retain their
existing handling. The adapter inspects bounded provider text only in memory
and retains recovery labels and a parsed timestamp, without copying the text to
run results or logs. A historical generic terminal-limit message alone does not
establish quota exhaustion.

`prepareManagedAiRuntime` is shared by runs, environment tests, and adoption.
Test and Save mark the tested account as needing attention when its provider
hello test rejects authentication or its API-key check returns 401 or 403.
Network, quota, runtime, and environment failures
do not change credential health. The same generation check protects a newer
reconnect from a late test result. Claude ACP's typed `access` failure is its
provider `auth_required` signal and enters the existing sign-in recovery path,
including when only the generic terminal-access fallback message is available.
Claude ACP validates working directories on the selected execution target. A
sandbox directory does not need to exist on the Paperclip server. When the agent
has no configured directory, the test uses the remote target's working directory.
It checks responsible identity, membership, compatibility, connection health,
human audience and agent installation before reading credentials.
Missing credentials produce an actionable configuration failure; responsible-user
task runs use the existing connection-request interaction, marked `purpose: ai`.
A runtime-auth request cannot satisfy, reuse, or supersede a tool request for
the same provider. AI-only methods are excluded from agent tool discovery.

Each invocation receives a private authentication home and only the selected
grant's credentials. Inherited credential variables are cleared. Conflicting
project authentication and provider-routing overrides are rejected. Managed
failure cannot reactivate host or legacy credentials.

A subscription invocation takes no lease or account mutex. Runs and manual
account tests using one grant can start at the same time. Ordinary credential
reads take no company file lock or grant/secret write locks. Pending cleanup
belongs to its original runtime and does not block another invocation. At cleanup,
each invocation re-reads the credential stored at that moment under a row
lock on the grant, then compares it against its own refreshed copy using the
provider's own freshness field: Codex compares `last_refresh` and bounds it
against the host clock; Grok compares `expires_at`. The newer credential
persists; a tie or an unparseable freshness value keeps the stored
credential, so a spent single-use refresh token never overwrites a good one.
Refreshes are merged only into the originating active grant, with a
revocation check. Temporary homes are removed on normal completion or
failure.

A fresh task execution cannot enter subscription contention. The freshest-write
rule above resolves the conflict instead. A run that already entered this wait
keeps a durable scheduled retry, checked every 60–120 seconds. The task shows
“Waiting for AI subscription”. It does not request a reconnect, and it does not
consume its provider-failure retry allowance.
Each attempt rechecks task eligibility, ownership, budget, and current credential
access. Revocation and other configuration failures still require user action.
Authorized comment wakes that started as non-assignee runs can resume without
claiming the assignee’s execution lock. Admission records this authority while
holding the task and run locks. A reassignment during preflight cannot grant it.
Assignee retries must still own that lock.
Already-started native sessions retain their existing same-run recovery path;
they must not be replaced by a fresh execution with a pre-provider receipt.

Session reuse includes grant identity, responsible user, and credential
generation. A changed identity starts a fresh provider session. Native Codex
(`paperclip_runner`) honors the configured warm lifecycle. It copies refreshed
credentials back to the current invocation before deleting that invocation's
private home. The session-owned credential stays private until idle timeout or
explicit closure. Each follow-up rechecks current authorization and account
identity before reusing the session; changing identity retires the previous owner.
Other managed harnesses retain per-turn cleanup. A suspended native execution
whose credential identity changed must restart as a new execution.

New SSH environments use the agent's configured AI account, including
subscriptions. Account selection and
authorization remain in Paperclip. The remote computer supplies the harness
executable and workspace. In this mode, the SSH user's provider login is not a
fallback, and Paperclip does not replace that user's saved credentials. A
missing or unavailable agent account prevents execution and provider probes.

The **Use authentication configured on the remote machine** option under
**Advanced** selects the remote user's provider login instead. New environments
save `useHostAuth: false`; enabling it saves `true`, skips the agent's managed AI
credential projection, and uses the preconfigured home for native Runner.
Existing environments without the field default to the remote machine's
configured authentication and display the option as enabled when edited. No
migration rewrites existing SSH records. Changing an explicit authentication source invalidates the saved
SSH provider session identity for future runs; already admitted native recovery
retains its original home contract. Fresh native Runner launch uses the effective
SSH authentication choice. Native Codex Test uses that remote user's login in
preconfigured mode, without reading or staging controller credentials. Remote
home discovery uses the SSH shell, including on machines without `getent`.
Native preconfigured homes support Codex and ACPX Claude with `approve-all`.
Other native providers, and Claude with stricter permissions, retain their
supported isolated home mode on SSH. Explicitly unsupported preconfigured
provider configurations outside this SSH compatibility choice still fail.

Codex CLI host-auth runs also receive the current Paperclip MCP configuration
and authorized skills. Paperclip merges its managed block into the remote
user's configuration and preserves other settings and manually installed skills.
The native remote home retains authentication and conversation files; they are
not uploaded from or copied back to the controller. This mode shares the remote
user's configuration. Use separate SSH users when independent configuration is
required. Run-specific skill files are removed at teardown, and the next run
replaces or removes the managed skill links. Host-auth runtime files use private
SSH staging, with cleanup registered before upload so partial uploads are removed.
When company tracing is enabled with a selected remote Codex profile, the overlay
reads that profile from the remote home and preserves its other settings. Missing
or linked profile files disable export for that run; execution continues.

Managed SSH runs stage the selected account into a randomly allocated directory
with owner-only access and set the harness's home/configuration paths there.
Credential-bearing launch commands travel through SSH stdin instead of SSH
process arguments. The existing account-specific refresh merge runs before
per-turn directories are removed, including after provider or setup failure.
Environment tests use the selected account and remove their temporary homes
after probing. Managed Codex probes copy refreshed credentials to that account's
local home before cleanup, even when the provider request fails. Managed Codex
ACP runs also copy back subscription refreshes when the controller has an API
key; the selected run's authentication decides whether copyback is needed. The merge rejects
credentials from another account. Routed accounts can omit `auth.json`; the SSH
reader reports confirmed file absence as `ENOENT`, which needs no copyback.
Connection and file-read failures still fail the probe. A disconnected target can prevent remote cleanup; the run reports
the resulting failure rather than silently selecting another account.

Claude and Codex CLI runs in an in-place SSH workspace keep conversation files
(and Codex's native SQLite indexes) in a private remote home scoped to the company, agent, AI account,
and conversation. The home path stays stable across turns and token refreshes.
Each turn installs the current managed files, copies refreshed authentication
back, and removes everything except conversation state, including on provider
failure. Credentials and managed MCP configuration do not remain there between
turns. Switching accounts selects a different home and starts a new conversation.
The cache lives below the environment's remote workspace root. Removing that
root also removes the retained conversation state.
Older SSH host-auth sessions keep their existing remote home. A managed SSH
session saved before conversation retention has no retained state reference and
starts a fresh conversation instead of reusing an unavailable thread. This reset
is recorded as `claude_ssh_session_state_unavailable` or
`codex_ssh_session_state_unavailable`; existing saved files remain. Claude retains
only its `projects` transcript directory, removing credentials and configuration
after every turn. Saved CLI sessions preserve normalized remote identity and
account-scoped conversation references across server persistence.

ACP SSH sessions use the existing remote process bridge and session reuse
lifecycle. Both provider adapters admit managed SSH through their public
execution entry points. SSH ACP needs
an agent-managed account and a copied workspace. Host authentication, in-place
SSH workspaces, and local filesystem/network confinement require the CLI engine.
The SSH prerequisite check retains only the controller's `PATH` to resolve the
local SSH client; it excludes controller credentials. The ACP server command
must be installed on the remote machine and is started there by the process bridge.
A compatible session can retain its private remote home; workspace
sync and credential refresh run at turn teardown, and the session disposal hook
removes the home on retirement. Workspace identity includes the company, agent,
task and execution fingerprint. The fingerprint normalizes temporary managed-home
paths and credential refreshes against the stable account session identity.
Switching accounts or changing other adapter environment values starts a fresh
conversation. The launch still receives the current credentials. When a Codex
ACP session reuses its staged remote home, credential copyback and logging bind
to the current run's local managed home before the remote environment is applied.
Refreshed credentials cannot recreate a retired run's local home.
Older managed SSH ACP sessions used a different
working-directory identity and start fresh after this change. Native runner
session identities and sandbox staging are unchanged.

After a verified provider resume, plain-text Slack follow-ups send the new
authorized message delta instead of repeating the full task framing. The saved
run and current message identities and bodies must match. Actual brief edits
still arrive; historical Slack task titles are not repeated as new directions.
Attachments, omitted input, questions, approvals, and recovery retain their full
framing. A fresh provider session always receives the complete bootstrap.
Retained sandbox runner binaries are reused only after an exact SHA-256 match
with the controller artifact and the normal capability checks. Run-scoped
credential changes still require provider process rotation.


Warm sandbox execution requires both `reuseLease: true` and
`runnerLifecycleMode: "warm"` on the environment. `runnerIdleTimeoutMs` bounds
idle process retention. Chat tasks without a project reuse a sandbox only within
the same company, environment, task, agent, and runtime configuration. They do
not need an artificial project workspace. Other tasks, other agents, and ad-hoc
connection tests cannot claim that retained sandbox. Daytona verifies a matching
workspace sentinel before accepting either a workspace-scoped or task-scoped lease.

Revocation blocks new invocations and refresh persistence. A running provider
process may already hold credentials. The revoke confirmation lists attributed
active runs and exposes the existing Stop action; it does not promise immediate
provider-side revocation.

### Stop during sandbox preparation

ACPX startup registers cancellation while it materializes the remote auth home
and stages files. Stop requests termination of that run's sandbox. Daytona closes
admission and stops the sandbox before waiting for outstanding setup commands.
The host requires a receipt for the exact company, run, and provider lease before
abandoning the blocked setup RPC. Normal completion still drains work gracefully.

Late setup responses cannot launch the agent. A cancelled sandbox cannot resume
while its old provider requests are still settling; a retry receives an explicit
error instead. If termination cannot be verified, the adapter keeps ownership
until the outstanding operation settles, and Stop is not acknowledged as complete.
Local execution and cancellation of an already-running agent turn are unchanged.

## Legacy adoption

Migration `0273` indexes only explicitly owned personal secrets with a recognized
provider/method and matching agent configuration. It keeps original secret
references and leaves every agent's legacy authentication unchanged. Reconnecting
an indexed account creates a private grant credential instead of rotating the
legacy secret. Subsequent reconnects rotate that private credential. Unknown
ownership and filesystem-only subscriptions remain unresolved. The migration is
repeatable and does not classify unknown credentials as company-shared.

Imported accounts initially need validation. Agent settings show “Existing
authentication — not managed by Connections” until adoption. The adoption
confirmation names the binding and affected agent. Saving runs a provider hello
test in that agent's environment before replacing authentication. After adoption,
the server preserves the managed binding and will not restore legacy fallback.

## Local subscription sign-in

Local installations do not need a sandbox to connect a subscription. Connections,
onboarding, and agent setup share `LocalProviderLoginInstructions` and
`useLocalAiLogin`. Claude, Codex, and Grok start a local provider process behind
the browser sign-in card. Claude accepts the authorization code in that card; Codex
displays its device code there. Grok CLI 2.x opens a sign-in method menu; the
runner chooses "Sign in with Grok" and shows the Cursor-hosted sign-in link,
or the x.ai device code from older CLI releases. The user does not run a shell
command. Each
local runner requires Python 3 for its pseudo-terminal (included in the Docker
image) and the corresponding provider CLI on the Paperclip host. Each
attempt retains a private credential home. The home is never seeded with the
operator's existing login: copying a rotating refresh token would
allow managed runs to invalidate credentials still used by legacy agents or the
operator's terminal. The user completes browser sign-in, then clicks Connect.

Google Antigravity sign-in uses the pinned native ACP runtime installed with
`paperclipai runtime setup antigravity`. Its browser redirect returns to a
loopback listener; no code is pasted into Paperclip. Setup sends only initialize
and authenticate, verifies the Google account email, then saves the credential
through the existing encrypted connection grant. It never imports an existing
Google CLI, browser, Workspace, or Drive credential. Connection readiness waits
for native onboarding and physical login-process retirement. Cancellation and
expiry await retirement before removing the private home. After a server restart,
start a new Google sign-in attempt.

Disconnecting a Google Antigravity account, or removing its connection, deletes
the sign-in that Paperclip saved for it. Paperclip does not revoke the sign-in at
Google. The sign-in uses the OAuth client of Google's own Antigravity runtime, not
a Paperclip client, and Google revocation removes the grant for the whole client.
A revoke would also sign the person out of their own Antigravity app or CLI and
out of every other Paperclip connection for that Google account. The disconnect
says that the sign-in stays valid at Google until the person removes it in their
Google account. Paperclip keeps a saved sign-in that another connection or target
still uses. If the delete fails, the grant keeps its reference, and disconnecting
again retries the delete. A reconnect that saves a new version first is never
deleted. The disconnect also releases work held by that account's usage limits in
the same transaction as the grant revocation.

Antigravity task execution remains pending acceptance. Its managed subscription
path is local and turn-by-turn: native execution retires before refreshed tokens
are verified and saved with generation checks. Remote and warm OAuth execution
are rejected. Browser sign-in success does not qualify a model turn or the native
Runner task lifecycle.

Attempts reuse `adapter_auth_sessions`, binding company, owner, provider, access
intent, reconnect target, and a 30-minute expiry. Validation and completion are
serialized; duplicate completion returns the saved connection. Restart retains
the attempt. Cancellation and expiry remove the attempt home, and the startup/
periodic cleanup sweep retries expired directories. Successful completion persists
credentials to the encrypted grant and removes the temporary login home. Refreshes
subsequently update only that grant. Reconnect preserves IDs and access settings.

Starting an isolated attempt requires normal company-scoped AI-connection creation
permission. Checks, completion, cancellation, and resumption are owner-bound.
Authenticated users cannot import host credentials or use another user’s attempt.
A failed verification creates no healthy connection. Preview-era Codex/Grok managed connections without the
isolated-subscription marker require reconnect before another managed execution;
unmanaged legacy agents retain their existing authentication paths.

## Verification

`server/src/__tests__/ai-connections.test.ts` exercises storage, isolation,
defaults, human audiences, agent access, reconnect races, refresh ownership,
concurrent subscription write-backs, migration replay, and redacted API
failures against a real embedded database. Existing login, adapter, tool, and channel suites cover their
shared integration paths. The onboarding tests cover managed reuse and keeping a
successfully connected account after failed agent creation.

The [Storybook review index](http://localhost:6116/?path=/story/ai-connections-review--review-index)
retains deterministic authentication states and interaction checks. Run
`pnpm build-storybook`, then
`pnpm exec playwright test --config tests/ai-connections-review/playwright.config.ts`.
Also run token gates, repository typecheck, tests, and build before handoff.
Live connect → reuse → run → reconnect verification still requires valid provider
credentials and a supported login/runtime environment; fixtures do not prove it.

For an isolated running test drive, also run:

```sh
AI_CONNECTIONS_TEST_COMPANY_ID=<company-id> pnpm exec playwright test --config tests/ai-connections-app/playwright.config.ts
```

Set `AI_CONNECTIONS_TEST_URL` when the test drive uses a port other than 3100.

These browser checks exercise the production list/detail pages, rejected API-key
validation, cancellation, focus restoration, and adoption without saving agent
changes. They submit an explicitly invalid fixture key and do not prove successful
authentication with a live account.

### Local sign-in checks

Local subscription screens share the same credential check on entry and when the
window regains focus. Waiting screens also poll until sign-in verifies. A successful
check shows the account is signed in; only **Connect** creates or reconnects the grant.
Claude, Codex, and Grok check only their connection-specific login home. The
health response selects whether a self-hosted user may sign in.

Leaving and returning to a local sign-in screen resumes its active attempt. Navigation
does not delete its credential home. **Restart sign-in**
explicitly cancels the old attempt; abandoned attempts expire after 30 minutes.
Completed and expired attempts are cleaned up through the existing lifecycle.

### Disposable live inline-repair test

The normal app test configuration excludes `*.live.spec.ts`. To run the destructive
inline-repair scenario, set `AI_REPAIR_TEST_ALLOW_DESTRUCTIVE=1` and use a separate
loopback `local_trusted` instance. Set `AI_REPAIR_TEST_DISPOSABLE_MARKER` to a fresh
32-character lowercase hexadecimal value. The company, single Codex agent, single
personal OpenAI API connection, and issue must all be named `AI Repair QA <marker>`
(the issue uses that title). Supply their IDs with `AI_CONNECTIONS_TEST_COMPANY_ID`,
`AI_REPAIR_TEST_CONNECTION_ID`, and `AI_REPAIR_TEST_ISSUE_ID`, and the disposable
provider key with `AI_REPAIR_TEST_KEY`. The test verifies these boundaries before
revoking credentials or submitting work. Delete the disposable instance and revoke
its provider key after the test; failed tests may leave a paused task for inspection.

Authenticated public deployments must configure a trusted runtime host (`PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST` or `PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST`) before offering server-host subscription login, matching the local stdio runtime boundary. Health reports this capability so setup can offer a supported environment or API key when local sign-in is unavailable. Private authenticated self-hosted instances support isolated local login without that extra setting. Isolated Claude credential files must be private, owned by the server user, bounded, and free of symlinks.

### Hiring and delegated work

When a managed agent creates or hires another agent without an explicit AI binding
or adapter auth setting, the server inherits its compatible managed connection choice.
Explicit credentials, blank overrides, credential directories, and provider routing
settings for the child provider take precedence. Unrelated provider keys do not
suppress the default. Unmanaged parents keep their existing authentication path. The new agent resolves
the responsible user's account at execution time; it never copies the parent's
credentials or identity. Same-provider hires preserve subscription/API-key choice.
A different provider selects the responsible user's default for that provider.
Native Codex and ACPX/Claude provider selections follow the same compatibility rules.

Hiring may succeed before that personal account exists or while it needs repair,
including hires awaiting board approval. The first assigned task then shows an AI
connection card. First-time setup presents the provider's subscription/API controls
inside the task. The inline form omits the connection name field and names new
accounts from the user's display name, provider, and selected authentication
method (for example, `dotta's Claude API account`). Reconnecting preserves the
existing account name. Connecting installs access for that agent and resumes the pending
work automatically. Explicit incompatible bindings and shared-account permission
denials still fail; hiring never expands a restricted shared account's audience.

Concurrent runs and manual tests do not hold an AI-connection execution lock.
An unfinished or failed cleanup from another runtime cannot cancel a new task
with `ai_connection_busy`. New invocations can request a bounded cleanup retry
without waiting for it. A home-specific cleanup check only joins work for that
same private home. Actual credential updates and durable replacement recovery
retain their atomic storage transactions and generation checks. Historical
scheduled retries still revalidate the account and task eligibility, including
assignee execution-lock ownership at scheduling, promotion, and dispatch.

`server/src/__tests__/agent-hire-ai-connections.test.ts` covers both creation routes,
both providers and methods, approval gates, native provider mapping, shared access
boundaries, and concurrent runs of one subscription for both providers. The opt-in
[`tests/hiring-ai-connections/README.md`](../../tests/hiring-ai-connections/README.md)
describes real browser hiring, subtask, connection, and automatic-resume checks on
local and Daytona environments, plus the production component Storybook checks.

### Managed session compatibility

Resume checks compare the selected account identity with the server-owned
metadata in the saved task session. Read this metadata before decoding the
adapter session: adapter codecs intentionally discard unknown fields. A missing
identity, a different grant or responsible user, or a changed credential generation
requires a fresh session. The metadata is removed before passing session params
to an adapter. Temporary authentication-home paths do not change the configuration
fingerprint. These checks do not relax current connection authorization.

Quota polling has a 20-second response deadline. Once a managed OAuth refresh
starts, it has its own 60-second request lifetime so the replacement token body
can still be read and committed after the dashboard stops waiting. A successful
refreshed observation uses the saved grant/secret revision as its cache identity.
A reconnect during credential resolution defers the poll instead of associating
one account's quota with another revision. Both Costs surfaces retain matching
successful observations on transient failures and clear them on authentication
failure or credential rotation.

Managed runtime token write-back retries a company-lock timeout twice (three
30-second acquisition attempts), so a slow quota exchange does not discard a
different account's replacement tokens. Any remaining write-back error preserves
the private runtime home for retry; cleanup deletes it only after a successful
transaction or an intentional freshness/authorization discard. These retained
homes are recovery evidence, not a background replay queue; persistent database
or lock failures still require operator intervention.

Server-owned quota refresh validates and locks the current grant and secret in
Postgres before exchanging a token. A failed database prerequisite prevents the
exchange. A returned replacement is saved directly into the existing secret
store. The same logical operation keeps it in memory for at most three save
attempts. A lost commit response is reconciled against the current saved value;
reconnect, revocation, secret-version and session-epoch changes win over a delayed
save. Save retries never repeat the OAuth exchange and no new recovery file is
written for this path, in cloud or local deployments.

If all save attempts fail, the request fails. If the server process then exits,
the unsaved replacement is lost. V1 accepts signing in again after the next failed
use; it does not report successful refresh or keep a second credential vault.

Remote Codex Runner tasks retain their private credential until secret writeback
and the lease's credential handoff commit. Provider completion follows that
handoff. Failed exports or database saves leave it pending for the existing
cleanup path, including a replacement web receiver. Its authority still checks
the company, grant, secret, version selector and session epoch.

Existing encrypted records in
`<instance-root>/quota-credential-recovery/<company-id>/` remain readable for
cutover settlement. Do not delete unresolved files or remove the old volume
before inventory and settlement. Legacy replay cannot reactivate a revoked grant
or overwrite a reconnect. Local Google Antigravity retirement still uses its
existing encrypted recovery record and private-home ownership; remote and warm
Google subscription sessions remain unsupported. This local path is not a cloud
fallback. Cloud cutover must settle any observed legacy credential files first.

## Advanced provider routing (2026-10-02)

Use the regular rows on **Connectors** to add OpenRouter, Boundless, You.com Inference Router, Amazon Bedrock,
Google Gemini, a Responses API, Messages API, Chat Completions API, or local
endpoint connection. Each row has its own Connect action and saved accounts.
The catalog tags these entries `model-provider`; no category UI is shown.
Responses-compatible gateways such as Emissary use the Responses API row.
The native subscription/API-key onboarding remains the default. Provider choices
show the existing local brand artwork and reuse the existing access step. Custom
URLs, protocol, AWS region, and credential fields appear only after choosing the
corresponding connector. New connections default to everyone in the organization
and all agents when the actor has permission; the existing Advanced disclosure
contains the controls to narrow access, without a separate Access step. New-agent setup also offers the connection picker in its persistent
**Advanced / Custom Gateway** tile.

At **Agents → [agent] → Harness / Runtime**, **Connection** is a dropdown of
compatible saved connections, including explicit personal accounts. The existing
model picker uses that connection’s optional model IDs and accepts manual IDs.
Changing connections preserves the model for explicit review. URLs and
credentials belong to the connection; the model belongs to the agent.

| Harness | Implemented managed routes |
| --- | --- |
| Codex legacy and Codex New Runner (app-server) | OpenRouter, Boundless, You.com, custom/local OpenAI Responses endpoints |
| Claude legacy and Claude New Runner (ACPX) | OpenRouter, Boundless, You.com, custom/local Anthropic Messages; Bedrock API key |
| OpenCode legacy and New Runner | OpenRouter, Boundless, You.com, custom/local Chat Completions |
| Pi legacy and New Runner | OpenRouter; native OpenAI, Anthropic, and Google API keys with a matching `provider/model` |
| Hermes local | OpenRouter, Boundless, You.com, custom/local Chat Completions |
| Gemini CLI, Grok | Their native API connections; custom routes are not advertised |

Migration `0306` adds Google to both account-default provider constraints. Local
Gemini connections seed the API-key auth choice in their disposable home before
environment probes and task execution. The settings file contains no credential.

OpenClaw Gateway, Hermes Gateway, Claude Managed, AWS AgentCore, Process, HTTP,
and legacy `acpx_local` are excluded: external agents retain their own model
configuration, and `acpx_local` is retired. Cursor/Copilot custom routing, Pi custom gateways and Bedrock,
Vertex, ambient AWS identity, arbitrary authentication headers, and automatic
catalog discovery for custom gateways are not part of this implementation.

For [You.com Inference Router](https://you.com/docs/guides/inference-router/quickstart),
select **You.com Inference Router** and enter a [You.com API key](https://you.com/platform).
Paperclip verifies the key with `GET https://api.you.com/v1/models` and saves up to
200 model IDs and display names with that connection. Reconnect to refresh the
list if the account's access changes. Select a model on the agent and test it
in the execution environment. Codex uses Responses, Claude uses Messages, and
OpenCode and Hermes use Chat Completions. For plugin-backed Runner environments,
select OpenCode. These environments cannot pass routed credentials to Codex or
Claude Code. The separate **You.com** MCP connector
provides web tools and does not grant inference access.

OpenRouter connections without an explicit model list automatically load its public
[model catalog](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties),
ordered with `sort=most-popular`. New-agent setup and agent settings share this
discovery path, preserve the provider's ordering, and adapt model IDs to the selected
harness. Explicit connection model lists take precedence. Catalog discovery sends
no credentials; a failed request offers refresh and manual model entry.

`config.ai.routing` stores only kind, protocol, URL, auth method, region, and
optional model IDs/labels. The vault stores provider API keys, including Bedrock API keys.
Fixed bindings contain only connection/grant identity. The server checks actual
connection metadata, company, owner/audience, installation, status, and protocol
before resolving secrets. Advanced connections cannot silently become native
personal defaults. Reconnect replaces credentials and preserves destination;
changing destination requires a separate connection. Credentials are never
submitted to a new URL as part of reconnect.

Native OpenCode custom gateways keep the reusable key in the runner process.
The harness configuration contains a session-scoped loopback capability, limited
to the configured model's Chat Completions endpoint. Streaming and provider error
status are preserved; redirects are rejected. Closing or failing the harness
revokes the capability and aborts outstanding requests. Upstream requests use
session-local Node HTTP/HTTPS agents with the runtime's HTTP_PROXY, HTTPS_PROXY,
ALL_PROXY fallback, NO_PROXY bypasses, and SSL_CERT_FILE/SSL_CERT_DIR trust. The
harness bypasses outgoing proxies for loopback broker/MCP calls. This bounds key exposure
from shell tools reading the configuration; it is not an OS isolation boundary
against a process debugger running as the runner user.

Only fixed official provider endpoints receive control-plane key checks. Custom
endpoints and Bedrock are exercised by the selected harness in the selected
execution environment, through **Run test**. Saving a custom connection records
configuration; it is not proof that the model can respond. HTTPS is required for
remote gateway URLs; local endpoints may use HTTP for loopback and literal
private-network IP addresses (RFC 1918 LAN and IPv6 ULA, excluding CGNAT,
link-local, and cloud metadata addresses such as `169.254.0.0/16`,
`100.100.100.200`, `fe80::/10`, and `fd00:ec2::254`). Local addresses refer to
the agent’s execution environment, including when it is a sandbox. URLs cannot
contain user credentials, query parameters, or fragments.

Managed Grok uses a disposable runtime home. Paperclip does not retain or restore
Grok transcript files into host temporary directories: private file modes do not
isolate agents running as the same OS user. Archives from earlier development
builds are ignored. Provider session metadata still saves normally. If the selected
session has no history in its current execution environment, Grok starts a fresh
session with the Paperclip task handoff rather than attempting remote subscription
recovery. Transcript continuation requires an isolated provider history solution
and is not qualified by this change.

Runtime projection clears alternate provider credentials and routing overrides,
uses disposable homes, and never falls back to host authentication. Codex probes
retain the selected provider home. The new runner copies only the validated
Paperclip provider stanza into its isolated Codex home, preserves its own tool
and sandbox policy, and disables shell snapshots. TypeScript and Rust launch
boundaries explicitly allow only the corresponding provider credential and
routing fields. Keys remain outside model-issued command environments on the
new Codex runner. Hermes custom endpoints use an isolated `config.yaml` with an
environment reference for the key.

Primary configuration references consulted:
[Codex custom providers](https://developers.openai.com/codex/config-advanced/),
[OpenRouter Codex](https://openrouter.ai/docs/cookbook/coding-agents/codex-cli),
[OpenRouter Claude](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration),
[Claude gateways](https://code.claude.com/docs/en/llm-gateway),
[Claude Bedrock](https://code.claude.com/docs/en/amazon-bedrock),
[OpenCode providers](https://opencode.ai/docs/providers/), and
[Hermes providers](https://hermes-agent.nousresearch.com/docs/integrations/providers).

Validation includes negative company/owner/revocation/protocol checks, no-auth
vault behavior, immutable reconnect destinations, credential projection, Codex
probe isolation, and new-runner home/environment boundaries. The isolated local
test-drive exercised live OpenRouter requests using the Codex and Claude CLI
probes, then completed real tasks using Codex, Claude, and OpenCode New Runner.
The app walkthrough verified connection selection, saving, and completed tasks.
A follow-up Codex/OpenRouter acceptance test ran a shell calculation, completed
the task, then resumed from a new user message and completed a second shell
calculation with the prior context. Reconnect coverage round-trips routing
through PostgreSQL JSONB and verifies that credential rotation retains identity
and agent access.
General AWS access keys are not accepted or forwarded to Claude; use a Bedrock
API key. Support for AWS roles requires a credential broker before it can ship.
The initial OpenCode tool-use check was denied terminal access. The native driver
now includes the assigned workspace and its canonical path in the allowed
directories while preserving the configured tool policy. Subsequent local
qualification verified tool use and follow-up on the affected OpenCode route.
Live Bedrock verification subsequently passed with a short-lived Bedrock API key,
region `us-east-1`, and `us.anthropic.claude-sonnet-4-6`. The saved connection
passed **Run test**. Claude legacy and Claude New Runner each ran a terminal
calculation, completed the task, and ran a context-dependent follow-up. Actual
tool output was verified for all four successful runs. Private gateways still
have deterministic mapping and validation coverage but need live verification
in the target deployment. Short-lived Bedrock keys must be rotated before expiry.

The repeatable provider connection campaign is documented in
[`tests/runner-e2e/PROVIDER-CONNECTIONS.md`](../../tests/runner-e2e/PROVIDER-CONNECTIONS.md).
It preserves actual tool outputs, downloaded artifacts, completion and follow-up
receipts, source provenance, cleanup, and provider failures. The retained local
qualification has 43 passing API/gateway cells out of 46; staging and all
subscription combinations remain unqualified. Gemini CLI 0.58.0 has an upstream
ACP new-file error conversion defect. The provider-free filesystem probe exposes
that defect without modifying the installed CLI. Provider overloads and one
follow-up timeout also remain live qualification limits.

### Gateway completion compatibility

Provider-facing `paperclip_finish` accepts an omitted or `null` continuation for
`done`, `completed`, and `needs_review`. This supports gateways that require all
declared tool properties to be present. Normalization removes only `null`;
non-yielding tool calls still reject a continuation object, and `yielded` still
requires a complete `response_wake` object.

Task-card account repair uses the provider reconnect form for routed accounts,
retaining the saved endpoint, protocol, model aliases, and connection identity.

## Subscription cost reporting

The Costs page shows metered API spend beside the **current monthly subscription
commitment**. API dollars and both token totals follow the selected date range;
monthly subscription fees do not. Tokens measure Paperclip work only, while a
subscription fee covers the entire provider account, including other usage.
Recorded subscription overages remain separate from the recurring fee.

Agent, user, project, and model cost rows use a right-aligned amount with any
estimate badge underneath. Each badge reflects that row's own ledger events in
the selected date range.

Discovery uses the managed AI connection actually selected for a run, or the
connected accounts visible to the user viewing Costs. An administrator cannot
probe another user's private credentials. OpenAI identity combines workspace and
seat claims from the exact bearer token accepted by its usage endpoint, with
the selected workspace checked against those claims. An editable ID token cannot
establish identity or grant price-edit access. Claude's OAuth profile combines
organization and account identity when the token allows profile access. Identity
keys are company-scoped hashes; reporting never exposes tokens, raw provider IDs,
or credential hashes. Multiple agents and connections sharing a known paid seat
count once. Distinct seats remain separate even in the same workspace. Before
provider verification, each connection grant has its own unconfirmed record;
local claims alone cannot combine another user's account or billing editors.

Supported exact plan identifiers with a stable account identity map to dated, USD, before-tax web list prices
in `packages/shared/src/subscriptions.ts`. The UI labels these **Estimated** (or
**Partially estimated** when combined with user-supplied prices). A generic
OpenAI Pro, Claude Max, team, or enterprise entitlement does not reliably
identify the price: it stays **Price unknown** until its owner enters an amount.
Annual prices are divided by 12 using exact decimal arithmetic. Supported
currencies are totaled separately; Paperclip does not estimate exchange rates.

Use **Subscriptions → View details → Edit price** to record the amount paid,
billing cadence, and tracking status. Personal prices are editable by their
owner; shared prices require AI-connection management permission. When the same
seat is connected both personally and shared, both its personal owners and
company connection managers can edit the single fee, regardless of discovery
order. These billing permissions survive disconnecting a connection; they do
not grant access to its credentials. Viewers cannot
edit. Updates append an immutable price revision and reject stale concurrent
edits. Ending or excluding tracking does not cancel the provider subscription.
Disconnecting a connection also does not prove that billing stopped, so the fee
continues until explicitly ended or excluded.

Claude setup tokens can lack profile permission. Grok plan observations currently
do not supply a verified billing identity. Such connections retain an unconfirmed
identity and may need manual linking after a credential change. An unconfirmed
identity requires a user-supplied price before contributing a monthly fee, so
credential rotations cannot multiply automatic list-price estimates. **Link accounts**
combines usage and keeps the selected account's price; it is restricted to accounts
the caller can edit and should only join the same subscription or paid seat.
Provider observations never overwrite a user-supplied price. Conflicting manual
prices prevent automatic linking rather than silently choosing one.

Monthly totals and account details include only accounts the viewer may see:
personal billing owners, company managers of shared fees, and the authorized
audience of active shared grants. Revoking a grant removes its audience's access
to the fee. Cost-read permission alone does not reveal
another member's personal plan, price, owner, or account-linked activity. Billing
editors retain visibility after disconnection so they can end tracking. Aggregate
API and subscription run-token totals remain company-wide, as in existing cost
reports; hidden private accounts are not mislabeled as missing attribution.
Fixed-price, credit-billed, and unknown usage remain in the inference ledger.
They are reported separately from API and subscription tokens as other or unknown
billing types; the API retains the `unknown` field name for this combined total.

Provider lookups run in the background, with a six-hour attempt cache shared by
server replicas, at most four active provider lookups per process, a 15-second
request deadline, and a 256 KiB response limit. Failed checks preserve the last
observed plan and price. The report reads the database only and loads just the
current price for each account; earlier revisions remain stored for auditing.
Accepted discovery requests wait for provider capacity instead of skipping accounts.
At most twenty discovery requests run per process; additional requests receive
HTTP 429 and can be retried using **Retry account check**.
Failed background UI reloads retain the last loaded values and show a short
status message. Failed discovery offers **Retry account check**.

Each new managed subscription run snapshots its subscription ID. Its cost receipt
inherits that server-derived ID, outside the immutable monetary receipt hash.
Switching accounts cannot move an earlier run to the new subscription. Linking
duplicates resolves historical IDs in reports without rewriting receipts.
Legacy and unmanaged subscription usage still contributes to the subscription
token total but is not retroactively assigned to a guessed account. Subscription
estimates never create finance events, change the inference ledger's dollar
amounts, or consume agent budgets.

The company-scoped API is documented in OpenAPI:

- `GET /api/companies/:companyId/costs/subscriptions`: current fees and usage for
  `from`/`to` (inclusive, matching existing cost reports), or `period=all`.
- `POST /api/companies/:companyId/costs/subscriptions/refresh`: request background
  discovery for the caller's authorized connections; returns `202` immediately.
- `PATCH /api/companies/:companyId/costs/subscriptions/:subscriptionId`: save a
  price with `expectedRevision`, plan, nullable `amountCents`, currency, cadence,
  and tracking status.
- `POST /api/companies/:companyId/costs/subscriptions/:subscriptionId/link`: link
  a duplicate using `targetId`, `expectedRevision`, and `targetRevision`.

Storybook **Costs / Subscriptions** renders the production Costs page with
interactive fixtures for normal estimates, unknown prices, provider failures,
and mobile layouts. Its edits affect fixture data only. Focused verification:

```sh
pnpm exec vitest run server/src/__tests__/subscriptions.test.ts \
  server/src/__tests__/subscription-routes.test.ts \
  ui/src/components/SubscriptionCostCard.test.tsx ui/src/pages/Costs.test.tsx
pnpm check:token-gates
pnpm storybook
```

These tests include real PostgreSQL persistence, migration replay, concurrent
updates, account changes, duplicate identity resolution, ownership, monetary
receipt replay, unknown prices, and failed provider observations. Provider payloads
are fixtures; live provider access still depends on the deployment's credentials
and scopes.

### Login completion ownership

The internal connection save service takes an internal auth-session row ID for
every login flow. The setup-token owner resolves its public session ID within
the company, user, and adapter scope before calling save. Local and device
logins already use internal IDs. Provider names do not select the ID column.

A login flow can supply a completion callback that runs inside the connection
save transaction, after the session binding is written. Setup-token completion
uses its existing conditional transition to `stored`; a rejected transition
rolls back the credentials and connection binding. Already-bound sessions return
the existing connection without repeating the callback. Local and device login
services continue to own their final states.
