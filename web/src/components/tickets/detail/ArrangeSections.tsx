// Arrange, at the foot of a ticket's details column: the member drags its sections into their
// own order (Alt+ArrowUp/Down on a grip moves one place), hides the ones they never use and
// shows them again, or goes back to the usual order. Saved with their sidebar on every device
// (lib/ticketDetails.ts, contracts/collab.md "Ticket details").

import { Eye, EyeOff, Lock, SlidersHorizontal } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { SortableList } from "@/components/settings2/Sortable";
import { cn } from "@/lib/cn";
import { UNHIDEABLE, type useDetailsArrangement } from "@/lib/ticketDetails";

/** A section as Arrange lists it. `gone`: it cannot show here (Ollie with AI off), so it is not listed. */
export type SectionLabel = { name: string; mark?: ReactNode; gone?: boolean };

/** The full order with the listed sections in their new order and the unlisted ones where they were. */
export function placeListed(all: readonly string[], listed: readonly string[]): string[] {
  const shown = new Set(listed);
  let next = 0;
  return all.map((id) => (shown.has(id) ? listed[next++] : id));
}

export function ArrangeSections({ sections, labels }: { sections: ReturnType<typeof useDetailsArrangement>; labels: Record<string, SectionLabel> }) {
  const { t } = useTranslation("inbox");
  const [open, setOpen] = useState(false);
  const items = sections.sections.filter((id) => labels[id] && !labels[id].gone).map((id) => ({ id, ...labels[id] }));
  return (
    <>
      <div className="flex px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[12px] text-fg-4 outline-none transition-colors hover:bg-hover hover:text-fg-2 focus-visible:shadow-[0_0_0_2px_var(--focus)]"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden />
          {t("arrange.open")}
        </button>
      </div>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        size="sm"
        title={t("arrange.title")}
        description={t("arrange.description")}
        footer={
          <>
            <Button variant="ghost" className="mr-auto" disabled={!sections.arranged} onClick={sections.reset}>
              {t("arrange.reset")}
            </Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              {t("arrange.done")}
            </Button>
          </>
        }
      >
        <SortableList
          items={items}
          className="-mx-1 flex flex-col"
          handleLabel={(s) => t("arrange.move", { name: s.name })}
          onReorder={(ids) => sections.move(placeListed(sections.sections, ids))}
          renderRow={(s, handle) => {
            const hidden = sections.hidden.includes(s.id);
            const locked = UNHIDEABLE.includes(s.id);
            return (
              <div className="group relative flex h-9 items-center gap-2 pl-6 pr-1" data-section={s.id}>
                {handle}
                {s.mark}
                <span className={cn("min-w-0 flex-1 truncate text-[13px]", hidden ? "text-fg-4" : "text-fg")}>{s.name}</span>
                {locked ? (
                  <Tooltip content={t("arrange.required", { name: s.name })}>
                    <span className="flex size-7 items-center justify-center text-fg-4" aria-label={t("arrange.required", { name: s.name })} role="img">
                      <Lock className="size-3.5" />
                    </span>
                  </Tooltip>
                ) : (
                  <Tooltip content={hidden ? t("arrange.show", { name: s.name }) : t("arrange.hide", { name: s.name })}>
                    <button
                      type="button"
                      aria-label={hidden ? t("arrange.show", { name: s.name }) : t("arrange.hide", { name: s.name })}
                      onClick={() => sections.setHidden(s.id, !hidden)}
                      className="flex size-7 items-center justify-center rounded-md text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:shadow-[0_0_0_2px_var(--focus)]"
                    >
                      {hidden ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </button>
                  </Tooltip>
                )}
              </div>
            );
          }}
        />
      </Dialog>
    </>
  );
}
