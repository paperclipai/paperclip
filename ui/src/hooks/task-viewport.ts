import { layoutFlag } from "../lib/layout-flag";

export function bindTaskViewport(node: HTMLDivElement | null) {
  const shell = node?.closest<HTMLElement>(".paperclip-app-shell");
  if (!node || !shell) return;
  const setLock = layoutFlag(node.ownerDocument.documentElement, "data-fixed-task-viewport");
  const setChat = layoutFlag(shell, "data-layout-chat");
  const sync = () => {
    const chat = node.hasAttribute("data-task-chat-shell");
    setChat(chat);
    setLock(
      (shell.dataset.keyboardOpen === "true" && chat) ||
      (shell.dataset.mobile === "true" && chat),
    );
  };
  const observer = new MutationObserver(sync);
  observer.observe(shell, { attributeFilter: ["data-mobile", "data-keyboard-open"] });
  observer.observe(node, { attributeFilter: ["data-task-chat-shell"] });
  sync();
  return () => {
    observer.disconnect();
    setChat(false);
    setLock(false);
  };
}
