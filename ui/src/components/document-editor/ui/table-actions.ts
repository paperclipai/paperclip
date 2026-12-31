import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { CellSelection, TableMap } from "@tiptap/pm/tables";

export interface TableTarget {
  table: ProseMirrorNode;
  position: number;
  map: TableMap;
}

export function tableAt(editor: Editor, position: number): TableTarget | null {
  const table = editor.state.doc.nodeAt(position);
  return table?.type.name === "table" ? { table, position, map: TableMap.get(table) } : null;
}

export function selectCells(editor: Editor, target: TableTarget, axis: "row" | "column", index: number) {
  const { map, position } = target;
  const start = position + 1;
  const firstCell = axis === "row" ? map.map[index * map.width]! : map.map[index]!;
  const lastCell = axis === "row"
    ? map.map[index * map.width + map.width - 1]!
    : map.map[(map.height - 1) * map.width + index]!;
  const { doc } = editor.state;
  const selection = axis === "row"
    ? CellSelection.rowSelection(doc.resolve(start + firstCell), doc.resolve(start + lastCell))
    : CellSelection.colSelection(doc.resolve(start + firstCell), doc.resolve(start + lastCell));
  editor.view.dispatch(editor.state.tr.setSelection(selection));
}

export function canSortColumn(target: TableTarget): boolean {
  let body = 0;
  let hasSpans = false;
  target.table.forEach((row) => {
    if (row.firstChild?.type.name !== "tableHeader" || row.lastChild?.type.name !== "tableHeader") body += 1;
    row.forEach((cell) => {
      if (cell.attrs.rowspan > 1 || cell.attrs.colspan > 1) hasSpans = true;
    });
  });
  return body > 1 && !hasSpans;
}

export function sortColumn(editor: Editor, target: TableTarget, column: number, direction: 1 | -1) {
  const header: ProseMirrorNode[] = [];
  const body: ProseMirrorNode[] = [];
  target.table.forEach((row, _offset, index) => {
    const isHeader = index === 0 && row.firstChild?.type.name === "tableHeader" && row.lastChild?.type.name === "tableHeader";
    (isHeader ? header : body).push(row);
  });
  const text = (row: ProseMirrorNode) => row.child(column).textContent.trim();
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  body.sort((left, right) => {
    const a = text(left);
    const b = text(right);
    if (!a || !b) return a ? -1 : b ? 1 : 0;
    return direction * collator.compare(a, b);
  });
  const { position, table } = target;
  editor.view.dispatch(editor.state.tr.replaceWith(position + 1, position + table.nodeSize - 1, [...header, ...body]));
}

export function moveLine(editor: Editor, target: TableTarget, axis: "row" | "column", index: number, delta: 1 | -1) {
  const { table, position } = target;
  const swap = <T,>(items: T[]) => {
    const next = [...items];
    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
    return next;
  };
  const rows: ProseMirrorNode[] = [];
  table.forEach((row) => {
    if (axis === "row") {
      rows.push(row);
      return;
    }
    const cells: ProseMirrorNode[] = [];
    row.forEach((cell) => cells.push(cell));
    rows.push(row.type.create(row.attrs, swap(cells)));
  });
  const next = axis === "row" ? swap(rows) : rows;
  editor.view.dispatch(editor.state.tr.replaceWith(position + 1, position + table.nodeSize - 1, next));
}

