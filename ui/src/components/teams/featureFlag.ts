/**
 * Devserver-only opt-in gate for live Teams UI surfaces.
 *
 * Production and staging builds always evaluate `import.meta.env.DEV` to
 * `false`, keeping all Teams navigation, routes, and slot mounts completely
 * disabled outside explicit local/testing devservers.
 */
export function isTeamsDevUiEnabled(): boolean {
  return Boolean(import.meta.env.DEV && import.meta.env.VITE_ENABLE_TEAMS_DEV_UI === "true");
}
