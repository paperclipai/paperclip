import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

const TASK_REFERENCE = /(?<![\w/-])([A-Z][A-Z0-9]*)-\d+(?![\w-])/g;

interface ReferenceOptions {
  taskPrefixes: () => readonly string[] | undefined;
}

function referenceDecorations(doc: ProseMirrorNode, prefixes: ReadonlySet<string>): DecorationSet {
  const decorations: Decoration[] = [];
  const footnotes = new Map<string, number>();
  doc.descendants((node, position, parent) => {
    if (node.type.name === "footnoteReference") {
      const identifier = String(node.attrs.identifier);
      if (!footnotes.has(identifier)) footnotes.set(identifier, footnotes.size + 1);
      decorations.push(
        Decoration.node(position, position + node.nodeSize, { "data-footnote-number": String(footnotes.get(identifier)) }),
      );
    }
    if (!node.isText || prefixes.size === 0 || parent?.type.spec.code) return true;
    if (node.marks.some((mark) => mark.type.name === "code" || mark.type.name === "link")) return true;
    for (const match of node.text!.matchAll(TASK_REFERENCE)) {
      if (!prefixes.has(match[1]!)) continue;
      const from = position + match.index;
      decorations.push(
        Decoration.inline(from, from + match[0].length, {
          class: "document-task-reference",
          "data-href": `/issues/${match[0]}`,
        }),
      );
    }
    return true;
  });
  doc.forEach((node, position) => {
    if (node.type.name !== "footnoteDefinition") return;
    const number = footnotes.get(String(node.attrs.identifier));
    decorations.push(
      Decoration.node(position, position + node.nodeSize, { "data-footnote-number": number ? String(number) : "?" }),
    );
  });
  return DecorationSet.create(doc, decorations);
}

const referencesKey = new PluginKey<DecorationSet>("documentReferences");

export const DocumentReferences = Extension.create<ReferenceOptions>({
  name: "documentReferences",
  addOptions() {
    return { taskPrefixes: () => undefined };
  },
  addProseMirrorPlugins() {
    const build = (doc: ProseMirrorNode) =>
      referenceDecorations(doc, new Set((this.options.taskPrefixes() ?? []).map((prefix) => prefix.toUpperCase())));
    return [
      new Plugin<DecorationSet>({
        key: referencesKey,
        state: {
          init: (_config, { doc }) => build(doc),
          apply: (transaction, previous) =>
            transaction.docChanged || transaction.getMeta(referencesKey) ? build(transaction.doc) : previous,
        },
        props: { decorations: (state) => referencesKey.getState(state) },
      }),
    ];
  },
});
