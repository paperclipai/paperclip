import type { AdapterEnvironmentTestResult } from "@paperclipai/shared";

export async function selectOnboardingModel(input: {
  explicitModel?: string;
  candidates?: string[];
  signal: AbortSignal;
  isCurrent: () => boolean;
  probe: (model: string) => Promise<AdapterEnvironmentTestResult>;
}): Promise<{ model: string; result: AdapterEnvironmentTestResult } | null> {
  const explicit = input.explicitModel?.trim();
  const candidates = explicit ? [explicit] : [...new Set(input.candidates?.slice(0, 3) ?? [])];
  if (!candidates.length) candidates.push("");
  for (let index = 0; index < candidates.length; index++) {
    input.signal.throwIfAborted();
    if (!input.isCurrent()) return null;
    const model = candidates[index]!;
    const result = await input.probe(model);
    input.signal.throwIfAborted();
    if (!input.isCurrent()) return null;
    const errors = result.checks.filter(check => check.level === "error");
    const modelRefused = result.status === "fail" && errors.length > 0
      && errors.every(check => /_hello_probe_model_unavailable$/.test(check.code));
    if (!modelRefused || index === candidates.length - 1) return { model, result };
  }
  return null;
}
