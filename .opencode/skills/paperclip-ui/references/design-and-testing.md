# Design system and testing

## 1. Principles that gate review

From `DESIGN.md`:

1. **One way to say each thing.** One component per job; variants are props. Prove no existing component
   covers the job before adding one.
2. **Tokens are the only source of visual values.** No hex, raw px, shadows, radii, or arbitrary Tailwind
   values (`p-[13px]`) in components. Missing value → add a token. Tailwind palette classes are treated
   as hardcoded color debt (not yet gated by `check:token-gates`).
3. **Spacing routes through tokens.** Extract verbatim; do not invent a scale. One gap per container,
   never margin + gap on siblings.
4. **Hierarchy through structure, not decoration.** Remove a layer and the screen should still work.
5. **Status is systematic.** Running/paused/blocked/awaiting-approval/over-budget map to one semantic
   status token set used identically in badges, rows, charts, and logs.
6. **Machine values look machine-made.** IDs, costs, tokens, timestamps, logs use monospace tokens and
   shared formatters.
7. **Words are part of the system.** Canonical term is *task*; buttons name the action; errors say what
   happened and what to do; empty states say what to do first.
8. **Agent-modifiable by design.** A correct visual change is "edit tokens + run checks", not 40 files.

Component conventions: one `Button`, one `Card`, one `Badge`, one `Table`, one `EmptyState`. Shared
form/wizard footers keep secondary left, primary right, inside the step. The new-task composer opens
immediately, preserves typed text while options load, and keeps drafts separate from submitted requests.

## 2. Motion

`ui/src/motion-tokens.css` is the motion token source; `pnpm check:token-gates` checks palette/motion sync
(`scripts/sync-agent-palette-tokens.mjs`, `scripts/sync-cliplab-character.mjs`). Use tokenized durations
and easings, respect reduced motion, and avoid layout-shifting animation.

## 3. Required states

Every data surface handles:

| State | Requirement |
| --- | --- |
| Loading | Skeleton or `PaperclipLoading`; no layout jump |
| Empty | What to do first, one primary action |
| Error | What happened, retry path, no raw stack |
| Offline/outage | `api/client` surfaces recovery; UI offers retry |
| Denied (403) | Explain permission, don't silently hide |
| Partial | Show available data with a clear warning |

Contextual feedback rules (toasts, inline errors, confirmation) live in `DESIGN.md`; reuse them.

## 4. Accessibility and responsiveness

- Keyboard: every action reachable, visible focus, logical order, Escape closes overlays.
- Semantics: labeled inputs, `aria-*` for custom widgets, live regions for async status.
- Contrast: tokens carry the accessible pairs; do not override.
- Mobile: follow `DESIGN.md` mobile navigation and text-field rules; test narrow viewports.
- Density: tables/lists must handle long IDs, long names, and empty columns without breaking layout.

## 5. Component tests

- Colocated `*.test.tsx` / `*.test.ts` next to source.
- Run: `pnpm exec vitest run --config ui/vitest.config.ts [path]`.
- Environment is `node` with `ui/vitest.setup.ts`; use existing test-support and fixtures rather than new
  global mocks.
- Test behavior (roles, labels, visible text), not implementation details.
- For data hooks, wrap with the existing query provider helpers.

## 6. E2E (Playwright)

- Specs: `tests/e2e/*.spec.ts`; shared helpers in `tests/e2e/*.shared.ts`.
- Config starts its own server on `PAPERCLIP_E2E_PORT` (default `3199`) with a throwaway
  `PAPERCLIP_HOME`, builds UI unless `PAPERCLIP_E2E_SKIP_UI_BUILD=1`, and uses local-trust auth.
- Run: `pnpm test:e2e` (or `npx playwright test --config tests/e2e/playwright.config.ts <spec>`).
- Seed through API helpers/routes; do not depend on pre-existing local data.
- Prefer role/label selectors; wait on UI state, not sleeps.
- A spec should own its company/agent/issue data and clean up or isolate it.

## 7. Storybook visual tests

- Stories under `ui/storybook/`; visual specs under `tests/storybook-visual/`.
- `pnpm test:storybook-visual` downloads the baseline, verifies it, builds Storybook, and runs Playwright
  snapshots.
- `pnpm test:storybook-visual:update` updates snapshots and packs a new baseline — only for intentional
  visual changes, and call it out in review.
- Design specs (`app-shell-design.spec.ts`, `buttons-design.spec.ts`, `color-foundations.spec.ts`,
  `activity-list-design.spec.ts`) pin the design system; update them with the design, not around it.

## 8. Review checklist

- [ ] Existing page/component/pattern reused.
- [ ] API through `ui/src/api/*`, no inline fetch or guessed route.
- [ ] Tokens only; `check:token-gates` and `check:tokens` pass.
- [ ] Loading/empty/error/offline/denied states handled.
- [ ] Keyboard, labels, focus, contrast, mobile verified.
- [ ] Adapter-specific UI in `ui/src/adapters/`, plugin UI in slots.
- [ ] Component tests updated; e2e/visual only where the flow crosses pages or design.
- [ ] `typecheck`, focused Vitest, relevant Playwright lane, then `pnpm verify`.
