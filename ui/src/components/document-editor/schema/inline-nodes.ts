import { Node, mergeAttributes } from "@tiptap/core";

const chip = { group: "inline", inline: true, atom: true, selectable: true } as const;

function dataAttribute(name: string, fallback: string | null = "") {
  const attribute = `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
  return {
    default: fallback,
    parseHTML: (element: HTMLElement) => element.getAttribute(attribute) ?? fallback,
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes[name] === null ? {} : { [attribute]: String(attributes[name]) },
  };
}

export function formatChipDate(value: string): string {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return value;
  return new Date(year, month - 1, day).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export const DateChip = Node.create({
  name: "dateChip",
  ...chip,
  addAttributes() {
    return {
      date: {
        default: "",
        parseHTML: (element) => element.getAttribute("datetime") ?? "",
        renderHTML: ({ date }) => ({ datetime: date }),
      },
      label: {
        default: null,
        parseHTML: (element) => element.textContent,
        renderHTML: () => ({}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "time[datetime]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["time", mergeAttributes(HTMLAttributes), node.attrs.label ?? formatChipDate(node.attrs.date)];
  },
  renderText({ node }) {
    return node.attrs.label ?? formatChipDate(node.attrs.date);
  },
});

export const DropdownChip = Node.create({
  name: "dropdownChip",
  ...chip,
  addAttributes() {
    return {
      options: {
        default: ["To do", "In progress", "Done"],
        parseHTML: (element) => (element.dataset.dropdown ?? "").split("|").filter(Boolean),
        renderHTML: ({ options }) => ({ "data-dropdown": options.join("|") }),
      },
      value: {
        default: "To do",
        parseHTML: (element) => element.textContent ?? "",
        renderHTML: () => ({}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-dropdown]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes), node.attrs.value];
  },
  renderText({ node }) {
    return node.attrs.value;
  },
});

export const MentionChip = Node.create({
  name: "mentionChip",
  ...chip,
  addAttributes() {
    return {
      href: { default: "" },
      label: {
        default: "",
        parseHTML: (element) => element.textContent ?? "",
        renderHTML: () => ({}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "a[data-mention-chip]", priority: 1100 }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["a", mergeAttributes({ "data-mention-chip": "" }, HTMLAttributes), node.attrs.label];
  },
  renderText({ node }) {
    return node.attrs.label;
  },
});

export const FootnoteReference = Node.create({
  name: "footnoteReference",
  ...chip,
  addAttributes() {
    return { identifier: dataAttribute("identifier") };
  },
  parseHTML() {
    return [{ tag: "sup[data-footnote-reference]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["sup", mergeAttributes({ "data-footnote-reference": "" }, HTMLAttributes)];
  },
});

export const RawInline = Node.create({
  name: "rawInline",
  ...chip,
  addAttributes() {
    return { source: dataAttribute("source") };
  },
  parseHTML() {
    return [{ tag: "span[data-raw-inline]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["span", mergeAttributes({ "data-raw-inline": "" }, HTMLAttributes), node.attrs.source];
  },
  renderText({ node }) {
    return node.attrs.source;
  },
});

export const LineBreak = Node.create({
  name: "hardBreak",
  group: "inline",
  inline: true,
  selectable: false,
  linebreakReplacement: true,
  addAttributes() {
    return { soft: { default: false, rendered: false } };
  },
  parseHTML() {
    return [{ tag: "br" }];
  },
  renderHTML() {
    return ["br"];
  },
  renderText() {
    return "\n";
  },
  addKeyboardShortcuts() {
    const insert = () => this.editor.commands.insertContent({ type: this.name });
    return { "Shift-Enter": insert };
  },
});
