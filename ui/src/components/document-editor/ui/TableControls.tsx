import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { CellSelection } from "@tiptap/pm/tables";
import {
  ArrowDown,
  ArrowDownAZ,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpAZ,
  Combine,
  GripHorizontal,
  GripVertical,
  Heading,
  MessageSquarePlus,
  Palette,
  Plus,
  Split,
  Trash2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { runTableAction } from "../extensions/document-keymap";
import { CELL_COLORS } from "../schema/format-options";
import { canSortColumn, hasMergedCells, moveLine, selectCells, sortColumn, tableAt } from "./table-actions";

interface Line {
  start: number;
  size: number;
}

interface TableLayout {
  position: number;
  top: number;
  left: number;
  width: number;
  height: number;
  rows: Line[];
  columns: Line[];
}

function measureTable(editor: Editor, table: HTMLTableElement, host: HTMLElement): TableLayout | null {
  const position = editor.view.posAtDOM(table, 0);
  const $anchor = editor.state.doc.resolve(position);
  let tablePosition = -1;
  for (let depth = $anchor.depth; depth > 0; depth -= 1) {
    if ($anchor.node(depth).type.name === "table") tablePosition = $anchor.before(depth);
  }
  if (tablePosition === -1 && editor.state.doc.nodeAt(position)?.type.name === "table") tablePosition = position;
  const target = tablePosition === -1 ? null : tableAt(editor, tablePosition);
  if (!target) return null;
  const origin = host.getBoundingClientRect();
  const wrapper = (table.closest(".tableWrapper") ?? table).getBoundingClientRect();
  const bounds = table.getBoundingClientRect();
  const rows = Array.from(table.rows).map((row) => {
    const rect = row.getBoundingClientRect();
    return { start: rect.top - origin.top, size: rect.height };
  });
  const edges = Array.from({ length: target.map.width }, (_, column) => {
    const cells = Array.from(table.rows).flatMap((row) => Array.from(row.cells));
    let match: DOMRect | null = null;
    for (const cell of cells) {
      if (cell.colSpan > 1) continue;
      const cellPosition = editor.view.posAtDOM(cell, 0);
      const resolved = editor.state.doc.resolve(cellPosition);
      for (let depth = resolved.depth; depth > 0; depth -= 1) {
        const name = resolved.node(depth).type.name;
        if (name !== "tableCell" && name !== "tableHeader") continue;
        const offset = resolved.before(depth) - target.position - 1;
        if (target.map.findCell(offset).left === column) match = cell.getBoundingClientRect();
        break;
      }
      if (match) break;
    }
    return match ? { start: match.left - origin.left, size: match.width } : { start: 0, size: 0 };
  });
  return {
    position: target.position,
    top: bounds.top - origin.top,
    left: wrapper.left - origin.left,
    width: Math.min(bounds.width, wrapper.width),
    height: bounds.height,
    rows,
    columns: edges.map((edge) =>
      edge.start + edge.size / 2 < wrapper.left - origin.left || edge.start + edge.size / 2 > wrapper.right - origin.left
        ? { ...edge, size: 0 }
        : edge,
    ),
  };
}

function CellItems({ editor }: { editor: Editor }) {
  const chain = () => editor.chain().focus();
  const hasCells = editor.state.selection instanceof CellSelection;
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger><Palette className="size-4" aria-hidden />Cell color</DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <div className="grid grid-cols-5 gap-1 p-1">
            {[null, ...CELL_COLORS].map((color) => (
              <DropdownMenuItem
                key={color ?? "none"}
                aria-label={color ?? "No color"}
                title={color ?? "No color"}
                data-color={color ?? undefined}
                className="document-color-swatch is-highlight size-8 justify-center p-0"
                onSelect={() => chain().setCellAttribute("color", color).run()}
              >
                {color ? "" : "–"}
              </DropdownMenuItem>
            ))}
          </div>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger><ArrowRight className="size-4" aria-hidden />Align text</DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          {(["left", "center", "right"] as const).map((align) => (
            <DropdownMenuItem key={align} onSelect={() => chain().setCellAttribute("align", align === "left" ? null : align).run()}>
              {align[0]!.toUpperCase() + align.slice(1)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {hasCells && editor.can().mergeCells() ? (
        <DropdownMenuItem onSelect={() => chain().mergeCells().run()}><Combine className="size-4" aria-hidden />Merge cells</DropdownMenuItem>
      ) : null}
      {editor.can().splitCell() ? (
        <DropdownMenuItem onSelect={() => chain().splitCell().run()}><Split className="size-4" aria-hidden />Split cell</DropdownMenuItem>
      ) : null}
    </>
  );
}

function LineMenu({
  editor,
  axis,
  index,
  count,
  position,
  onOpenChange,
  children,
}: {
  editor: Editor;
  axis: "row" | "column";
  index: number;
  count: number;
  position: number;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const isRow = axis === "row";
  const target = tableAt(editor, position);
  const canMove = target !== null && !hasMergedCells(target);
  const name = isRow ? "row" : "column";
  const withTarget = (run: (current: NonNullable<typeof target>) => void) => () => {
    const current = tableAt(editor, position);
    if (current) run(current);
  };
  return (
    <DropdownMenu
      modal={false}
      onOpenChange={(open) => {
        onOpenChange(open);
        const current = tableAt(editor, position);
        if (open && current) selectCells(editor, current, axis, index);
      }}
    >
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side={isRow ? "right" : "bottom"}
        className="w-60"
        data-document-floating=""
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          editor.commands.focus();
        }}
      >
        <DropdownMenuItem onSelect={() => runTableAction(editor, isRow ? "addRowBefore" : "addColumnBefore")}>
          {isRow ? <ArrowUp className="size-4" aria-hidden /> : <ArrowLeft className="size-4" aria-hidden />}
          {isRow ? "Insert row above" : "Insert column left"}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => runTableAction(editor, isRow ? "addRowAfter" : "addColumnAfter")}>
          {isRow ? <ArrowDown className="size-4" aria-hidden /> : <ArrowRight className="size-4" aria-hidden />}
          {isRow ? "Insert row below" : "Insert column right"}
        </DropdownMenuItem>
        {index > 0 && canMove ? (
          <DropdownMenuItem onSelect={withTarget((current) => moveLine(editor, current, axis, index, -1))}>
            {isRow ? "Move up" : "Move left"}
          </DropdownMenuItem>
        ) : null}
        {index < count - 1 && canMove ? (
          <DropdownMenuItem onSelect={withTarget((current) => moveLine(editor, current, axis, index, 1))}>
            {isRow ? "Move down" : "Move right"}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        {!isRow && target && canSortColumn(target) ? (
          <>
            <DropdownMenuItem onSelect={withTarget((current) => sortColumn(editor, current, index, 1))}>
              <ArrowDownAZ className="size-4" aria-hidden />Sort column ascending
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={withTarget((current) => sortColumn(editor, current, index, -1))}>
              <ArrowUpAZ className="size-4" aria-hidden />Sort column descending
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        {index === 0 ? (
          <DropdownMenuItem
            onSelect={() => (isRow ? editor.chain().focus().toggleHeaderRow().run() : editor.chain().focus().toggleHeaderColumn().run())}
          >
            <Heading className="size-4" aria-hidden />{`Header ${name}`}
          </DropdownMenuItem>
        ) : null}
        <CellItems editor={editor} />
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => runTableAction(editor, isRow ? "deleteRow" : "deleteColumn")}>
          <Trash2 className="size-4" aria-hidden />{`Delete ${name}`}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => editor.chain().focus().deleteTable().run()}>
          <Trash2 className="size-4" aria-hidden />Delete table
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TableControls({
  editor,
  host,
  onComment,
}: {
  editor: Editor;
  host: HTMLElement;
  onComment?: (position: number) => void;
}) {
  const [layout, setLayout] = useState<TableLayout | null>(null);
  const [cellMenu, setCellMenu] = useState<{ left: number; top: number } | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const openMenus = useRef(0);

  useEffect(() => {
    const measure = () => {
      const table = tableRef.current;
      if (!table?.isConnected || editor.isDestroyed) {
        tableRef.current = null;
        setLayout(null);
        return;
      }
      setLayout(measureTable(editor, table, host));
    };
    const onMove = (event: PointerEvent) => {
      if (openMenus.current > 0 || event.buttons > 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-document-table-controls]")) return;
      const wrapper = target?.closest<HTMLElement>(".ProseMirror .tableWrapper");
      const table = wrapper?.querySelector("table") ?? null;
      if (!table && tableRef.current) {
        const bounds = tableRef.current.getBoundingClientRect();
        const isNear = event.clientX > bounds.left - 28 && event.clientX < bounds.right + 32
          && event.clientY > bounds.top - 28 && event.clientY < bounds.bottom + 32;
        if (isNear) return;
      }
      if (table === tableRef.current) return;
      tableRef.current = table;
      measure();
    };
    const onContextMenu = (event: MouseEvent) => {
      const cell = event.target instanceof Element ? event.target.closest("td, th") : null;
      if (!cell || !editor.view.dom.contains(cell)) return;
      event.preventDefault();
      setCellMenu({ left: event.clientX, top: event.clientY });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.shiftKey && event.key === "F10") || !editor.isActive("table")) return;
      event.preventDefault();
      const coordinates = editor.view.coordsAtPos(editor.state.selection.from);
      setCellMenu({ left: coordinates.left, top: coordinates.bottom });
    };
    const onUpdate = () => {
      if (tableRef.current) requestAnimationFrame(measure);
    };
    host.addEventListener("pointermove", onMove);
    editor.view.dom.addEventListener("contextmenu", onContextMenu);
    editor.view.dom.addEventListener("keydown", onKeyDown);
    editor.on("update", onUpdate);
    window.addEventListener("resize", onUpdate);
    const { dom } = editor.view;
    return () => {
      host.removeEventListener("pointermove", onMove);
      dom.removeEventListener("contextmenu", onContextMenu);
      dom.removeEventListener("keydown", onKeyDown);
      editor.off("update", onUpdate);
      window.removeEventListener("resize", onUpdate);
    };
  }, [editor, host]);

  const trackMenu = (open: boolean) => {
    openMenus.current = Math.max(0, openMenus.current + (open ? 1 : -1));
  };
  const addAtEnd = (axis: "row" | "column") => {
    const target = layout ? tableAt(editor, layout.position) : null;
    if (!target) return;
    selectCells(editor, target, axis, (axis === "row" ? target.map.height : target.map.width) - 1);
    runTableAction(editor, axis === "row" ? "addRowAfter" : "addColumnAfter");
  };

  return (
    <>
      {layout ? (
        <div data-document-table-controls="" contentEditable={false}>
          {layout.rows.map((row, index) => (
            <LineMenu key={`row-${index}`} editor={editor} axis="row" index={index} count={layout.rows.length} position={layout.position} onOpenChange={trackMenu}>
              <button
                type="button"
                aria-label={`Row ${index + 1} actions`}
                className="document-table-handle is-row"
                style={{ top: row.start + row.size / 2, left: layout.left }}
              >
                <GripVertical aria-hidden />
              </button>
            </LineMenu>
          ))}
          {layout.columns.map((column, index) => column.size > 0 ? (
            <LineMenu key={`column-${index}`} editor={editor} axis="column" index={index} count={layout.columns.length} position={layout.position} onOpenChange={trackMenu}>
              <button
                type="button"
                aria-label={`Column ${index + 1} actions`}
                className="document-table-handle is-column"
                style={{ top: layout.top, left: column.start + column.size / 2 }}
              >
                <GripHorizontal aria-hidden />
              </button>
            </LineMenu>
          ) : null)}
          <button
            type="button"
            aria-label="Add column"
            title="Add column"
            className="document-table-add is-column"
            style={{ top: layout.top + layout.height / 2, left: layout.left + layout.width }}
            onClick={() => addAtEnd("column")}
          >
            <Plus aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Add row"
            title="Add row"
            className="document-table-add is-row"
            style={{ top: layout.top + layout.height, left: layout.left + layout.width / 2 }}
            onClick={() => addAtEnd("row")}
          >
            <Plus aria-hidden />
          </button>
        </div>
      ) : null}
      {cellMenu ? (
        <DropdownMenu open modal={false} onOpenChange={(open) => { if (!open) setCellMenu(null); }}>
          <DropdownMenuTrigger asChild>
            <span className="fixed size-0" style={cellMenu} aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="w-60"
            data-document-floating=""
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              editor.commands.focus();
            }}
          >
            {([
              ["Insert row above", "addRowBefore", ArrowUp],
              ["Insert row below", "addRowAfter", ArrowDown],
              ["Insert column left", "addColumnBefore", ArrowLeft],
              ["Insert column right", "addColumnAfter", ArrowRight],
            ] as const).map(([label, action, Icon]) => (
              <DropdownMenuItem key={action} onSelect={() => runTableAction(editor, action)}>
                <Icon className="size-4" aria-hidden />{label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <CellItems editor={editor} />
            {onComment ? (
              <DropdownMenuItem onSelect={() => onComment(editor.state.selection.from)}>
                <MessageSquarePlus className="size-4" aria-hidden />Comment
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            {([["Delete row", "deleteRow"], ["Delete column", "deleteColumn"]] as const).map(([label, action]) => (
              <DropdownMenuItem key={action} onSelect={() => runTableAction(editor, action)}>
                <Trash2 className="size-4" aria-hidden />{label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuItem onSelect={() => editor.chain().focus().deleteTable().run()}>
              <Trash2 className="size-4" aria-hidden />Delete table
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}
