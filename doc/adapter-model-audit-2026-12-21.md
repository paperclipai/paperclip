# Adapter model audit: December 21, 2026

This audit follows the [December 13, 2026 audit](adapter-model-audit-2026-12-13.md).
It adds Claude Opus 5.6 and Claude Sonnet 5.6, and moves the Paperclip Runner
provider pack to Claude Agent SDK 0.3.354 (Claude Code 2.1.354) so that both
models run on Paperclip Runner's default Claude profile (`provider: "acpx"`,
`acpxAgent: "claude"`). No agent defaults or saved model selections are
migrated.

Research date: December 21, 2026.

## Model changes

| Adapter | Change |
| --- | --- |
| Claude Code (`claude_local`, Paperclip Runner `acpx`/`claude`) | Add `claude-opus-5-6` and `claude-sonnet-5-6` ahead of the 5.5 releases. Efforts: low, medium, high, xhigh, max. CLI floor 2.1.354. Bedrock: `global.anthropic.claude-opus-5-6`, `global.anthropic.claude-sonnet-5-6`. |
| OpenCode | Add `anthropic/claude-opus-5-6` and `anthropic/claude-sonnet-5-6` to the static fallback. |
| Cost estimates | Add standard rate cards: Opus 5.6 $4 / $0.20 cache read / $8 1h cache write / $20; Sonnet 5.6 $2 / $0.10 / $4 / $10 per MTok. |
| Codex, Grok Build, Gemini CLI, Cursor, Kimi Code, Pi, Hermes, Antigravity | No change. |

The Claude default stays `claude-opus-5-5`. Claude Code 2.1.354 moves its own
`opus` and `sonnet` aliases and saved 5.5 picks to 5.6; Paperclip passes the
explicit model ID, so agents saved with `claude-opus-5-5` or
`claude-sonnet-5-5` keep running those models.

### Claude Opus 5.6 and Sonnet 5.6

- IDs: `claude-opus-5-6`, `claude-sonnet-5-6`. Generally available on the Claude
  API, Claude Platform on AWS, both Google Cloud offerings, Microsoft Foundry
  and Amazon Bedrock `bedrock-runtime` (inference profiles
  `global.anthropic.claude-opus-5-6`, `global.anthropic.claude-sonnet-5-6`).
  Not yet on Bedrock's Mantle endpoint.
- Claude Code first lists both in 2.1.354 (changelog: "Added Claude Opus 5.6
  (`claude-opus-5-6`) ... Added Claude Sonnet 5.6 (`claude-sonnet-5-6`)"), so
  the floor is 2.1.354. Agent SDK 0.3.354 declares `claudeCodeVersion` 2.1.354.
- Efforts: all five (low, medium, high, xhigh, max). API default is `medium`.
  Adaptive thinking is always on.
- 1M context, 128K output. Fast mode exists for Opus 5.6 only on Google Cloud
  (Anthropic managed); Paperclip exposes no Claude fast-mode control, so
  nothing changes there.
- On Enterprise plans an admin must turn 5.6 on first. A Claude Code session
  without access gets the provider's refusal; Paperclip does not switch models.
- Sonnet 5.6 rejects `thinking: disabled` and `between_tools`. Paperclip does
  not send either setting.

## Harness changes

| Runtime | Promoted staging (Dec 14) | master before | This refresh | Upstream latest |
| --- | --- | --- | --- | --- |
| Claude Agent SDK / Claude Code | 0.3.328 / 2.1.328 | same | **0.3.354 / 2.1.354** | 0.3.354 / 2.1.354 |
| claude-agent-acp bridge | 0.73.0 | same | 0.73.0 (runtime override 0.3.354) | 0.119.0 |
| Codex (provider pack) | 0.177.4 | same | unchanged | 0.179.0 |
| codex-acp bridge | 1.6.2 | same | unchanged | 2.16.1 |
| ACPX | 0.22.0 | same | unchanged | 0.27.1 |
| OpenCode | 1.18.34 | same | unchanged | 1.19.6 |

### Agent SDK 0.3.354 qualification

- Executable digests (`claude` in each platform package, registry SHA-512
  integrity checked before hashing):
  - linux-x64 `sha256:90de4f327e39b750d9592f5c5254b398f43b5dbc6faa91dc688b7006966ed7e5`
    (reports `2.1.354 (Claude Code)`)
  - linux-arm64 `sha256:55193c39ec51dd1c4629b69717761f1ce4ff2fa1f119f8d9d99e5a23c27546ef`
  - darwin-arm64 `sha256:249230c523fc20284f09e5f944511769cc4662a0e5799b37dbe545bd8d887618`
  - darwin-x64 `sha256:671920b2761e3bb95c2c2392d7500e1452d49662102b76c9e1125dbd00adf479`
- The SDK's peer dependencies (`zod ^4`, `@anthropic-ai/sdk >=0.93.0`,
  `@modelcontextprotocol/sdk ^1.29.0`) are unchanged from 0.3.328.
- The claude-agent-acp bridge stays at 0.73.0. Its command digest attests the
  bridge release, so it does not change; the runtime override moves with the
  pack.
- Upgrade safety: the ACPX profile records the agent runtime version. A
  settled session saved with 0.3.328 starts fresh in the same workspace, and an
  in-flight turn gets `provider_state_incompatible` with its state kept
  (`native-session-resume.test.ts`,
  `a_session_saved_by_the_previous_agent_runtime_is_refused_by_name`).

## Deferred

- Claude Mythos 5.2: limited availability (verification program); not added.
- claude-agent-acp 0.119.0, ACPX 0.27.1, OpenCode 1.19.6, codex-acp 2.x, Codex
  0.179.0: no new model needs them. Each needs its own bridge and session
  qualification.
- Sandbox-layer CLIs (Grok 1.0.116, Gemini CLI 0.74.1, Cursor
  2026.12.15-99da7c2, GitHub CLI 2.108.0, Kimi Code 2.10.2): patch releases with
  no new model; left for the next image refresh.
- Codex 0.177.4 to 0.179.0 adds no model to the bundled catalog. GPT-5.6 Sol and
  Terra are still listed there; the compatibility fallback is unchanged.

## Sources

- [Models overview](https://platform.claude.com/docs/en/about-claude/models/overview)
- [Effort](https://platform.claude.com/docs/en/build-with-claude/effort)
- [Pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [Claude Code CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md) (2.1.354)
- npm registry: `@anthropic-ai/claude-agent-sdk` and its platform packages,
  `@anthropic-ai/claude-code`, `@agentclientprotocol/claude-agent-acp`, `acpx`,
  `@openai/codex`, `opencode-ai`, `@xai-official/grok`, `@google/gemini-cli`,
  `@moonshot-ai/kimi-code`
- [openai/codex releases](https://github.com/openai/codex/releases) (rust-v0.178.0, rust-v0.179.0)
