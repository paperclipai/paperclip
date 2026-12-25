import {
  ANALYTICS_MASK_CLASS,
  ANALYTICS_MASK_TEXT_SELECTOR,
  ANALYTICS_NO_CAPTURE_CLASS,
  ANALYTICS_WORK_CONTENT_CLASS,
  REPLAY_WORK_CONTENT_ATTRIBUTE,
  redactReplaySecrets,
} from "./privacy";

const BLOCK_SELECTOR = `.${ANALYTICS_NO_CAPTURE_CLASS}`;
const STRICT_MASK_SELECTOR = [
  ...ANALYTICS_MASK_CLASS.split(" "),
  ANALYTICS_NO_CAPTURE_CLASS,
].map((name) => `.${name}`).concat("[contenteditable]:not([contenteditable=\"false\"])").join(", ");

/** One mask character for each character that is not white space, like the recorder. */
export const stars = (text: string) => text.replace(/\S/g, "*");

/** Simulates the analytics plugin's replay masking rules over Core DOM privacy markers. */
export function simulateReplayTextMask(text: string, element?: HTMLElement | null): string {
  const nearest = element?.closest?.(ANALYTICS_MASK_TEXT_SELECTOR);
  if (
    element
    && nearest
    && nearest.classList.contains(ANALYTICS_WORK_CONTENT_CLASS)
    && !nearest.matches(STRICT_MASK_SELECTOR)
    && nearest.ownerDocument?.documentElement?.getAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE) === "visible"
  ) {
    return redactReplaySecrets(text);
  }
  return stars(text);
}

export function recordedTextNode(node: Text): string {
  const parent = node.parentElement;
  if (parent?.closest(BLOCK_SELECTOR)) return "";
  if (parent?.closest(ANALYTICS_MASK_TEXT_SELECTOR)) return simulateReplayTextMask(node.data, parent);
  return node.data;
}

/** Renders `html` and returns what a replay records for the text node that holds `text`. */
export function recordedTextOf(html: string, text: string, record: (node: Text) => string = recordedTextNode): string {
  document.body.innerHTML = html;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.data.includes(text)) return record(node);
  }
  throw new Error(`text not rendered: ${text}`);
}

export function recordedText(root: Node = document.body): string {
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = "";
  while (walker.nextNode()) text += recordedTextNode(walker.currentNode as Text);
  return text;
}

export function replayLeaks(sensitive: string, root: Node = document.body): { rendered: boolean; recorded: boolean } {
  return {
    rendered: (root.textContent ?? "").includes(sensitive),
    recorded: recordedText(root).includes(sensitive),
  };
}

export function isBlockedFromReplay(sensitive: string, root: Node = document.body): boolean {
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let found = false;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.data.includes(sensitive)) continue;
    found = true;
    if (!node.parentElement?.closest(BLOCK_SELECTOR)) return false;
  }
  return found;
}
