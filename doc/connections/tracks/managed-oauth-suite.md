# Track C: Managed OAuth & Multi-Service Suites

Use this track when:
1. The provider **does not support self-serve DCR/CIMD** and requires a **Paperclip-owned OAuth app** with a fixed callback URL (handled through the Paperclip Cloud managed OAuth broker), **or**
2. The provider is a **multi-service suite** (such as Google Workspace or Microsoft 365) where users expect **one combined connection** with per-service read/write toggles rather than separate OAuth flows per product.

## Reference Implementations

- **Multi-service suite + managed OAuth + service consent picker:** [GOOGLE-WORKSPACE.md](../GOOGLE-WORKSPACE.md), [GOOGLE-WORKSPACE-SERVICE-CONSENT.md](../GOOGLE-WORKSPACE-SERVICE-CONSENT.md), `packages/shared/src/google-workspace-connectors.ts`.
- **Managed OAuth (personal + dedicated-agent grants):** [GITHUB.md](../GITHUB.md).
- **Cloud broker architecture & routes:** `paperclip-cloud/docs/managed-oauth-broker.md`, `paperclip-cloud/docs/google-connector-deploy-bootstrap.md`, `paperclip-cloud/docs/github-connector-deploy-bootstrap.md`.

## Deciding Whether Managed OAuth Is Needed

| Situation | Path |
| --- | --- |
| Provider supports RFC 7591 DCR or CIMD | Do **not** use Paperclip Cloud broker — use instance-local OAuth ([Track A](./remote-mcp.md)). |
| Provider has no DCR, and we want 1-click "Sign in with X" for all Paperclip users | Use **Paperclip Cloud managed OAuth** (`oauthStrategy: "paperclip_cloud_connector"`, `ownershipModes: ["platform_shared", "customer"]` so enterprises can still bring their own OAuth app under Advanced). |
| Provider requires enterprise-tenant-only app registration | Start with `ownershipModes: ["customer"]` and clear `consoleLinks.register` + callback URI guidance; add `platform_shared` only if a multi-tenant Paperclip app is viable and approved. |

## Hard Security Boundary (Plane P2 / Rule D7)

- Managed OAuth lives in **Paperclip Cloud** (`my.paperclip.app/v1/connector/...`), **never** in `id.paperclip.ing` (Paperclip ID is sign-in only).
- Paperclip Cloud handles the fixed provider callback (`https://my.paperclip.app/v1/connector/oauth/<provider>/callback`), exchanges the code, and immediately seals tokens to the originating instance's X25519 public key. Cloud **never** persists plaintext tokens.
- Durable provider tokens always live in the originating Paperclip instance's encrypted vault (`company_secrets` / user-scoped secret) under normal instance governance.

## Multi-Service Suite Design Rules (e.g., Google Workspace, Microsoft 365)

When a provider bundles multiple apps (Mail, Calendar, Drive/OneDrive, Docs, Teams, etc.):

1. **One combined connection, one grant lifecycle:** Give users a single catalog entry (`google-workspace`, `microsoft-365`) with one credential grant, one capability catalog, one policy profile, one audit trail, and one reconnect flow.
2. **Per-service read/write consent picker:**
   - Start with the core v1 services enabled with read + write access (let users disable a service or switch it to read-only before consent).
   - Request **only the scopes required by the selected services**, never a blanket union of every API the vendor offers.
   - Persist validated service selection as non-secret setup intent on the draft (bound to company, connection, actor, grant kind, and subject) so cancelled sign-in or **Finish setup** restores the user's exact selection.
3. **Actual-grant enforcement (never trust requested scopes alone):**
   - Users or tenant admins can decline individual scopes on the provider's consent screen.
   - Persist the provider's actual granted scope subset, cap it against the reviewed allowlist, skip discovery for ungranted services, and recheck granted scopes in the gateway on every call (including after token refresh).
4. **Partial-outage isolation:**
   - Namespace tools cleanly by service (e.g., `mail_*`, `calendar_*`, `drive_*`).
   - If one service is unhealthy during discovery or invocation, disable only that service's actions and surface a clear health message — do not break healthy services. A revoked/expired shared OAuth grant still fails the whole connection cleanly.
5. **Experimental gate during vendor app verification:**
   - While Paperclip's production OAuth app is pending vendor review (e.g., Google verification or Microsoft Publisher Verification), gate the built-in connector behind `experimentalFeatureKey` in its `AppDefinition`.
   - When the flag is off, the Apps gallery hides the built-in connector and the server rejects setup/discovery/execution. Note that `Browse` still uses disabled native entries from `CONNECTABLE_APP_DEFINITIONS` to exclude matching aggregator cards (only the Google-specific case explicitly allows fallback), so verify aggregator fallback visibility explicitly rather than assuming it is automatic.
6. **Avoid duplicating existing standalone connectors:**
   - Check for existing single-service definitions (e.g., `microsoft-teams.json`, `gmail.json`) and decide explicitly during the Connector Brief whether legacy standalone connections stay supported as-is without forced migration.

## Cross-Repo Checklist (`paperclip` + `paperclip-cloud`)

Adding a new managed OAuth provider touches **two repositories** and requires human-owned vendor console credentials:

### Human-Gated Vendor Console Setup (Stop & Escalate Gate)
- [ ] Register the multi-tenant OAuth app in the vendor's developer console (e.g., Microsoft Entra ID, Figma Developer Apps, Google Cloud).
- [ ] Configure the exact production callback URI: `https://my.paperclip.app/v1/connector/oauth/<provider>/callback` (and staging callback URI).
- [ ] Store the client ID and client secret in AWS Secrets Manager (never in git, PRs, or issue comments).
- [ ] Submit for vendor app verification if required for external users.

### `paperclip-cloud` Changes
- [ ] Register the provider & named profile(s) (with exact reviewed scope allowlists) in the Cloud connector broker registry.
- [ ] Wire callback, token exchange, refresh, and provider revocation routes under `/v1/connector/oauth/<provider>/callback` and broker endpoints.
- [ ] Add unit/integration tests covering enrollment, scope allowlist enforcement, sealed-claim expiry, refresh, and revocation.
- [ ] Document deployment bootstrap steps (matching `paperclip-cloud/docs/google-connector-deploy-bootstrap.md`).
- [ ] Deploy the Cloud broker profile **before** enabling the profile or un-gating the connector in `paperclip`.

### `paperclip` Changes
- [ ] Author `AppDefinition` with `oauthStrategy: "paperclip_cloud_connector"`, `connectorProfile`, `ownershipModes: ["platform_shared", "customer"]`, and `experimentalFeatureKey` (if gated).
- [ ] Implement service-consent picker + draft-intent persistence if multi-service.
- [ ] Implement transport layer (Track A remote MCP endpoints or Track B `rest-registry.ts` / dedicated REST tools) with per-call granted-scope verification and prompt-injection screening.
- [ ] Add deterministic tests for both managed (`platform_shared`) and customer-owned (`customer`) OAuth paths, declined/partial scopes, reconnect preserving prior choices, and experimental gate enforcement.
