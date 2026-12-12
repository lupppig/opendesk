// The step that asks why when a workspace wants a note for a status change
// (settings.note_required_statuses). One dialog for the whole app: a change that
// needs a note awaits `ask`, and the note goes to the server with the change.

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TicketStatus } from "@/lib/api/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { useDisplay } from "./fields";

/** Resolves to the note, or null when the person backed out. */
export type AskStatusNote = (status: TicketStatus, count?: number) => Promise<string | null>;

/** Thrown from a mutation when the person backed out of the note step: nothing is sent, nothing to report. */
export class StatusNoteCancelled extends Error {
  constructor() {
    super("status note cancelled");
  }
}

const Ctx = createContext<AskStatusNote | null>(null);

type Pending = { status: TicketStatus; count: number; resolve: (note: string | null) => void };

export function StatusNoteProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const ask = useCallback<AskStatusNote>(
    (status, count = 1) =>
      new Promise((resolve) => {
        setPending((prev) => {
          prev?.resolve(null);
          return { status, count, resolve };
        });
      }),
    [],
  );
  const done = (note: string | null) => {
    pending?.resolve(note);
    setPending(null);
  };
  return (
    <Ctx.Provider value={ask}>
      {children}
      {pending && <StatusNoteDialog status={pending.status} count={pending.count} onDone={done} />}
    </Ctx.Provider>
  );
}

export function useAskStatusNote(): AskStatusNote {
  return useContext(Ctx) ?? (() => Promise.resolve(null));
}

function StatusNoteDialog({ status, count, onDone }: { status: TicketStatus; count: number; onDone: (note: string | null) => void }) {
  const { t } = useTranslation("inbox");
  const display = useDisplay();
  const [text, setText] = useState("");
  const name = display.status(status);
  const note = text.trim();
  const submit = () => note && onDone(note);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onDone(null)}
      size="sm"
      title={t("statusNote.title", { status: name })}
      description={t("statusNote.description", { count })}
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t("statusNote.cancel")}
          </Button>
          <Button variant="primary" disabled={!note} onClick={submit}>
            {t("statusNote.submit", { status: name })}
          </Button>
        </>
      }
    >
      <Textarea
        autoFocus
        rows={4}
        maxLength={10000}
        value={text}
        aria-label={t("statusNote.label")}
        placeholder={t("statusNote.placeholder")}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
      />
    </Dialog>
  );
}
