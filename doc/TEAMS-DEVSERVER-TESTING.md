# Teams UI — Storybook Preview & Devserver-Only Testing Guide

> **Production & staging guarantee:** All live Teams UI routes, navigation links, and plugin slot mounts are **strictly disabled by default** and cannot appear in production or staging builds. The gate `isTeamsDevUiEnabled()` requires both `import.meta.env.DEV === true` (Vite devserver only) and `VITE_ENABLE_TEAMS_DEV_UI=true`.

## 1. Visual Review in Storybook (Recommended First Step)

Every Teams UI surface is available in Storybook with interactive fixture data covering real operational scenarios (Low-Trust Quarantine Pod, Sales Shared Inbox, People Ops Confidential Team, Project Apollo Deal Room, and Plan-Downgraded Read-Only Enforcement).

Start Storybook from the repo root:

```sh
pnpm --filter @paperclipai/ui storybook
```

Open `http://localhost:6006` and expand:

**Agents and reusable capabilities → Team packages and installation → Teams Access Control**

| Story suite | What to inspect |
| --- | --- |
| **Settings Page** | Default populated list with search & visibility filters, empty state, non-admin viewer without create permission, and plan-downgraded read-only enforcement banner |
| **Team Detail Panel** | Low-Trust Quarantine Pod (3 `low_trust_review` single-team agents), Sales Shared Inbox Team (connectors, `sales/deals` DB, monthly budget), People Ops Confidential Team (with active audited break-glass banner) |
| **Team Dialogs & Break-Glass** | Create Team (auto-slug, color/icon picker, visibility), Edit Team, Add Member with `low_trust_review` single-team conflict warning, Audited Break-Glass confirmation modal, and Active Break-Glass banner |
| **Resource Access Audience Picker** | Reusable Owner Team + Shared Teams widget for Projects, Sales Gmail Connector Grant, Record Database ACL, and Read-Only Downgraded state |

Use Storybook's top toolbar to toggle **Light / Dark theme** and **Mobile / Desktop viewports** while inspecting.

## 2. Running Against a Local or Dedicated Testing Devserver

To test Teams UI surfaces wired against the live Phase 1 Core Teams API (`/api/companies/:companyId/teams/*`) on a local or dedicated testing devserver:

```sh
VITE_ENABLE_TEAMS_DEV_UI=true pnpm dev
```

Or for UI-only devserver iteration pointed at a running Paperclip API server:

```sh
VITE_ENABLE_TEAMS_DEV_UI=true pnpm --filter @paperclipai/ui dev
```

### How the Gate Works

The opt-in check lives in `ui/src/components/teams/featureFlag.ts`:

```ts
export function isTeamsDevUiEnabled(): boolean {
  return Boolean(import.meta.env.DEV && import.meta.env.VITE_ENABLE_TEAMS_DEV_UI === "true");
}
```

- In `pnpm build` / `vite build` (staging and production bundles), `import.meta.env.DEV` is statically `false`, so `isTeamsDevUiEnabled()` always returns `false` even if `VITE_ENABLE_TEAMS_DEV_UI` is set in the environment.
- `ResourceAccessAudienceSlotAdapter` returns `null` whenever `isTeamsDevUiEnabled()` is `false`.
- No Teams route or sidebar item is mounted in production/staging navigation until explicitly promoted in a future release.

## 3. Typed Client & Component Entry Points

- **API client:** `ui/src/api/teams.ts` (`teamsApi.list`, `get` with `?breakGlass=true`, `create`, `update`, `archive`, `listMembers`, `addMember`, `updateMember`, `removeMember`)
- **UI components:** `ui/src/components/teams/` (`TeamsSettingsPage`, `TeamDetailPanel`, `CreateEditTeamDialog`, `AddTeamMemberDialog`, `ResourceAccessAudiencePicker`, `TeamBreakGlassDialog`, `TeamBreakGlassBanner`)
- **Storybook fixtures:** `ui/storybook/fixtures/teams.ts`
