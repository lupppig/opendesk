// The bar over a table the cursor is in: rows and columns added above, below or beside the
// cell, the header row on or off, cells merged or split, and rows, columns or the table
// deleted. The wiki and knowledge base articles share it.

import type { Editor } from "@tiptap/core";
import { BubbleMenu } from "@tiptap/react/menus";
import { CellSelection } from "@tiptap/pm/tables";
import { PluginKey, type EditorState } from "@tiptap/pm/state";
import { Columns2PlusLeft, Columns2PlusRight, PanelTop, Rows2PlusBottom, Rows2PlusTop, TableCellsMerge, Trash2 } from "lucide-react";
import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";

// Kept the same objects across renders: BubbleMenu updates whenever they change.
const OPTIONS = { placement: "top-start", offset: 6, flip: true, shift: { padding: 8 } } as const;
const KEY = new PluginKey("tableMenu");

/** The table the selection is in, on screen. */
function tableAt(editor: Editor): HTMLElement | null {
  const { from } = editor.state.selection;
  const at = editor.view.domAtPos(from).node;
  const el = at instanceof HTMLElement ? at : at.parentElement;
  return el?.closest("table") ?? null;
}

function Btn({ label, onClick, active, children }: { label: string; onClick: () => void; active?: boolean; children: ReactNode }) {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClick}
        className={cn("flex size-7 items-center justify-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg [&_svg]:size-[15px]", active && "bg-hover text-fg")}
      >
        {children}
      </button>
    </Tooltip>
  );
}

export function TableMenu({ editor }: { editor: Editor }) {
  const { t } = useTranslation("wiki");
  // A cursor in a table, or cells selected; a run of text selected has the text toolbar.
  const shouldShow = useCallback(({ editor: e, state }: { editor: Editor; state: EditorState }) => {
    if (!e.isEditable || !e.isActive("table")) return false;
    return state.selection.empty || state.selection instanceof CellSelection;
  }, []);
  const anchor = useCallback(() => {
    const table = tableAt(editor);
    return table ? { getBoundingClientRect: () => table.getBoundingClientRect(), getClientRects: () => table.getClientRects() } : null;
  }, [editor]);
  const run = (fn: (c: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) => () => fn(editor.chain().focus()).run();
  const header = editor.isActive("tableHeader");
  return (
    <BubbleMenu
      editor={editor}
      pluginKey={KEY}
      options={OPTIONS}
      shouldShow={shouldShow}
      getReferencedVirtualElement={anchor}
      className="z-40 flex items-center gap-0.5 rounded-lg border border-line bg-raised p-1 shadow-pop animate-pop-in"
    >
      <Btn label={t("editor.table.rowAbove")} onClick={run((c) => c.addRowBefore())}>
        <Rows2PlusTop />
      </Btn>
      <Btn label={t("editor.table.rowBelow")} onClick={run((c) => c.addRowAfter())}>
        <Rows2PlusBottom />
      </Btn>
      <Btn label={t("editor.table.columnLeft")} onClick={run((c) => c.addColumnBefore())}>
        <Columns2PlusLeft />
      </Btn>
      <Btn label={t("editor.table.columnRight")} onClick={run((c) => c.addColumnAfter())}>
        <Columns2PlusRight />
      </Btn>
      <span className="mx-0.5 h-4 w-px shrink-0 bg-line" />
      <Btn label={t("editor.table.headerRow")} active={header} onClick={run((c) => c.toggleHeaderRow())}>
        <PanelTop />
      </Btn>
      {editor.can().mergeOrSplit() && (
        <Btn label={t("editor.table.mergeOrSplit")} onClick={run((c) => c.mergeOrSplit())}>
          <TableCellsMerge />
        </Btn>
      )}
      <Menu>
        <Tooltip content={t("editor.table.delete")}>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label={t("editor.table.delete")}
              onMouseDown={(e) => e.preventDefault()}
              className="flex size-7 items-center justify-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg data-[state=open]:bg-hover [&_svg]:size-[15px]"
            >
              <Trash2 />
            </button>
          </MenuTrigger>
        </Tooltip>
        <MenuContent align="start" onCloseAutoFocus={(e) => (e.preventDefault(), editor.commands.focus())}>
          <MenuItem onSelect={run((c) => c.deleteRow())}>{t("editor.table.deleteRow")}</MenuItem>
          <MenuItem onSelect={run((c) => c.deleteColumn())}>{t("editor.table.deleteColumn")}</MenuItem>
          <MenuItem danger onSelect={run((c) => c.deleteTable())}>
            {t("editor.table.deleteTable")}
          </MenuItem>
        </MenuContent>
      </Menu>
    </BubbleMenu>
  );
}
