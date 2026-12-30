# OpenCode local adapter

## Runtime configuration

`prepareOpenCodeRuntimeConfig` stages an isolated OpenCode configuration directory
on the host for both local and remote execution targets. It copies the operator
configuration and applies the runtime provider and permission settings. Its
returned `XDG_CONFIG_HOME` points to that host directory.

For remote execution, `execute` and `testEnvironment` pass the staged directory
to `prepareAdapterExecutionTargetRuntime` as the `xdgConfig` asset. They replace
`XDG_CONFIG_HOME` with the asset's remote destination before running OpenCode.
The helper's cleanup function removes the host staging directory.

## Skills home

Desired Paperclip skills are symlinked into a skills home before each local run.
By default that is `~/.claude/skills` (honoring a `HOME` in the adapter config
env), which OpenCode reads for Claude Code compatibility and which is shared
with Claude Code and with every other OpenCode agent of the same user.

When `OPENCODE_CONFIG_DIR` is set (adapter config env first, then the server
process env), the skills are symlinked into `$OPENCODE_CONFIG_DIR/skills`
instead, and `~/.claude/skills` is left untouched. OpenCode loads skills from
that directory by itself, so a per-agent `OPENCODE_CONFIG_DIR` gives each agent
a skills home of its own. Set `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` as well to
stop OpenCode from also reading the personal skills in `~/.claude/skills`.
The path must be absolute; a relative value, or an empty one in the adapter
config env, keeps the default `~/.claude/skills` home.

An agent that uses a managed AI connection cannot set `OPENCODE_CONFIG_DIR` in
its own env; Paperclip rejects that combination.

Remote execution targets are unaffected: skills are synced to the remote
`~/.claude/skills` as before.
