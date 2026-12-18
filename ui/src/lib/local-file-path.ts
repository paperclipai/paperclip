const LOCAL_ABSOLUTE_PREFIXES = [
  "/Volumes/",
  "/Users/",
  "/home/",
  "/private/",
  "/tmp/",
  "/var/",
  "/opt/",
  "/mnt/",
  "/media/",
  "/srv/",
  "/root/",
  "/etc/",
  "/usr/",
  "/Applications/",
  "/Library/",
  "/System/",
];

/**
 * True when an href is an absolute local filesystem path rather than a route
 * of the web app. Browsers resolve such an href against the app origin, so a
 * markdown link must not be rendered as a navigable same-origin link.
 */
export function isLocalAbsoluteFilePath(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (trimmed.startsWith("\\\\")) return true;
  return LOCAL_ABSOLUTE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** Best-effort decode for display: href paths arrive percent-encoded from markdown. */
export function decodeLocalFilePath(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}
