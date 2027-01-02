const prefixes = ["work_product:", "work-product:", "artifact:"] as const;

export function parseWorkProductReference(ref: string): string | undefined {
  const prefix = prefixes.find(value => ref.startsWith(value));
  return prefix === undefined ? undefined : ref.slice(prefix.length);
}

export function workProductReferenceForms(id: string): string[] {
  return prefixes.map(prefix => `${prefix}${id}`);
}
