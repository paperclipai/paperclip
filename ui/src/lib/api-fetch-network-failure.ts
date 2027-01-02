const failures = new WeakSet<object>();

export function markApiFetchNetworkFailure(value: unknown): void {
  if (typeof value === "object" && value !== null) failures.add(value);
}

export function isApiFetchNetworkFailure(value: unknown): boolean {
  return typeof value === "object" && value !== null && failures.has(value);
}
