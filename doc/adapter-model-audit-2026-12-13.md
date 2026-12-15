# Adapter model audit: December 13, 2026

This audit follows the [November 22, 2026 audit](adapter-model-audit-2026-11-22.md).
It adds GPT-6.3 Astra, moves the Paperclip Runner provider pack to Codex 0.177.4
so that GPT-6.3 Astra runs on Paperclip Runner's default Codex profile, and
refreshes the evaluation image's Grok, Gemini, Cursor and GitHub CLI pins. No
agent defaults or saved model selections are migrated.

Research date: December 13, 2026.

## Model changes

| Adapter | Change |
| --- | --- |
| Codex (`codex_local`, Paperclip Runner `provider: "codex"`) | Add `gpt-6.3-astra` first in the picker. Efforts: low, medium, high, xhigh, max, ultra. Fast mode allowed. CLI floor 0.177.3. |
| OpenCode | Add `openai/gpt-6.3-astra` to the static fallback. |
| Claude Code, Grok Build, Gemini CLI, Cursor, Kimi Code, Pi, Hermes, Antigravity | No change. |

The Codex default stays `gpt-6.1-sol`. GPT-6.3 Astra is not on the reviewed
OpenAI rate card in `server/src/services/codex-pricing.ts` (neither is GPT-6.2),
so it is not priced there.

### GPT-6.3 Astra

- ID: `gpt-6.3-astra`. OpenAI released it on December 11, 2026 for ChatGPT and
  Codex ([Codex models](https://learn.chatgpt.com/docs/models)).
- Codex's bundled catalog first lists it in
  [rust-v0.177.3](https://github.com/openai/codex/releases/tag/rust-v0.177.3)
  ([openai/codex#67276](https://github.com/openai/codex/pull/67276)). The entry
  declares `minimal_client_version` 0.177.0, but 0.177.0 and 0.177.1 do not list
  the model, so Paperclip's floor is 0.177.3, the same rule as GPT-6.2.
- Catalog entry in 0.177.4: efforts `low`, `medium`, `high`, `xhigh`, `max`,
  `ultra` and `persistent`; default `low`; Fast service tier; context window
  272,000 (up to 872,000); `supported_in_api: true`; ChatGPT plans include Plus,
  Pro, Business, Edu, Enterprise and Go.
- Paperclip does not expose `persistent`. It was not verified through Paperclip
  Runner, and Codex filters it out on Bedrock and Vertex AI because those
  providers reject its reasoning setting.
- Bedrock: Codex 0.177.3 adds Bedrock and Vertex AI catalog entries
  (`global.openai.gpt-6.3-astra`, `us.openai.gpt-6.3-astra`). Paperclip has no
  Codex Bedrock picker, so nothing changes there.
- An older remote Codex CLI falls back to `gpt-6.2-astra` (0.169.1 or newer),
  then `gpt-6-astra`, with a visible message.

## Harness changes

| Runtime | Promoted staging (Nov 20) | master before | This refresh | Upstream latest |
| --- | --- | --- | --- | --- |
| Codex (provider pack) | 0.170.0 | 0.170.0 | **0.177.4** | 0.177.4 |
| Remote Codex window | `<0.171.0` | `<0.171.0` | **`<0.178.0`** | — |
| codex-acp bridge | 1.6.2 | 1.6.2 | 1.6.2 (runtime override 0.177.4) | 2.14.1 |
| Claude Agent SDK / Claude Code | 0.3.328 / 2.1.328 | same | unchanged | 0.3.346 / 2.1.346 |
| claude-agent-acp bridge | 0.73.0 | same | unchanged | 0.117.1 |
| ACPX | 0.22.0 | same | unchanged | 0.25.0 |
| OpenCode | 1.18.34 | same | unchanged | 1.19.6 |
| Grok CLI (image) | 1.0.89 | same | **1.0.112** | 1.0.112 |
| Gemini CLI (image) | 0.68.0 | same | **0.73.0** | 0.73.0 |
| Cursor CLI (image) | 2026.11.17-f532c45 | same | **2026.12.10-bbb5732** | same |
| GitHub CLI (image) | 2.105.0 | same | **2.107.0** | 2.107.0 |
| Kimi Code (image) | 2.3.3 | same | unchanged | 2.10.0 |
| Hermes (PyPI) | 0.19.0 | same | unchanged | 0.19.0 |

The promoted staging values come from the November 20 rollout
(snapshot `fleet-sbx-4033e2576761-4ac513901fa8`).

### Codex 0.177.4 qualification

- Linux x64 executable `vendor/x86_64-unknown-linux-musl/bin/codex` from
  `@openai/codex@0.177.4-linux-x64` has SHA-256
  `3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f` and
  reports `codex-cli 0.177.4`.
- Codex 0.175.0 restricts `-c`/`--config` to a frozen list of legacy keys
  ([openai/codex#65357](https://github.com/openai/codex/pull/65357)); the
  `app-server` subcommand skips that check. Every key the legacy `codex exec`
  path passes is on the list, and the real 0.177.4 binary parses them while it
  rejects an unknown key.
- The release notes for 0.171.0 through 0.177.4 document no app-server protocol
  break.
- Cross-version resume: a thread persisted by the real 0.170.0 app-server
  (synthetic rollout, no model call) resumed on the real 0.177.4 app-server with
  its turn intact, and 0.177.4 accepted `gpt-6.3-astra` for the resumed thread.
- The codex-acp bridge stays at 1.6.2. Its command digest attests the bridge
  release, so it does not change. Paperclip does not route the ACPX bridge with
  Codex (`aiRoutingHarness`); the bridge's runtime override moves with the pack.
- Upgrade safety: Paperclip Runner's default Codex profile (`provider: "codex"`)
  does not bind a saved session to the Codex version, so the next run resumes
  the saved Codex thread on 0.177.4 (see the cross-version check below). The
  ACPX profile records the runtime version: a settled session saved with 0.170.0
  starts fresh in the same workspace, and an in-flight turn gets
  `provider_state_incompatible` with its state kept
  (`native-session-resume.test.ts`, `acpx_saved_state_incompatible.rs`).

## Deferred

- Claude Agent SDK 0.3.346 (Claude Code 2.1.346), claude-agent-acp 0.117.1,
  ACPX 0.25.0, OpenCode 1.19.6, codex-acp 2.x: no new model needs them. Each
  needs its own bridge and session qualification.
- Kimi Code 2.10.0: still needs native qualification (carried from the
  November audit).
- `persistent` effort for GPT-6.3 Astra: not verified through Paperclip Runner.
- OpenAI removed GPT-5.6 Sol and Terra from the Codex picker for most users on
  December 2, 2026 and switches affected threads from December 23
  ([Codex models](https://learn.chatgpt.com/docs/models)). Paperclip's
  floor-free compatibility fallback is `gpt-5.6-sol`. It is not retired yet, so
  nothing changes here; review it before December 23.
- GPT-6.1 Terra is covered by open PR #18486; not duplicated.
- No new Claude, Grok or Gemini model was released between November 22 and
  December 13, 2026 ([Anthropic news](https://www.anthropic.com/news)).

## Sources

- [Codex models](https://learn.chatgpt.com/docs/models)
- [openai/codex releases](https://github.com/openai/codex/releases)
  (rust-v0.171.0 through rust-v0.177.4)
- Codex bundled catalogs:
  `codex-rs/models-manager/models.json` at rust-v0.177.0, 0.177.1, 0.177.3, 0.177.4
- npm registry: `@openai/codex`, `@anthropic-ai/claude-agent-sdk`,
  `@agentclientprotocol/codex-acp`, `@agentclientprotocol/claude-agent-acp`,
  `acpx`, `opencode-ai`, `@xai-official/grok`, `@google/gemini-cli`,
  `@moonshot-ai/kimi-code`
- [GitHub CLI v2.107.0](https://github.com/cli/cli/releases/tag/v2.107.0)
  (checksum file)
- Cursor CLI: `https://cursor.com/install` (resolves
  `downloads.cursor.com/lab/2026.12.10-bbb5732`)
- [PyPI hermes-agent](https://pypi.org/project/hermes-agent/)
