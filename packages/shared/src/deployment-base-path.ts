export function normalizeDeploymentBasePath(value: string | undefined): string {
  const path = (value ?? "").trim();
  const prefix = path === "/" ? "" : path.replace(/\/$/, "");
  if (path.startsWith("//") || (prefix && !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(prefix))) {
    throw new Error("PAPERCLIP_BASE_PATH must be an absolute path such as /paperclip");
  }
  return prefix;
}

// The input is an application-relative path, before the deployment prefix.
export function withDeploymentBasePath(path: string, prefix: string): string {
  if (!prefix || !path.startsWith("/") || /^\/[\\/]/.test(path)) return path;
  return prefix + path;
}

export function stripDeploymentBasePath(path: string, prefix: string): string {
  if (!prefix) return path;
  if (path.startsWith(prefix + "/") && !path.startsWith(prefix + "//")) {
    return path.slice(prefix.length);
  }
  if (path === prefix || path.startsWith(prefix + "?")) return "/" + path.slice(prefix.length);
  return path;
}
