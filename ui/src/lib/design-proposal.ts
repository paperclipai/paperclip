// Proposal tokens also apply to menus portaled outside the story wrapper.
// Several stories can share one document in the docs view.
const owners = new WeakMap<Document, Set<HTMLElement>>();

export function bindDesignProposal(node: HTMLElement | null) {
  if (!node) return;
  const doc = node.ownerDocument;
  const active = owners.get(doc) ?? new Set<HTMLElement>();
  owners.set(doc, active);
  active.add(node);
  doc.documentElement.toggleAttribute("data-design-proposal", true);
  return () => {
    active.delete(node);
    if (!active.size) doc.documentElement.removeAttribute("data-design-proposal");
  };
}
