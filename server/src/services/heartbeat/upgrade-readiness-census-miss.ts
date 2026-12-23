const transientCensusMisses = new WeakSet<Error>();

export function markTransientUpgradeReadinessCensusMiss(error: Error): void {
  transientCensusMisses.add(error);
}

export function isTransientUpgradeReadinessCensusMiss(error: unknown): boolean {
  return error instanceof Error && transientCensusMisses.has(error);
}
