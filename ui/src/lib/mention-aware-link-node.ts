import { setDOMUnmanaged, type EditorConfig } from "lexical";
import { parseMentionChipHref } from "./mention-chips";
import {
  LinkNode,
  type LinkAttributes,
  type SerializedLinkNode,
} from "@lexical/link";

const CUSTOM_MENTION_URL_RE = /^(agent|project|user|skill|routine):\/\//;

export class MentionAwareLinkNode extends LinkNode {
  static getType(): string {
    return "mention-aware-link";
  }

  static clone(node: MentionAwareLinkNode): MentionAwareLinkNode {
    return new MentionAwareLinkNode(
      node.getURL(),
      {
        rel: node.getRel(),
        target: node.getTarget(),
        title: node.getTitle(),
      },
      node.getKey(),
    );
  }

  static importJSON(serializedNode: SerializedLinkNode): MentionAwareLinkNode {
    return new MentionAwareLinkNode(
      serializedNode.url ?? "",
      {
        rel: serializedNode.rel ?? null,
        target: serializedNode.target ?? null,
        title: serializedNode.title ?? null,
      },
    );
  }

  constructor(url?: string, attributes?: LinkAttributes, key?: string) {
    super(url, attributes, key);
  }

  createDOM(config: EditorConfig) {
    const link = super.createDOM(config);
    const mention = parseMentionChipHref(this.getURL());
    if (mention && mention.kind !== "skill" && mention.kind !== "routine") {
      // Mount the display slot before Lexical observes the link. Adding it
      // afterwards makes Lexical reset the caret on every mention insertion.
      const display = document.createElement("span");
      display.dataset.mentionDisplay = "";
      setDOMUnmanaged(display);
      link.append(display);
    }
    return link;
  }

  getDOMSlot(link: HTMLElement) {
    const slot = super.getDOMSlot(link);
    const display = link.lastElementChild;
    return display?.hasAttribute("data-mention-display") ? slot.withBefore(display) : slot;
  }

  sanitizeUrl(url: string): string {
    if (CUSTOM_MENTION_URL_RE.test(url)) return url;
    return super.sanitizeUrl(url);
  }
}

type MentionAwareLinkSource = Pick<LinkNode, "getURL" | "getRel" | "getTarget" | "getTitle">;

export function getMentionAwareLinkNodeInit(node: MentionAwareLinkSource) {
  return {
    url: node.getURL(),
    attributes: {
      rel: node.getRel(),
      target: node.getTarget(),
      title: node.getTitle(),
    },
  };
}

export const mentionAwareLinkNodeReplacement = {
  replace: LinkNode,
  with: (node: LinkNode) => {
    const { url, attributes } = getMentionAwareLinkNodeInit(node);
    return new MentionAwareLinkNode(url, attributes);
  },
  withKlass: MentionAwareLinkNode,
} as const;
