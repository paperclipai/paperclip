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

export function isLocalAbsoluteFilePath(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim().replace(/%5c/gi, "\\");
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (trimmed.startsWith("\\") || trimmed.startsWith("file://")) return true;
  return LOCAL_ABSOLUTE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function decodeLocalFilePath(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}
