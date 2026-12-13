import type { ConnectionGrantKind } from "./types/tool-access.js";

export function defaultConnectionGrantKind(grantKinds?: readonly ConnectionGrantKind[]): ConnectionGrantKind {
  if (!grantKinds?.length || grantKinds.includes("organization")) return "organization";
  return grantKinds.includes("user") ? "user" : grantKinds[0]!;
}
