import type {
  RenderedRoutineInstructions,
  RoutineTemplateSetupField,
} from "./types.js";

const PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

export function extractRoutineTemplatePlaceholders(instructions: string): string[] {
  const keys = new Set<string>();
  for (const match of instructions.matchAll(PLACEHOLDER_PATTERN)) {
    const key = match[1]?.trim();
    if (key) keys.add(key);
  }
  return Array.from(keys);
}

export function renderRoutineTemplateInstructions(
  instructions: string,
  setupValues: Record<string, string>,
  setupFields?: RoutineTemplateSetupField[],
): RenderedRoutineInstructions {
  const resolved = new Map<string, string>();

  for (const [rawKey, rawVal] of Object.entries(setupValues)) {
    const key = rawKey.trim();
    const val = typeof rawVal === "string" ? rawVal.trim() : "";
    if (key && val.length > 0) {
      resolved.set(key, val);
    }
  }

  for (const field of setupFields ?? []) {
    const explicit = resolved.get(field.key);
    const fallback = field.default?.trim();
    const effectiveValue = explicit ?? (fallback && fallback.length > 0 ? fallback : undefined);

    if (effectiveValue !== undefined) {
      resolved.set(field.key, effectiveValue);
      if (field.type === "select" && field.options && !resolved.has(`${field.key}_label`)) {
        const matchedOption = field.options.find((option) => option.value === effectiveValue);
        if (matchedOption) {
          resolved.set(`${field.key}_label`, matchedOption.label);
        }
      }
    }
  }

  const unresolved = new Set<string>();
  const rendered = instructions.replace(PLACEHOLDER_PATTERN, (fullMatch, rawKey: string) => {
    const key = rawKey.trim();
    const replacement = resolved.get(key);
    if (replacement !== undefined) {
      return replacement;
    }
    unresolved.add(key);
    return fullMatch;
  });

  return {
    rendered,
    unresolvedKeys: Array.from(unresolved),
  };
}
