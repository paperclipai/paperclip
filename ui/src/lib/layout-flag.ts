// A loading view and its replacement can both own a layout flag during navigation.
// Keep the flags on the nearest shell so unrelated subtree edits stay local.
const owners = new WeakMap<HTMLElement, Map<string, Set<symbol>>>();

export function layoutFlag(target: HTMLElement, name: string) {
  const flags = owners.get(target) ?? new Map<string, Set<symbol>>();
  owners.set(target, flags);
  const active = flags.get(name) ?? new Set<symbol>();
  flags.set(name, active);
  const owner = Symbol();
  return (enabled: boolean) => {
    if (enabled) active.add(owner);
    else active.delete(owner);
    target.toggleAttribute(name, active.size > 0);
  };
}

function bindLayout(node: HTMLElement | null, name: string) {
  const shell = node?.closest<HTMLElement>(".paperclip-app-shell");
  if (!shell) return;
  const set = layoutFlag(shell, name);
  set(true);
  return () => set(false);
}

export function bindOrgLayout(node: HTMLDivElement | null) {
  return bindLayout(node, "data-layout-org");
}

export function bindScrubLayout(thread: HTMLElement) {
  return bindLayout(thread, "data-layout-scrub");
}
