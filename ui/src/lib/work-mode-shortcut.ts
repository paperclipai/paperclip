export type WorkModePeriodKeyEvent = {
  code?: string;
  ctrlKey?: boolean;
  key?: string;
  metaKey?: boolean;
};

/**
 * Cmd/Ctrl+Period cycles the composer work mode.
 *
 * Match the character before the physical key: on a Dvorak layout Cmd+V is
 * `key: "v"` on the physical Period key, and treating that as the shortcut
 * would swallow paste. iOS Safari with a hardware keyboard can leave `code`
 * empty, so a literal "." still matches. A non-printable `key` (for example
 * "Unidentified" or "") on the physical Period key keeps the shortcut alive
 * on layouts where the character cannot be resolved.
 */
export function isWorkModePeriodShortcut(e: WorkModePeriodKeyEvent): boolean {
  const key = e.key ?? "";
  const isPeriod = key === "." || (e.code === "Period" && [...key].length !== 1);
  return Boolean((e.metaKey || e.ctrlKey) && isPeriod);
}
