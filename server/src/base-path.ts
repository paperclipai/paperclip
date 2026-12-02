const SEGMENT = /^[A-Za-z0-9._~-]+$/;
const RESERVED_FIRST_SEGMENT = new Set([
  "api",
  "assets",
  "fonts",
  "mcp",
  "dot-mcp",
  ".well-known",
  "_plugins",
]);

export class InvalidBasePathError extends Error {
  constructor(value: string, reason: string) {
    super(`Invalid base path ${JSON.stringify(value)}: ${reason}`);
    this.name = "InvalidBasePathError";
  }
}

export function resolveBasePath(raw: string | undefined): string {
  if (typeof raw !== "string") return "";

  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return "";

  const segments = trimmed.split("/").filter((segment) => segment !== "");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new InvalidBasePathError(raw, "a relative segment is not allowed");
    }
    if (!SEGMENT.test(segment)) {
      throw new InvalidBasePathError(
        raw,
        "a segment may contain only letters, digits, dot, dash, underscore and tilde",
      );
    }
  }

  if (segments.length === 0) return "";

  if (RESERVED_FIRST_SEGMENT.has(segments[0].toLowerCase())) {
    throw new InvalidBasePathError(
      raw,
      `"${segments[0]}" is a path the server already serves at the site root`,
    );
  }

  return `/${segments.join("/")}`;
}

export function resolveConfiguredBasePath(): string {
  return resolveBasePath(process.env.PAPERCLIP_BASE_PATH);
}
