---
name: paperclip-ui
description: >-
  Work on the Paperclip board UI: React/Vite app shell and routing, pages and
  feature modules, the API client and query hooks, realtime/SSE updates,
  design tokens and motion, adapter config forms, plugin UI slots, i18n,
  Vitest component tests, Playwright e2e, and Storybook visual baselines. Use
  for any change under ui/ or its tests.
  Trigger paths: `ui/src/`, `ui/storybook/`, `tests/e2e/`, `DESIGN.md`.
---

# Paperclip UI

The board is a React + Vite app built by Vite and packaged by
`scripts/prepare-server-ui-dist.sh` into the server payload. It reads the same `/api` routes agents use,
renders adapter- and plugin-contributed UI, and follows `DESIGN.md` tokens.

## Purpose and scope

This skill covers `ui/` implementation, styling, and UI tests. It defers API contract to
`paperclip-api-routes`, adapter UI parser/config contracts to `paperclip-adapters`, plugin slot contracts
to `paperclip-plugins`, and design review rules to `DESIGN.md` plus `rules/`.

## Activation and collaboration

Load this skill for page/component/hook changes, styling or motion changes, adapter config fields,
plugin slots, or UI test failures. Load `paperclip-api-routes` when the UI needs a new API surface; load
`paperclip-adapters` when the change is adapter-specific config/transcript rendering. Read
[references/ui-architecture.md](references/ui-architecture.md) for app structure and data flow, and
[references/design-and-testing.md](references/design-and-testing.md) for tokens, accessibility, and test
lanes.

## Verified source map

```text
ui/src/App.tsx                    app shell, route tree (~908)
ui/src/pages/                     route-level pages (Agents, Issues, Approvals, CompanySkills, …)
ui/src/components/                shared components (forms, rows, panels)
ui/src/features/                  feature-scoped modules
ui/src/api/client.ts              apiFetch + session/error handling (BASE "/api")
ui/src/api/*.ts                   typed per-domain clients
ui/src/hooks/                     query/mutation/state hooks (TanStack Query conventions)
ui/src/context/                   providers
ui/src/adapters/                  UI adapter registry + per-adapter config/parsers
ui/src/plugins/                   plugin slot host/bridge
ui/src/i18n/                      translations
ui/src/index.css, ui/src/motion-tokens.css
DESIGN.md                         design principles, tokens, layout specimens
ui/storybook/                     Storybook config and stories
ui/vitest.config.ts               UI Vitest config (node env + setup)
tests/e2e/playwright.config.ts    Playwright e2e (own server on :3199)
tests/storybook-visual/           visual baselines
rules/ui-render-cost.mdc
```

## Verified commands

```bash
pnpm dev:ui                                   # Vite dev server only
pnpm dev:both                                 # server + UI
pnpm --filter @paperclipai/ui build
pnpm --filter @paperclipai/ui typecheck
pnpm --filter @paperclipai/ui storybook
pnpm --filter @paperclipai/ui build-storybook
pnpm exec vitest run --config ui/vitest.config.ts
pnpm exec vitest run --config ui/vitest.config.ts ui/src/App.test.tsx
pnpm test:e2e
pnpm test:storybook-visual
pnpm check:token-gates
pnpm check:tokens
pnpm verify
```

## Execution workflow

1. Find the existing page/feature/component closest to the change; reuse its patterns instead of adding a
   new one.
2. Read the API contract in `server/src/routes/*` and the typed client in `ui/src/api/`; add or extend the
   client, not an inline `fetch`.
3. Model server state with the existing query hooks (`useQuery`/`useMutation` conventions); keep local
   state local.
4. Use design tokens and existing primitives; do not hardcode colors, spacing, radii, or motion values.
5. Handle loading, empty, error, offline, and permission-denied states — the board has all five.
6. Add or update tests: component/unit tests next to the code, e2e only for cross-page flows.
7. Run the focused Vitest lane, typecheck, and the relevant Playwright/Storybook lane; run `pnpm verify`.

## Guardrails and verification

- **`/api` only.** The UI never calls a service directly or guesses a route; use the typed client. No
  secrets or tokens in client code or `localStorage` beyond the existing auth/session mechanisms.
- **Tokens, not values.** `check:token-gates` and `check:tokens` fail on raw design values. Add tokens in
  the token layer, not per component.
- **Accessibility and responsiveness are requirements.** Preserve focus order, keyboard access, labels,
  contrast, and the mobile navigation/text-field rules in `DESIGN.md`.
- **Respect permissions in UI and server.** Hiding a control is not authorization; still handle 403
  responses gracefully.
- **Don't fork adapter/plugin UI.** Adapter config fields belong in `ui/src/adapters/<type>/`; plugin UI
  belongs in slots. Core pages must not special-case a plugin.
- **Storybook baselines are intentional.** Update snapshots only for intended visual changes and say so.
- **No fake data in production paths.** Fixtures live under `ui/src/fixtures/` or tests.
- **Verification.** Report the exact lanes run (component, e2e, visual). A typecheck pass is not proof a
  page renders.
