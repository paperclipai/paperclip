# OpenCode local adapter

## Model discovery

Set `PAPERCLIP_OPENCODE_MODELS_DISCOVERY_TIMEOUT_MS` to a positive number
of milliseconds, at most `2147483647` (the largest delay Node can schedule), to
change the deadline for each `opencode models`
attempt, including refreshes. For example, `60000` allows 60 seconds per
attempt. The default is `20000` (20 seconds); missing or invalid values use
the default. Adapter environment values take precedence over the server process
environment.

## Runtime configuration

`prepareOpenCodeRuntimeConfig` stages an isolated OpenCode configuration directory
on the host for both local and remote execution targets. It copies the operator
configuration and applies the runtime provider and permission settings. Its
returned `XDG_CONFIG_HOME` points to that host directory.

For remote execution, `execute` and `testEnvironment` pass the staged directory
to `prepareAdapterExecutionTargetRuntime` as the `xdgConfig` asset. They replace
`XDG_CONFIG_HOME` with the asset's remote destination before running OpenCode.
The helper's cleanup function removes the host staging directory.
