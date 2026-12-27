import { layoutFlag } from "../lib/layout-flag";

export function bindTaskViewport(node: HTMLDivElement | null) {
  const shell = node?.closest<HTMLElement>(".paperclip-app-shell");
  if (!node || !shell) return;
  const setLock = layoutFlag(node.ownerDocument.documentElement, "data-fixed-task-viewport");
  const setChat = layoutFlag(shell, "data-layout-chat");
  const setClassic = layoutFlag(shell, "data-layout-classic");
  const sync = () => {
    const chat = node.hasAttribute("data-task-chat-shell");
    const classic = node.hasAttribute("data-classic-task-shell");
    setChat(chat);
    setClassic(classic);
    setLock(
      (shell.dataset.keyboardOpen === "true" && (chat || classic)) ||
      (shell.dataset.mobile === "true" && chat),
    );
  };
  const observer = new MutationObserver(sync);
  observer.observe(shell, { attributeFilter: ["data-mobile", "data-keyboard-open"] });
  observer.observe(node, { attributeFilter: ["data-task-chat-shell", "data-classic-task-shell"] });
  sync();
  return () => {
    observer.disconnect();
    setChat(false);
    setClassic(false);
    setLock(false);
  };
}
