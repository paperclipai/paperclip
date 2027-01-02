# UI architecture

## 1. App shell and routing

- `ui/src/main.tsx` bootstraps providers and mounts `App`.
- `ui/src/App.tsx` builds the route tree (`<Routes>{routeTree}</Routes>`) behind `Suspense`, with
  company-scoped paths and lazy pages.
- `ui/src/pages/` holds route-level screens; `ui/src/features/` holds multi-component features;
  `ui/src/components/` holds reusable primitives.
- Deep links and company context are covered by `App.deep-link-routing.test.tsx` and
  `ui/src/lib/company-projects-query.ts` helpers.

## 2. Data layer

`ui/src/api/client.ts`:

- `BASE = "/api"`, same-origin `apiFetch`.
- Typed `ApiError` + `apiErrorFromResponse`; user-facing copy from `ui/src/api/errors.ts`.
- Visibility-aware requests (`page-visibility.ts`), intentional aborts, and tenant-session recovery.
- Dev/QA-only outage simulator via `localStorage.paperclipSimulateOutage` (`503:code@seconds`, `502`,
  `network`) — useful for reproducing a deploy blip, never enabled in production.

Per-domain clients in `ui/src/api/*.ts` (agents, adapters, access, activity, artifacts, …) wrap the client
and shared types. Add new endpoints there.

State: TanStack Query conventions in `ui/src/hooks/`; mutations invalidate the relevant query keys.
Persisted query cache behavior is tested in `ui/src/lib/persisted-query-cache.test.ts`. Realtime updates
arrive through the app's SSE/stream hooks; do not poll where a stream exists.

## 3. Adapter UI

`ui/src/adapters/registry.ts` exposes `registerUIAdapter`, `findUIAdapter`, `listUIAdapters`,
`unregisterUIAdapter`, `syncExternalAdapters`, `onAdapterChange`.

Each adapter UI module implements `UIAdapterModule`:

- `type`, `label`
- `ConfigFields` (React component receiving `AdapterConfigFieldsProps`)
- `buildAdapterConfig(values, context?)`
- `parseStdoutLine(line, ts)` and optional `createStdoutParser()` for stateful transcripts

`AdapterConfigFieldsProps` provides section filtering, create vs edit mode, effective/dirty helpers, model
lists, managed-sandbox-only policy, and harness options. Config forms must not hardcode a global adapter
list; read the registry and capability flags.

External adapters ship a self-contained `ui-parser.ts` fetched by the UI; it must have zero runtime
imports, no side effects, and no secrets.

## 4. Plugin slots

`ui/src/plugins/` mounts plugin contributions declared in manifests: pages, detail tabs, dashboard
widgets, sidebar items, toolbar buttons, context menus, settings pages, comment annotations. Slot
components come from the plugin's UI bundle by `exportName` and talk to the host only through the typed
bridge. Reserved company route segments cannot be claimed.

## 5. Design system

- `DESIGN.md` defines product stance, token layer, principles, layout specimens, motion tokens, and the
  compliance checklist.
- `ui/src/index.css` and `ui/src/motion-tokens.css` are generated/hosted token layers.
- Enforcement scripts: `pnpm check:token-gates` (palette/motion sync) and `pnpm check:tokens` (forbidden
  raw values/tokens).
- `rules/ui-render-cost.mdc` and related rules encode review expectations: no ad-hoc colors, consistent
  form/wizard footers, mobile navigation rules, contextual feedback.

## 6. Internationalization and formatting

`ui/src/i18n/` holds translations; formatting helpers live in `ui/src/lib/` (`activity-format.ts`,
`agent-avatar-url.ts`, `intent` helpers). Do not inline user-facing strings that belong in i18n, and do
not format money/dates with locale-guessing code.

## 7. Testing layout

| Lane | Location | Command |
| --- | --- | --- |
| Component/unit | `*.test.ts(x)` beside source | `pnpm exec vitest run --config ui/vitest.config.ts` |
| E2E | `tests/e2e/` (Playwright) | `pnpm test:e2e` |
| Storybook visual | `tests/storybook-visual/` | `pnpm test:storybook-visual` |
| Type/build | `ui/tsconfig.json`, Vite | `pnpm --filter @paperclipai/ui typecheck`, `build` |

`ui/vitest.config.ts` uses the `node` environment plus `vitest.setup.ts`; component tests use the existing
test-support helpers rather than a new harness. Playwright starts its own server on port `3199` (override
with `PAPERCLIP_E2E_PORT`) in a throwaway `PAPERCLIP_HOME`, so it never disturbs a running dev instance.

## 8. Build and serving

- `vite build` emits the UI bundle; the server build packages it with `scripts/prepare-server-ui-dist.sh`.
- The dev server proxies `/api` to the backend; the browser never calls a backend host directly.
- `vite.preview.config.mjs` supports preview builds; `dev:mobile` builds then previews.
