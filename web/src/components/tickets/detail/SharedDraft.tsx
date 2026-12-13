// The ticket's shared draft (contracts/api.md "Drafts"): a reply staged on the ticket by a
// teammate (Save as shared draft, in the send menu) or an AI agent over MCP, for whoever opens it
// next, with its files. It goes straight into an empty composer, to edit and save again or send as
// your own reply; while the composer holds your own text it waits here with "Use it". A thin bar
// above the composer says who saved it last and when, and that someone saved a newer version
// while you had it open. Arrives and leaves live through ticket_draft.updated (lib/realtime/apply.ts).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, PenLine, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { Ticket, TicketDraft } from "@/lib/api/types";
import { api } from "@/lib/api/endpoints";
import { isApiError } from "@/lib/api/client";
import { relLong } from "@/lib/format";
import { useNow } from "@/lib/useNow";
import { q, qk } from "@/lib/queries";
import { useSession } from "@/lib/session";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useConfirm } from "@/components/ui/confirm";
import { forgetOpened, markOpened, openedVersion, planSharedSave, sharedState, type SharedSave } from "./sharedDraftState";

export function SharedDraftBar({ ticket, html, onUse, onClear, hold }: { ticket: Ticket; html: string; onUse: (d: TicketDraft) => void; onClear: () => void; hold?: boolean }) {
  const { t } = useTranslation("inbox");
  const qc = useQueryClient();
  const reduced = useReducedMotion();
  const confirm = useConfirm();
  const key = qk.ticketDraft(ticket.id);
  const { data: draft } = useQuery(q.ticketDraft(ticket.id));
  const state = sharedState(draft, openedVersion(ticket.id));
  const inComposer = state === "inComposer";
  const now = useNow(!!draft);

  // An empty composer takes the draft as it arrives, once my own saved reply (hold) has had its turn.
  useEffect(() => {
    if (!draft || html || inComposer || hold) return;
    markOpened(ticket.id, draft.version);
    onUse(draft);
  }, [draft, html, inComposer, hold, ticket.id, onUse]);

  const discard = useMutation({
    mutationFn: () => api.tickets.draft.discard(ticket.id),
    onMutate: () => {
      const prev = qc.getQueryData<TicketDraft | null>(key);
      qc.setQueryData<TicketDraft | null>(key, null);
      if (state === "inComposer" || state === "newer") {
        forgetOpened(ticket.id);
        onClear();
      }
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(key, ctx.prev);
      toast.error(e, t("sharedDraft.discardFailed"));
    },
  });

  const use = (d: TicketDraft) => {
    const go = () => {
      markOpened(ticket.id, d.version);
      onUse(d);
    };
    if (html) confirm.show(t("sharedDraft.replaceBody", { name: d.by.name }), go, { title: t("sharedDraft.replaceTitle"), confirmLabel: t("sharedDraft.replaceConfirm") });
    else go();
  };

  const line = state === "inComposer" ? "sharedDraft.inComposer" : state === "newer" ? "sharedDraft.newer" : "sharedDraft.waiting";
  return (
    <AnimatePresence initial={false}>
      {draft && (
        <motion.div
          key={draft.version}
          role="status"
          aria-label={t("sharedDraft.label")}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
          transition={{ duration: 0.18 }}
          className="@container mb-2 flex min-h-9 items-center gap-2 rounded-md border border-line bg-sunken px-2 py-1 text-[12.5px]"
        >
          <PenLine className="ml-1 size-3.5 shrink-0 text-fg-3" aria-hidden />
          {draft.by.user ? (
            <Avatar name={draft.by.user.name} src={draft.by.user.avatar_url} size="xs" />
          ) : (
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-hover text-fg-2">
              <Bot className="size-3" aria-hidden />
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-fg-2" title={inComposer ? t("sharedDraft.inComposerHint") : undefined}>
            {t(line, { name: draft.by.name, when: relLong(draft.updated_at, now) })}
            {draft.attachments.length > 0 && <span className="text-fg-3"> · {t("sharedDraft.files", { count: draft.attachments.length })}</span>}
            {inComposer && <span className="hidden text-fg-3 @lg:inline"> · {t("sharedDraft.inComposerHint")}</span>}
          </span>
          {!inComposer && (
            <Button size="sm" onClick={() => use(draft)}>
              {t(state === "newer" ? "sharedDraft.load" : "sharedDraft.use")}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} loading={discard.isPending} onClick={() => discard.mutate()}>
            {t("sharedDraft.discard")}
          </Button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** What goes into the shared draft: the reply box's text and its uploaded files. */
export type SharedDraftBody = { html: string; attachmentIds: string[] };

/**
 * Saves the reply box as the ticket's shared draft. It names the version the reply box opened (0
 * for a new draft), asks before replacing a teammate's draft it never opened, and when someone
 * saved since, says so and offers to save over theirs (their version stays a click away on the bar).
 */
export function useSaveSharedDraft(ticketId: string) {
  const { t } = useTranslation("inbox");
  const qc = useQueryClient();
  const confirm = useConfirm();
  const me = useSession((s) => s.user!.id);

  const put = useCallback(
    async (b: SharedDraftBody, version: number) => {
      const d = await api.tickets.draft.save(ticketId, { body_html: b.html, attachment_ids: b.attachmentIds, version });
      markOpened(ticketId, d.version);
      qc.setQueryData(qk.ticketDraft(ticketId), d);
      toast.success(t("sharedDraft.saved"));
    },
    [ticketId, qc, t],
  );

  const ask = useCallback(
    (kind: NonNullable<SharedSave["ask"]>, current: TicketDraft, b: SharedDraftBody) =>
      confirm.show(t(kind === "replace" ? "sharedDraft.replaceSharedBody" : "sharedDraft.changedBody", { name: current.by.name }), () => put(b, current.version), {
        title: t(kind === "replace" ? "sharedDraft.replaceSharedTitle" : "sharedDraft.changedTitle"),
        confirmLabel: t("sharedDraft.saveMine"),
      }),
    [confirm, put, t],
  );

  return useCallback(
    async (b: SharedDraftBody) => {
      const current = qc.getQueryData<TicketDraft | null>(qk.ticketDraft(ticketId));
      const plan = planSharedSave(current, openedVersion(ticketId), me);
      if (plan.ask && current) return ask(plan.ask, current, b);
      try {
        await put(b, plan.version);
      } catch (e) {
        if (!isApiError(e, "draft_changed")) return toast.error(e, t("sharedDraft.saveFailed"));
        // Someone saved meanwhile: show what is there now and ask.
        const latest = await qc.fetchQuery({ ...q.ticketDraft(ticketId), staleTime: 0 }).catch(() => null);
        if (latest) ask("changed", latest, b);
        else await put(b, 0).catch((err) => toast.error(err, t("sharedDraft.saveFailed")));
      }
    },
    [qc, ticketId, me, ask, put, t],
  );
}
