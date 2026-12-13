// A knowledge base article's body, written with the wiki's block editor (contracts/api.md
// "Article body"): "/" for the blocks a public article has (tables, callouts, toggles,
// columns, to-dos, code, images, dividers, colours), ":" for emoji, a handle beside each
// block, a toolbar over selected text and a bar over a table. It keeps RichEditor's handle,
// so the article page saves it as it did the plain editor.

import { EditorContent, useEditor } from "@tiptap/react";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { RichEditorHandle } from "@/components/editor/RichEditor";
import { BubbleToolbar } from "@/components/wiki/editor/bubble";
import { articleExtensions } from "@/components/wiki/editor/extensions";
import { BlockHandle } from "@/components/wiki/editor/handle";
import { WikiMenuPopup } from "@/components/wiki/editor/menu";
import { TableMenu } from "@/components/wiki/editor/table";
import "@/components/wiki/editor/wiki-editor.css";
import { cn } from "@/lib/cn";
import { modClickedLink } from "@/lib/links";

export type ArticleBodyEditorProps = {
  value: string;
  onChange: (html: string) => void;
  editable: boolean;
  placeholder: string;
  ariaLabel: string;
  /** "/image" asks for an image file. */
  onPickImage: () => void;
  /** Images dropped or pasted into the body. */
  onImages: (files: File[]) => void;
  className?: string;
  contentClassName?: string;
};

const noop = () => {};

export const ArticleBodyEditor = forwardRef<RichEditorHandle, ArticleBodyEditorProps>(function ArticleBodyEditor(props, ref) {
  const { t } = useTranslation("wiki");
  // The menus and handlers read these when they run, so they never go stale.
  const live = useRef(props);
  live.current = props;

  const extensions = useMemo(
    () => articleExtensions({ t, placeholder: () => live.current.placeholder, pickImage: () => live.current.onPickImage() }),
    // Made once per editor; everything it reads is in `live`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const images = (files: FileList | File[] | undefined) => [...(files ?? [])].filter((f) => f.type.startsWith("image/"));

  const editor = useEditor({
    extensions,
    content: props.value,
    editable: props.editable,
    immediatelyRender: true,
    editorProps: {
      attributes: {
        class: cn("tiptap prose-od wiki-prose min-h-[360px] px-0", props.contentClassName),
        "aria-label": props.ariaLabel,
        "data-ph-mask": "true",
      },
      // A plain click places the cursor in a link to edit it; Ctrl/Cmd+click opens it.
      handleClick: (_view, _pos, e) => {
        const href = modClickedLink(e);
        if (!href) return false;
        window.open(href, "_blank", "noopener,noreferrer");
        return true;
      },
      handleDrop: (_view, event, _slice, moved) => {
        const files = images(event.dataTransfer?.files);
        if (moved || !files.length || !live.current.editable) return false;
        event.preventDefault();
        live.current.onImages(files);
        return true;
      },
      handlePaste: (_view, event) => {
        const files = images(event.clipboardData?.files);
        if (!files.length || !live.current.editable) return false;
        live.current.onImages(files);
        return true;
      },
    },
    onUpdate: ({ editor }) => live.current.onChange(editor.isEmpty ? "" : editor.getHTML()),
  });

  // Follow a new value from outside (an article loaded, a draft applied) while nobody types.
  useEffect(() => {
    if (!editor) return;
    const cur = editor.isEmpty ? "" : editor.getHTML();
    if (props.value !== cur && !editor.isFocused) editor.commands.setContent(props.value || "", { emitUpdate: false });
  }, [props.value, editor]);

  // Locking or unlocking the editor is not an edit.
  useEffect(() => {
    editor?.setEditable(props.editable, false);
  }, [props.editable, editor]);

  useImperativeHandle(
    ref,
    () => ({
      editor,
      focus: () => editor?.commands.focus("end"),
      clear: () => editor?.commands.clearContent(true),
      insertHtml: (html) => editor?.chain().focus().insertContent(html).run(),
      setHtml: (html, opts) => editor?.commands.setContent(html, { emitUpdate: !opts?.silent }),
      isEmpty: () => editor?.isEmpty ?? true,
    }),
    [editor],
  );

  return (
    <div className={cn("wiki-editor relative", props.className)}>
      <EditorContent editor={editor} />
      {editor && props.editable && (
        <>
          <BlockHandle editor={editor} onCopyLink={noop} />
          <BubbleToolbar editor={editor} canComment={false} article />
          <TableMenu editor={editor} />
        </>
      )}
      <WikiMenuPopup />
    </div>
  );
});
