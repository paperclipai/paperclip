# `@paperclipai/plugin-sandboxplease`

SandboxPlease sandbox provider plugin for Paperclip.

SandboxPlease runs sandboxes on several providers (E2B, Blaxel, Fly.io Sprites, Northflank, Tensorlake, onshore.sh and others, plus Daytona and Modal with your own keys) behind one API key. This plugin uses the `sandboxplease` package to create, run commands in, pause, resume and kill those sandboxes.

This package lives in the Paperclip monorepo, but it is excluded from the root `pnpm` workspace and shaped to publish and install like a standalone npm package. Its release manifest entry has `publishFromCi: false` until a maintainer bootstraps the first npm publish; until then, install it by local path.

## Configuration

Configure SandboxPlease from `Instance Settings -> Environments`.

- `apiKey`: the SandboxPlease API key. Paperclip stores pasted keys as company secrets. `SANDBOXPLEASE_API_KEY` is the host-level fallback when an environment omits the key.
- `sandbox`: `auto` (default), a provider such as `e2b`, or a provider and size such as `e2b/standard`.
- `size`: `small`, `standard` or `large`.
- `template`: a template or public container image. Empty uses the SandboxPlease base image.
- `providerOrder`: providers to try first, in order.
- `allowFallbacks`: set to `false` to fail instead of trying another provider.
- `timeoutMs`: sandbox lifetime, set at create. Defaults to 1 hour, up to 24 hours. The lifetime is not extended per command.
- `reuseLease`: pause the sandbox on release and resume it on the next run. Creates then route only to providers that can pause.

## Local development

```bash
cd packages/plugins/sandbox-providers/sandboxplease
pnpm install --ignore-workspace --no-lockfile
pnpm build
pnpm test
pnpm typecheck
```

## Opt-in live smoke

Default tests mock the `sandboxplease` package. To run the hooks against the SandboxPlease API, export `SANDBOXPLEASE_API_KEY` and run:

```sh
SANDBOXPLEASE_LIVE_TEST=1 pnpm test
```

The smoke creates small sandboxes on `e2b` without fallbacks (set `SANDBOXPLEASE_LIVE_SANDBOX` to pick another provider), runs commands with stdin, env, a non-zero exit and a timeout, and kills the sandbox. A second case pauses a reused lease, resumes it and reads back a file.

## Package layout

- `src/manifest.ts` declares the sandbox-provider driver metadata
- `src/plugin.ts` implements the environment lifecycle hooks
- `paperclipPlugin.manifest` and `paperclipPlugin.worker` point the host at the built plugin entrypoints in `dist/`
