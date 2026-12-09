# Port rules

Behavior the port must keep exactly, learned from corrections. Every agent prompt rust-anything writes includes these rules. Edit them by hand, or add one with `rust-anything rules --add`.

- Names: Paperclip/paperclip becomes Clippy/clippy everywhere (binary clippy, env CLIPPY_*, home ~/.clippy, cookie clippy-<id>, keys clp_/clp_board_); crates are clippy-*; no fallback to PAPERCLIP names (ADR-028).
- Product code, comments, docs and test names never mention the original by name (ADR-029); the only reference allowed in the published repo is LICENSES/THIRD-PARTY.md.
- Replay decisions (user, 2026-12-08): the example-007/008 doc-placeholder cases were dropped from rust/app-cases on purpose - do not re-record them or try to match `<...>` doc placeholder output.
- Rate-limit headers (x-ratelimit-limit, x-ratelimit-remaining) are timing-dependent: cases compare them only as [..] wildcards, never as exact values.
