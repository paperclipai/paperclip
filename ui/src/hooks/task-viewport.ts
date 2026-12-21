// A document-level :has() can recalculate the entire thread when an
// unrelated subtree changes. Track only mounted task shells and their
// viewport flags. The loading shell and the task can overlap during swaps.
const locks = new WeakMap<HTMLElement, Set<symbol>>();

export function bindTaskViewport(node: HTMLDivElement | null) {
  const shell = node?.closest<HTMLElement>(".paperclip-app-shell");
  if (!node || !shell) return;
  const root = node.ownerDocument.documentElement;
  const owners = locks.get(root) ?? new Set<symbol>();
  locks.set(root, owners);
  const owner = Symbol();
  function setLock(active: boolean) {
    if (active) owners.add(owner);
    else owners.delete(owner);
    root.toggleAttribute("data-fixed-task-viewport", owners.size > 0);
  }
  const sync = () => setLock(
    (shell.dataset.keyboardOpen === "true" && node.matches("[data-task-chat-shell], [data-classic-task-shell]")) ||
    (shell.dataset.mobile === "true" && node.hasAttribute("data-task-chat-shell")),
  );
  const observer = new MutationObserver(sync);
  observer.observe(shell, { attributeFilter: ["data-mobile", "data-keyboard-open"] });
  observer.observe(node, { attributeFilter: ["data-task-chat-shell", "data-classic-task-shell"] });
  sync();
  return () => {
    observer.disconnect();
    setLock(false);
  };
}
