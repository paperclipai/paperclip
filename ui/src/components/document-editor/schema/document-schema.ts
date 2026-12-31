import { getSchema, type Extensions } from "@tiptap/core";
import { BulletList, ListItem, ListKeymap, OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import Subscript from "@tiptap/extension-subscript";
import Superscript from "@tiptap/extension-superscript";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { Code } from "@tiptap/extension-code";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Document } from "@tiptap/extension-document";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { CellSelection, mergeCells } from "@tiptap/pm/tables";
import StarterKit from "@tiptap/starter-kit";
import { BlockFormat } from "./block-format";
import {
  DocumentBlockquote,
  DocumentImage,
  DocumentVideo,
  FootnoteDefinition,
  RawBlock,
  TableOfContents,
  Toggle,
  ToggleSummary,
} from "./block-nodes";
import { CELL_COLORS, isOneOf } from "./format-options";
import {
  DateChip,
  DropdownChip,
  FootnoteReference,
  LineBreak,
  MentionChip,
  RawInline,
} from "./inline-nodes";
import { HighlightMark, TextColorMark } from "./marks";

const listStyle = {
  marker: { default: null, rendered: false },
  spread: { default: false, rendered: false },
};

const PageDocument = Document.extend({
  addAttributes() {
    return { page: { default: null, rendered: false } };
  },
});

const DocumentListItem = ListItem.extend({
  addAttributes() {
    return {
      checked: {
        default: null,
        parseHTML: (element) =>
          element.dataset.itemChecked === undefined ? null : element.dataset.itemChecked === "true",
        renderHTML: ({ checked }) => (checked === null ? {} : { "data-item-checked": String(checked) }),
      },
    };
  },
});

export const DocumentCodeBlock = CodeBlock.extend({
  addAttributes() {
    return { ...this.parent?.(), meta: { default: null, rendered: false } };
  },
});

const DocumentCode = Code.extend({ excludes: "" });

const cellAttributes = {
  align: {
    default: null,
    parseHTML: (element: HTMLElement) => element.dataset.align ?? element.getAttribute("align"),
    renderHTML: ({ align }: Record<string, unknown>) => (align ? { "data-align": align } : {}),
  },
  color: {
    default: null,
    parseHTML: (element: HTMLElement) =>
      isOneOf(CELL_COLORS, element.dataset.color) ? element.dataset.color : null,
    renderHTML: ({ color }: Record<string, unknown>) => (color ? { "data-color": color } : {}),
  },
};

const DocumentBulletList = BulletList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...listStyle };
  },
});

const DocumentOrderedList = OrderedList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...listStyle };
  },
});

const DocumentTaskList = TaskList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...listStyle };
  },
});

const DocumentTable = Table.extend({
  addCommands() {
    const commands = this.parent?.();
    return {
      ...commands,
      mergeCells: () => ({ state, tr, dispatch }) => {
        if (!mergeCells(state)) return false;
        if (!dispatch || !(tr.selection instanceof CellSelection)) return true;
        const cells: { cell: ProseMirrorNode; position: number }[] = [];
        tr.selection.forEachCell((cell, position) => cells.push({ cell, position }));
        cells.sort((left, right) => left.position - right.position);
        const { hardBreak, paragraph } = state.schema.nodes;
        const lines = cells.map(({ cell }) => cell.firstChild!.content).filter(({ size }) => size > 0);
        const merged = lines.reduce(
          (text, line) => (text.size > 0 ? text.append(Fragment.from(hardBreak!.create())).append(line) : line),
          Fragment.empty,
        );
        for (const [index, { cell, position }] of [...cells.entries()].reverse()) {
          const content = index === 0 ? merged : Fragment.empty;
          tr.replaceWith(position + 1, position + 1 + cell.content.size, paragraph!.create(cell.firstChild!.attrs, content));
        }
        return mergeCells(EditorState.create({ doc: tr.doc, selection: tr.selection }), (merge) => {
          for (const step of merge.steps) tr.step(step);
          tr.setSelection(CellSelection.create(tr.doc, merge.selection.from - 1));
        });
      },
    };
  },
});

const DocumentTableCell = TableCell.extend({
  content: "paragraph",
  addAttributes() {
    return { ...this.parent?.(), ...cellAttributes };
  },
});

const DocumentTableHeader = TableHeader.extend({
  content: "paragraph",
  addAttributes() {
    return { ...this.parent?.(), ...cellAttributes };
  },
});

export interface DocumentSchemaExtensionOptions {
  replacements?: Extensions;
}

export function documentSchemaExtensions({ replacements = [] }: DocumentSchemaExtensionOptions = {}): Extensions {
  const replaced = new Set(replacements.map((extension) => extension.name));
  const base: Extensions = [
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      listKeymap: false,
      hardBreak: false,
      code: false,
      codeBlock: false,
      document: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: { openOnClick: false, autolink: true, defaultProtocol: "https", HTMLAttributes: { rel: "noopener noreferrer" } },
      trailingNode: false,
      dropcursor: { width: 2, class: "document-drop-cursor", color: false },
    }),
    PageDocument,
    DocumentCode,
    DocumentCodeBlock,
    BlockFormat,
    DocumentBulletList,
    DocumentOrderedList,
    DocumentListItem,
    ListKeymap,
    DocumentTaskList,
    TaskItem.configure({ nested: true }),
    DocumentTable.configure({ resizable: true, cellMinWidth: 48, lastColumnResizable: true }),
    TableRow,
    DocumentTableCell,
    DocumentTableHeader,
    DocumentBlockquote,
    Toggle,
    ToggleSummary,
    FootnoteDefinition,
    FootnoteReference,
    TableOfContents,
    RawBlock,
    RawInline,
    DocumentImage,
    DocumentVideo,
    DateChip,
    DropdownChip,
    MentionChip,
    LineBreak,
    TextColorMark,
    HighlightMark,
    Subscript,
    Superscript.extend({
      parseHTML() {
        return [{ tag: "sup:not([data-footnote-reference])" }];
      },
    }),
  ];
  return [...base.filter((extension) => !replaced.has(extension.name)), ...replacements];
}

export const documentSchema = getSchema(documentSchemaExtensions());
