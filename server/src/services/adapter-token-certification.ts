export const adapterTokenEvidence: Readonly<Record<string, string>> = Object.freeze({});

export function adapterTokenAccounting(adapterType: string, basis: unknown, complete: boolean) {
  if (basis !== "per_run") return {};
  return Object.hasOwn(adapterTokenEvidence, adapterType) && complete
    ? { accountingVersion: "per-run/v1", usageCompleteness: "complete" }
    : { accountingVersion: "adapter-reported/v1", usageCompleteness: complete ? "unverified" : "partial" };
}
