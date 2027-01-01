export function committedSdkPublicInputs<T extends { inputs: Record<string, string> }>(
  root: string,
  registry: T,
  revision?: string,
): Omit<T, "inputs"> & { inputs: Record<string, string> };
