# `@paperclipai/plugin-codewire`

Codewire sandbox provider for Paperclip. [Codewire](https://codewire.sh) runs
each sandbox as an isolated cloud environment (VM, gVisor, or confidential) with
fast snapshots, suspend/resume, and network policies. This package lives
alongside boxd, Daytona, E2B, and the other sandbox providers, outside the root
pnpm workspace. It uses the
[`@codewire/sdk`](https://www.npmjs.com/package/@codewire/sdk) package.

## Install from npm

Once published, install the package from the Plugins page by name, or use the
CLI:

```sh
paperclipai plugin install @paperclipai/plugin-codewire
```

## Build and install locally

Requires Node 24.11+, pnpm, and an installed Paperclip checkout.

```sh
cd packages/plugins/sandbox-providers/codewire
pnpm install --ignore-workspace --no-lockfile
pnpm typecheck
pnpm test
pnpm build
```

From the Paperclip checkout, with your instance running:

```sh
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin install /absolute/path/to/paperclip/packages/plugins/sandbox-providers/codewire
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin inspect paperclip.codewire-sandbox-provider
```

## Configure an environment

Configure Codewire under **Instance Settings -> Environments**, not from the
plugin page. Select the `codewire` provider.

- `apiKey`: a Codewire API key. Paperclip saves a pasted key as a company
  secret. `CODEWIRE_API_KEY` on the Paperclip host is an optional fallback when
  the environment has no key.
- `organizationId`: the Codewire organization ID that owns the sandboxes.
  `CODEWIRE_ORGANIZATION_ID` (or `CODEWIRE_ORG_ID`) on the Paperclip host is an
  optional fallback when omitted.
- `reuseLease`: default `false`. With `false`, the plugin deletes the sandbox
  when the run ends. With `true`, the plugin suspends a `standard`-tier sandbox
  (or stops non-standard tiers) when the run ends, and the next run on the same
  issue resumes it.
- `image`: optional container image reference. Mutually exclusive with `preset`
  and `snapshot`.
- `preset`: optional organization or official Codewire preset slug. Mutually
  exclusive with `image` and `snapshot`.
- `snapshot`: optional hosted Codewire snapshot ID to restore for each run.
  Mutually exclusive with `image` and `preset`.
- `cpu`, `memoryMb`, `diskGb`: optional resource sizing overrides.
- `isolationTier`: optional isolation tier (`standard`, `gvisor`, or
  `confidential`).
- `networkPolicy`: optional organization network policy name.
- `namePrefix`: sandbox name prefix, `paperclip` by default.
- `apiUrl`: optional Codewire API URL override (defaults to `CODEWIRE_API_URL`,
  `CODEWIRE_SERVER_URL`, or `https://codewire.sh`). Must use HTTPS unless
  pointing to loopback.
- `workingDirectory`: default workspace directory inside the sandbox
  (`/workspace` by default). Must be an absolute POSIX path.
- `timeoutMs`: default command timeout, `3600000` ms by default.

Your chosen image, preset, or snapshot must meet
[the sandbox runtime requirements](../SANDBOX-REQUIREMENTS.md) (`node`, `tar`,
a POSIX `sh`, and any required agent CLIs on `PATH`).

The probe creates a throwaway sandbox with a 15-minute Codewire TTL, prepares
the workspace, and deletes the sandbox. A probe whose sandbox could not be
deleted reports a failure.

## Implemented behavior

- Sandboxes carry the labels `paperclip-provider=codewire`,
  `paperclip-environment=<id>`, and `paperclip-run=<id>`.
- Commands run directly via Codewire's exec RPC with `argv`, `cwd`, `env`,
  native `stdin` streaming, and separate `stdout`/`stderr`. Command timeouts
  return `timedOut: true`.
- A failed acquisition deletes its sandbox. If Codewire cannot confirm the
  deletion, the plugin throws `PluginEnvironmentCreationCleanupError` with the
  sandbox ID and labels so the host can retry teardown safely.
- Release deletes the sandbox and returns a receipt only after Codewire confirms
  destruction. With `reuseLease`, release suspends `standard`-tier sandboxes
  (falling back to stop) and stops other tiers. A release with
  `cancelActiveWork` or `stop_and_retain` stops the sandbox and keeps its disk.
- When the host requests a lease expiry, the plugin passes a bounded TTL to
  Codewire at creation time and returns `expiresAt` on the lease.

## Optional managed-image inclusion

The bundled catalog key is `codewire`. Include the `codewire` directory in the
Docker `CLOUD_BUNDLED_PLUGINS` build argument, then include `codewire` in the
managed configuration's `plugins.autoInstall` list.
