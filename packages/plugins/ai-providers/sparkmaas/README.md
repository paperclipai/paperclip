# SparkMaaS AI provider

This optional Paperclip plugin offers iFlytek Spark-X2.6 and Spark-X2.6-4B
through Chat Completions. It requires a host with the AI provider plugin API.
Run the plugin worker and OpenCode or Hermes in the **same network namespace**.
An isolated container or a remote Runner cannot reach the worker's loopback address.

## Install from a checkout

With Node 24.11+ and the repository dependencies installed, build and test the
plugin from the repository root. The build bundles the checkout's plugin SDK.

```sh
cd packages/plugins/ai-providers/sparkmaas
npm run build
node --test test.mjs
cd ../../../..
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin install "$PWD/packages/plugins/ai-providers/sparkmaas"
```

1. Create a key in [iFlytek MaaS](https://spark-model.xf-yun.com/modelSquare) and store it as a Paperclip company secret.
2. In Plugins, enable SparkMaaS for the company and select the secret for **Spark MaaS API key**.
3. Open Apps, choose SparkMaaS, create the AI connection and grant access to the agents that should use the company key.
4. Select the connection in local OpenCode or Hermes. Choose `spark-x2.6` (default) or `spark-x2.6-4b`.

Existing generic gateway connections keep their settings. Create a new plugin
connection to use this provider. The catalog lists both models before a key
is configured. Preparing a session requires a valid company secret reference.

## Runtime

Each authorized preparation creates a local bearer credential for one model.
The worker forwards only Chat Completions requests to the fixed iFlytek HTTPS
endpoint. It keeps the company key in the worker and streams responses through
without decoding the events. A request can contain up to 16 MiB of JSON.
The endpoint remains available for the run. Host cleanup revokes the lease.
Explicit revocation, a company configuration change or worker shutdown also
closes the endpoint and interrupts outstanding requests.

Thinking defaults to disabled. The plugin sets temperature to 1 and top_p to
0.95. An explicit `max_completion_tokens` takes precedence over `max_tokens`.
If both are absent the plugin uses 8192. The plugin uses the host's standard
OpenCode and Hermes adapters and does not write executable provider files.
