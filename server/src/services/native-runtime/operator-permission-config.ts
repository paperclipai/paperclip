import { isDeepStrictEqual } from "node:util";

export const OPERATOR_PERMISSION_CONFIG_KEYS = [
  "opencodePermissionMode",
  "opencodePermissionRules",
  "acpxPermissionMode",
] as const;

export function operatorPermissionConfigChanged(
  next: Record<string, unknown> | null | undefined,
  current: Record<string, unknown> | null | undefined,
): boolean {
  return OPERATOR_PERMISSION_CONFIG_KEYS.some(key => !isDeepStrictEqual(next?.[key], current?.[key]));
}
