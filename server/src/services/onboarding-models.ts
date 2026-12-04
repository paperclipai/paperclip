export function onboardingModels(env: Record<string, string | undefined>): Record<string, string[]> {
  const raw = env.PAPERCLIP_ONBOARDING_MODELS;
  if (!raw || raw.length > 8_192) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const entries = Object.entries(value);
    if (entries.length > 16 || entries.some(([harness, models]) =>
      !/^[a-z][a-z0-9_]{0,63}$/.test(harness) || !Array.isArray(models) || !models.length || models.length > 3
      || models.some(model => typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/\[\]-]{0,159}$/.test(model)),
    )) return {};
    return Object.fromEntries(entries.map(([harness, models]) => [harness, [...new Set(models as string[])]]));
  } catch { return {}; }
}
