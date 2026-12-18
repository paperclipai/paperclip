# Decision View Design Guide (`request_decision_view`)

Paperclip renders your `html` inside an already-framed card that owns the outer header (title + prompt), the outer border, and the trusted footer (live draft summary + Cancel + Submit). Your HTML is the **content surface inside that card** — never a second card, never a generic SaaS form.

Design stance: **calm, crisp, editorial, dense without chrome.** Hierarchy comes from typography, position, and spacing — not stacked borders, boxes, or ALL-CAPS form labels.

---

## The 5 Hard Rules

1. **Never duplicate Paperclip's chrome.**
   - Do **not** render an outer `<h1>`/`<h2>` title, a subtitle repeating `prompt`, a summary banner duplicating the footer, or your own Submit / Cancel buttons.
   - Start immediately with the decision content inside `<div class="pv-root">`.
2. **Hierarchy through typography & spacing, not nested boxes.**
   - Maximum **1 border depth** inside the iframe. Never wrap sections inside bordered cards inside bordered containers.
   - Prefer hairline dividers (`.pv-list` / `.pv-row`, `.pv-tabs`) and quiet metadata (`.pv-meta`, `.pv-muted`) over boxes.
   - Use sentence-case labels (`.pv-label`), never ALL-CAPS SaaS field labels.
3. **Match the real medium.**
   - Tweets look like tweets (avatar, handle, inline-editable text, live `/280` `.pv-mono` meter).
   - Emails look like emails (`To` / `Subject` hairline header rows, borderless editable body).
   - Diffs look like diffs (`.pv-diff` hunks with per-hunk toggles).
   - Visual picks are full-bleed gallery cards (`.pv-grid-3` + `.pv-card--selected`).
   - Triage and release lists are dense hairline tables (`.pv-list` / `.pv-row`).
   - Specs and plans are pure editorial outlines (no boxes!).
4. **Make tweaks effortless.**
   - Use borderless inline-editable prose (`.pv-prose`, no raw `<textarea>` resize handles), compact segmented controls (`.pv-seg` / `.pv-seg-btn`), toggleable modifier pills (`.pv-chip`), custom sliders (`.pv-slider`, never raw browser range inputs), and `.pv-mono` for all numbers, counts, percentages, costs, and IDs.
   - Always call `window.paperclip.setDraft({ value, summary, valid })` on initial load (when a sensible default exists) and on every edit, with a crisp human-readable `summary` (e.g. `"Approve 3 · Tweak X Thread · 1 inline edit"`).
   - Respect `window.paperclip.readOnly` by disabling inputs/buttons when settled.
5. **Always use the pre-injected `.pv-*` primitives & `var(--pv-*)` / `var(--color-*)` tokens.**
   - Paperclip automatically injects the `.pv-*` stylesheet and live light/dark tokens before your HTML.
   - Never hardcode `#111`, `#fff`, or fixed light/dark hex backgrounds or text colors — views must look native in **both dark and light mode**.

---

## Pre-Injected `.pv-*` Micro-Kit Reference

Every `request_decision_view` iframe receives these classes and live CSS variables automatically (no extra `<style>` needed for standard controls):

| Class / Token | Purpose | Minimal Example |
| --- | --- | --- |
| `.pv-root` | Paddingless, borderless root flex column (`gap: 12px`) | `<div class="pv-root">...</div>` |
| `.pv-stack` / `.pv-inline` / `.pv-between` | Flex layout helpers (`gap: 8px–10px`) | `<div class="pv-between">...</div>` |
| `.pv-grid-2` / `.pv-grid-3` | Responsive 2- or 3-column grid (collapses cleanly) | `<div class="pv-grid-3">...</div>` |
| `.pv-tabs` / `.pv-tab` | Underline tab bar (`[aria-selected="true"]` active) | `<button class="pv-tab" aria-selected="true">Blog</button>` |
| `.pv-dot` (`--ok`, `--warn`, `--danger`, `--info`, `--muted`) | 6px semantic status dot for tabs or rows | `<span class="pv-dot pv-dot--ok"></span>` |
| `.pv-seg` / `.pv-seg-btn` | Compact segmented toggle (`[aria-pressed="true"]`, optional `data-tone="ok\|warn\|danger"`) | `<div class="pv-seg"><button class="pv-seg-btn" aria-pressed="true" data-tone="ok">Approve</button></div>` |
| `.pv-prose` (`.pv-prose--framed`) | Borderless editorial `<textarea>` with no resize handle | `<textarea class="pv-prose" rows="4">...</textarea>` |
| `.pv-input` | Minimal 32px single-line note input | `<input class="pv-input" placeholder="Optional tweak note…">` |
| `.pv-list` / `.pv-row` (`.pv-row--interactive`) | Hairline-divided scannable rows (zero nested boxes) | `<div class="pv-list"><div class="pv-row">...</div></div>` |
| `.pv-card` (`.pv-card--clickable`, `.pv-card--selected`) | Max-1-depth card for gallery tiles or channel mockups | `<button class="pv-card pv-card--clickable pv-card--selected">...</button>` |
| `.pv-chip` | Compact toggleable pill (`[aria-pressed="true"]`) | `<button class="pv-chip" aria-pressed="true">Shorter</button>` |
| `.pv-badge` (`--ok`, `--warn`, `--danger`, `--info`) | Quiet inline metadata tag | `<span class="pv-badge pv-badge--warn">P1</span>` |
| `.pv-slider` | Custom hairline `<input type="range">` with circular thumb | `<input type="range" class="pv-slider" min="0" max="100" step="5">` |
| `.pv-bar` / `.pv-bar-fill` (`--ok`, `--warn`, `--danger`, `--info`) | 6px horizontal meter / allocation bar | `<div class="pv-bar"><div class="pv-bar-fill pv-bar-fill--ok" style="width:72%"></div></div>` |
| `.pv-diff` / `.pv-diff-hunk` / `.pv-diff-line` (`-add`, `-del`) | Unified hunk diff surface | `<div class="pv-diff"><div class="pv-diff-line pv-diff-add">+ new line</div></div>` |
| `.pv-title`, `.pv-label`, `.pv-muted`, `.pv-meta`, `.pv-mono`, `.pv-divider` | Typography, tabular numerals, and hairline divider | `<span class="pv-mono">198/280</span>` |

**Live CSS variables** (synced automatically on theme change):
`--pv-bg`, `--pv-card`, `--pv-surface`, `--pv-hover`, `--pv-selected`, `--pv-fg`, `--pv-muted`, `--pv-border`, `--pv-accent`, `--pv-accent-fg`, `--pv-interactive`, `--pv-ok`, `--pv-warn`, `--pv-danger`, `--pv-mono`, `--pv-radius` (plus standard `--color-background-primary`, `--color-background-secondary`, `--color-text-primary`, `--color-text-secondary`, `--color-border-primary`).

---

## 12-Archetype Selector

Choose the archetype that matches the real medium of the decision:

| # | Archetype | When to use | Primary `.pv-*` Skeleton |
| --- | --- | --- | --- |
| 1 | **Multi-Channel Launch Copy** | Reviewing copy across X, Blog, Discord, LinkedIn | `.pv-tabs` + channel-native mockup (`.pv-card` tweets w/ `/280` `.pv-mono`, borderless `.pv-prose` blog) + `.pv-seg` Approve/Tweak + `.pv-input` |
| 2 | **Visual / Creative Direction Picker** | Picking hero artwork, thumbnails, or layouts | `.pv-grid-3` of full-bleed `.pv-card--clickable` previews + `.pv-chip` tweak modifiers + `.pv-input` art note |
| 3 | **Before / After Diff** | Approving targeted code, SQL, or copy edits hunk-by-hunk | Per-hunk `.pv-diff` + `.pv-seg` Accept/Skip + optional inline override `.pv-input` |
| 4 | **Release Scope & Canary Rollout** | Choosing which PRs ship + rollout percentage + changelog | `.pv-list`/`.pv-row` PR table w/ Ship/Hold `.pv-seg` + `.pv-slider` canary % + `.pv-prose` changelog |
| 5 | **Outbound Customer Email** | Approving a real email before send | Hairline `To` / `Subject` `.pv-row`s + borderless `.pv-prose` body + tone/CTA `.pv-chip`s |
| 6 | **Budget / Resource Allocation** | Splitting finite budget/capacity across workstreams | Live `.pv-bar` cap meter (`.pv-bar-fill--danger` when over) + `.pv-list` rows w/ `.pv-slider` + Lock `.pv-chip` |
| 7 | **Hiring / Candidate Debrief** | Recording structured hiring verdict & next step | Compact scorecard `.pv-meta` strip + `.pv-grid-2` Strengths/Risks + Advance/Hold/Pass `.pv-seg` + `.pv-prose` note |
| 8 | **Incident / Bug Triage Batch** | Triaging a batch of Sentry/Discord/GitHub bugs | Dense `.pv-list`/`.pv-row` with `.pv-dot`/`.pv-badge` severity + `.pv-mono` counts + Fix/Backlog/Ignore `.pv-seg` |
| 9 | **Launch / Meeting Sequence** | Confirming or deferring a timeline of milestones | Vertical `.pv-list`/`.pv-row` timeline with `.pv-mono` time slot + dependency `.pv-badge` + Keep/+1d/Cut `.pv-seg` |
| 10 | **Architecture / Pricing Matrix** | Picking between 2–3 distinct technical or pricing options | `.pv-grid-3` `.pv-card--clickable` columns showing *only* what differs (in `.pv-mono`) + scope `.pv-chip`s |
| 11 | **Batch Cleanup / Gardening** | Pruning stale PRs, issues, or inbox threads | Grouped `.pv-list`/`.pv-row` with bulk Keep/Archive bar + per-row toggle + quiet reason text |
| 12 | **Spec / Plan Section Sign-Off** | Reviewing a multi-section spec or PRD | Pure editorial outline (no outer cards) — `.pv-list`/`.pv-row` sections with Approve/Comment `.pv-seg` + collapsible `.pv-input` |

---

## Bridge Contract Reminder

- Read initial inputs from `window.paperclip.data` and embedded images from `window.paperclip.media` (data URLs).
- Restore prior draft if `window.paperclip.initialDraft` is present; render frozen resolved state if `window.paperclip.readOnly` is true (`window.paperclip.resolvedValue`).
- Call `window.paperclip.setDraft({ value, summary, valid })` on mount (if valid default) and on every user interaction.
- Never fetch external URLs or scripts (strict `connect-src 'none'` CSP). Inline all logic cleanly inside `<script>`.
