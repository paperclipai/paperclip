# Deployment-configured native connector yield overrides

Core owns the mechanism for deciding whether a native connector yields new
setup to MCP aggregators on Paperclip Cloud. The deployment owns per-deployment
policy overrides. Do not add a built-in Cloud provider allowlist to Core; change
the deployment's environment configuration when its routing policy changes.

## Resolution order

On a Paperclip Cloud managed instance, `nativeConnectorYieldsToAggregators`
(`packages/shared/src/connector-availability.ts`) evaluates each native
connector in this order:

1. **Deployment override (`PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES`)**:
   - `"native"`: keep new setup on the native connector even if every setup
     path requires a customer-created OAuth app.
   - `"yield"`: yield new setup to MCP aggregators whenever every enabled setup
     path of the connector requires a customer-created OAuth app (ignoring
     `preferNativeSetup`).
2. **Connector definition metadata (`AppDefinition.preferNativeSetup`)**:
   - When `true` on an app definition (for example `packages/shared/src/app-definitions/slack.json`),
     the connector stays on native setup by default unless overridden by the
     deployment.
3. **Fallback rule**:
   - Yield new setup to MCP aggregators when every enabled setup path requires
     the customer to create their own OAuth app (`nativeConnectorRequiresCustomerOAuthApp`).

Existing saved native accounts and chat endpoints always retain their native
row in the Connectors catalog.

## Environment configuration

Managed deployments can set `PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES` to a
JSON object mapping connector slugs to `"native"` or `"yield"`, for example:

```json
{"box": "native", "slack": "yield"}
```

The server parses and caches this setting in
`server/src/services/connection-native-yield.ts` and publishes it as
`cloud.nativeConnectorYieldOverrides` on `/api/health`. Both server-side
connector discovery (`createNativeConnectorYield`) and the Connectors catalog
UI (`ui/src/pages/apps/Browse.tsx`) apply the same map.

- **Unset or blank**: no deployment overrides; connector defaults apply.
- **Invalid JSON, non-object values, invalid slugs or policy values, more than
  128 entries, or a value over 16 KiB**: logs a warning that omits the supplied
  value and falls back to connector defaults.
- **Slugs**: lowercase ASCII letters, digits, and single hyphen separators
  (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`).
- **Non-Cloud instances**: without managed Cloud metadata, this setting is not
  published on `/api/health` and has no effect.

Change the environment value and restart/redeploy the tenant server. The UI
reads the shared health cache; reload the page after rollout to fetch the new
policy. No UI build is needed.

This setting controls catalog and discovery routing for new setup, not an
execution authorization boundary. It does not revoke credentials or disconnect
existing native or aggregator connections.
