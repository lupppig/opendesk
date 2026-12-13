import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, CircleCheck, CircleDot, ClipboardCopy, Signal, Copy, GitMerge, History, MoreHorizontal, PanelRight, Printer, RotateCcw, ShieldAlert, ShieldCheck, Trash2, UserRound, Users, X, MessageSquare, MessagesSquare, StickyNote } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { tone } from "@/lib/tones";
import { Badge } from "@/components/ui/badge";
import { q, qk, upsertInList } from "@/lib/queries";
import { api } from "@/lib/api/endpoints";
import { isApiError } from "@/lib/api/client";
import { realtime } from "@/lib/realtime/manager";
import { useRealtime } from "@/lib/realtime/store";
import { useShortcuts } from "@/lib/shortcuts";
import { useAI } from "@/lib/ai";
import { useTranslation } from "react-i18next";
import { AiIcon } from "@/components/ai/bits";
import { atLeast, useRole, useSession } from "@/lib/session";
import { cn } from "@/lib/cn";
import { setTicketHistoryShown, useTicketHistoryShown, visibleActivities } from "@/lib/ticketHistory";
import { useDocumentTitle } from "@/app/RootLayout";
import { usePageCommands } from "@/app/shellStore";
import { Button } from "@/components/ui/button";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { clampWidth, setLiveWidth, usePaneWidth } from "@/lib/panes";
import { Tooltip } from "@/components/ui/tooltip";
import { AvatarStack } from "@/components/ui/avatar";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { useConfirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/components/ui/copy-button";
import { ChannelIcon, channelLabel, PriorityPill, SeverityChip, severityLabel, severityOrder, SlaPill, slaAtRisk, slaState, StatusPill, TicketNumber } from "../bits";
import { useOllieNote } from "../ollie";
import { aiDecisions } from "@/lib/decisions";
import type { Message, Thread, Ticket, TicketStatus } from "@/lib/api/types";
import { Morph } from "@/components/motion";
import { CheckBurst } from "../CheckBurst";
import { intent } from "../motion";
import { focusField, missingForSolve, useDisplay, useTicketFields } from "../fields";
import { usePageCrumb } from "@/app/useBreadcrumbs";
import { useMarkTicketNotificationsRead } from "@/app/notificationRead";
import { useTicketViewers } from "../presence";
import { useDeleteTicket, useUpdateTicket } from "../useTicketActions";
import { Timeline } from "./Timeline";
import { Composer, type ComposerHandle } from "./Composer";
import { TicketProperties, TicketPropertiesBar, type PropPicker } from "./TicketProperties";
import { useTicketPropertiesPlace } from "@/lib/ticketPropertiesPlace";
import { MergeDialog } from "./MergeDialog";
import { FollowUpOf } from "./FollowUpOf";
import { PrintDialog } from "./PrintDialog";
import { useCopyForAgent } from "./copyForAgent";
import { TicketTeamChips, useTeamsCtx } from "../teams";
import { SnoozeMenu } from "./SnoozeMenu";
import { readPanel, savePanel } from "./panel";
import { useVisitorPresence, VisitorPresenceBar } from "./VisitorPresence";
import { useChatVerification } from "@/components/contacts/VerificationBadge";
import { AIWorkingLine } from "../AIWorking";

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function SubjectEditor({ value, onSave, disabled }: { value: string; onSave: (v: string) => void; disabled?: boolean }) {
  const { t } = useTranslation("inbox");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  if (!editing || disabled)
    return (
      <h1
        className={cn("min-w-0 truncate text-[14px] font-semibold tracking-[-0.01em]", !disabled && "-mx-1 cursor-text rounded-sm px-1 transition-colors hover:bg-hover")}
        onClick={() => !disabled && setEditing(true)}
        title={disabled ? value : t("detail.editSubject")}
        data-ph-mask
      >
        {value || t("row.noSubject")}
      </h1>
    );
  const commit = () => {
    setEditing(false);
    if (text.trim() && text.trim() !== value) onSave(text.trim());
    else setText(value);
  };
  return (
    <input
      autoFocus
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") {
          e.stopPropagation();
          setText(value);
          setEditing(false);
        }
      }}
      aria-label={t("detail.subject")}
      className="-mx-1 h-7 min-w-0 flex-1 rounded-sm border border-line bg-surface px-1 text-[14px] font-semibold tracking-[-0.01em] outline-none focus:border-fg-4 focus:shadow-[0_0_0_3px_var(--focus)]"
    />
  );
}

export default function TicketDetail({
  ticketId,
  onClose,
  onPrev,
  onNext,
  position,
  onSent,
}: {
  ticketId: string;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  position?: { index: number; total: number };
  /** A send that sets a status (Composer onSent); true when the page moves on from the ticket. */
  onSent?: (t: Ticket, status: TicketStatus, heldMs: number) => boolean;
}) {
  // The URL may carry the uuid or the ticket number; messages need the uuid.
  const ticket = useQuery(q.ticket(ticketId));
  const realId = ticket.data?.id ?? (isUuid(ticketId) ? ticketId : "");
  const messages = useQuery({ ...q.messages(realId), enabled: !!realId });
  const activities = useQuery({ ...q.activities(realId), enabled: !!realId });
  const threads = useQuery({ ...q.threads(realId), enabled: !!realId });
  const role = useRole();
  const canEdit = atLeast(role, "agent");
  const qc = useQueryClient();
  const threadActions = useMemo(
    () =>
      canEdit
        ? {
            reply: (th: Thread) => composer.current?.inThread(th),
            setStatus: (th: Thread, status: Thread["status"]) => {
              upsertInList(qc, qk.threads(th.ticket_id), { ...th, status });
              api.tickets.updateThread(th.ticket_id, th.id, { status }).then(
                (next) => upsertInList(qc, qk.threads(th.ticket_id), next),
                (e) => {
                  upsertInList(qc, qk.threads(th.ticket_id), th);
                  toast.error(e);
                },
              );
            },
          }
        : undefined,
    [canEdit, qc],
  );
  const me = useSession((s) => s.user!.id);
  const viewers = useTicketViewers(realId || undefined);
  const update = useUpdateTicket();
  const del = useDeleteTicket();
  const confirm = useConfirm();
  const composer = useRef<ComposerHandle>(null);
  const aiOn = useAI().enabled;
  const { t: tAi } = useTranslation("aiTicket");
  const { t: tr } = useTranslation("inbox");
  const { t: indicatorText } = useTranslation("indicators");
  const retract = (m: Message) =>
    confirm.show(
      tr("message.retractConfirm"),
      async () => {
        const note = await api.tickets.retractMessage(m.ticket_id, m.id);
        qc.setQueryData<Message[]>(qk.messages(m.ticket_id), (old) => old?.map((x) => (x.id === note.id ? note : x)));
        void qc.invalidateQueries({ queryKey: qk.activities(m.ticket_id) });
        toast.success(tr("message.retracted"));
      },
      { title: tr("message.retractTitle"), confirmLabel: tr("message.retractLabel"), danger: true },
    );
  const [picker, setPicker] = useState<PropPicker>(null);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [burst, setBurst] = useState(0);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);
  // The history between the messages (status, assignments, tags, rules…), shown or hidden per browser.
  const historyShown = useTicketHistoryShown();
  const [panel, setPanel] = useState(readPanel);
  const [panelWidth, setPanelWidth] = usePaneWidth("details");
  const rowRef = useRef<HTMLDivElement>(null);
  const panelBodyRef = useRef<HTMLDivElement>(null);
  const display = useDisplay();
  // In the bar above the conversation, the properties are always in view: their pickers open there.
  const bar = useTicketPropertiesPlace() === "bar";
  const { data: ticketFields } = useTicketFields();
  const reduced = useReducedMotion();
  const t = ticket.data;
  const forAgent = useCopyForAgent(t);
  const teamsCtx = useTeamsCtx();
  useDocumentTitle(t ? `#${t.number} ${t.subject}` : null);
  usePageCrumb(t ? `#${t.number}` : null);

  // Opened with r from the list: start the reply right away.
  useEffect(() => {
    if (t && canEdit && intent.take(t.id, t.number)) composer.current?.focus("reply");
  }, [t?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Seeing the ticket reads its notifications, so they are never emailed.
  useMarkTicketNotificationsRead(realId);

  useEffect(() => {
    if (!realId) return;
    realtime()?.setActiveTicket(realId);
    return () => realtime()?.setActiveTicket(null);
  }, [realId]);

  // Moved to a private team this person is not on: it is gone from their view.
  const hiddenAt = useRealtime((s) => (realId ? s.hidden[realId] : undefined));
  useEffect(() => {
    if (!hiddenAt) return;
    toast.info(tr("detail.movedPrivate"));
    onClose();
  }, [hiddenAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const togglePanel = () => {
    setPanel((p) => {
      savePanel(!p);
      return !p;
    });
  };

  const solved = t?.status === "solved" || t?.status === "closed";
  // Named after what finishing sets here: solve, or close where the workspace hides solved.
  const finish = display.finishWords;
  const finishLabel = finish.button();
  const solve = () => {
    if (!t || !canEdit) return;
    // Required fields: point at the first empty one instead of a refused solve.
    const missing = solved ? [] : missingForSolve(ticketFields, t);
    if (missing.length) {
      if (!panel) togglePanel();
      focusField(missing[0].key);
      toast.error(tr("fields.fill", { name: missing.map((f) => f.name).join(", ") }));
      return;
    }
    update.mutateThen({ id: t.id, patch: { status: solved ? "open" : display.finish } }, () => {
      toast.success(
        solved ? tr("toast.reopened", { number: t.number }) : finish.toast(t.number),
        solved ? undefined : { action: { label: tr("toast.undo"), onClick: () => update.mutate({ id: t.id, patch: { status: t.status } }) } },
      );
      if (solved) return;
      // A short check burst on the button, then on to the next ticket.
      setBurst((n) => n + 1);
      if (onNext) setTimeout(onNext, reduced ? 0 : 520);
    });
  };
  // A finish the server will refuse for an empty required field: the reply fails here, in view.
  const refused = (status: TicketStatus) => !!t && (status === "solved" || status === "closed") && missingForSolve(ticketFields, t).length > 0;
  const spam = () => {
    if (!t || !canEdit) return;
    const was = t.spam;
    update.mutate({ id: t.id, patch: { spam: !was } });
    toast.success(was ? tr("toast.unspammed") : tr("toast.spammed"), {
      action: { label: tr("toast.undo"), onClick: () => update.mutate({ id: t.id, patch: { spam: was } }) },
    });
    if (!t.spam) onClose();
  };
  const remove = () =>
    t &&
    confirm.show(
      tr("detail.deleteBody"),
      async () => {
        await del.mutateAsync(t.id);
        toast.success(tr("toast.deleted", { number: t.number }));
        onClose();
      },
      { title: tr("detail.deleteTitle", { number: t.number }), confirmLabel: tr("detail.delete"), danger: true },
    );
  const assignMe = () => t && update.mutate({ id: t.id, patch: { assignee_id: me } });
  // Property pickers live in the details panel, unless in the bar; show the panel first when hidden.
  const openPicker = (p: Exclude<PropPicker, null>) => {
    if (bar) return setPicker(p);
    if (!panel) togglePanel();
    setTimeout(() => setPicker(p), panel ? 0 : 60);
  };

  useShortcuts(
    {
      "ticket.reply": () => composer.current?.focus("reply"),
      "ticket.note": () => composer.current?.focus("note"),
      "ticket.assign": () => openPicker("assignee"),
      "ticket.status": () => openPicker("status"),
      "ticket.spam": spam,
      "ticket.snooze": () => setSnoozeOpen(true),
      "ticket.priority": () => openPicker("priority"),
      "ticket.team": () => teamsCtx.hasTeams && openPicker("team"),
      "ticket.solve": solve,
      "ticket.assignMe": () => assignMe(),
      "ticket.panel": togglePanel,
      // mod+J drafts a reply from inside the composer (Composer.tsx); elsewhere it opens Ollie.
    },
    !!t && canEdit,
  );

  // Offer the ticket's actions in the command menu while it's open.
  useEffect(() => {
    if (!t || !canEdit) return;
    usePageCommands.setState({
      commands: [
        { id: "reply", label: tr("commands.reply"), shortcut: "r", icon: <MessageSquare />, run: () => composer.current?.focus("reply") },
        { id: "note", label: tr("commands.note"), shortcut: "n", icon: <StickyNote />, run: () => composer.current?.focus("note") },
        { id: "side", label: tr("commands.side"), keywords: ["thread", "third party", "partner"], icon: <MessagesSquare />, run: () => composer.current?.focus("thread") },
        ...(aiOn ? [{ id: "ai-draft", label: tAi("composer.command"), icon: <AiIcon />, run: () => composer.current?.aiDraft() }] : []),
        { id: "assign-me", label: tr("commands.assignMe"), shortcut: "i", icon: <UserRound />, run: assignMe },
        { id: "assign", label: tr("commands.assign"), shortcut: "a", icon: <UserRound />, run: () => openPicker("assignee") },
        { id: "status", label: tr("commands.status"), shortcut: "s", icon: <CircleDot />, run: () => openPicker("status") },
        { id: "priority", label: tr("commands.priority"), shortcut: "p", icon: <Signal />, run: () => openPicker("priority") },
        ...(teamsCtx.hasTeams ? [{ id: "team", label: tr("commands.team"), shortcut: "t", keywords: ["team", "move", "transfer"], icon: <Users />, run: () => openPicker("team") }] : []),
        ...(display.severity
          ? [
              { id: "severity", label: tr("commands.severity"), icon: <SeverityChip severity={t.severity ?? "sev3"} />, run: () => openPicker("severity") },
              ...severityOrder
                .filter((s) => s !== t.severity)
                .map((s) => ({
                  id: `severity-${s}`,
                  label: tr("commands.setSeverity", { severity: severityLabel(s) }),
                  keywords: ["severity", "sev", s, `s${s.slice(3)}`],
                  icon: <SeverityChip severity={s} />,
                  run: () => update.mutate({ id: t.id, patch: { severity: s } }),
                })),
              ...(t.severity ? [{ id: "severity-clear", label: tr("commands.clearSeverity"), keywords: ["severity"], icon: <SeverityChip severity={null} />, run: () => update.mutate({ id: t.id, patch: { severity: null } }) }] : []),
            ]
          : []),
        { id: "solve", label: solved ? tr("commands.reopen") : finish.command(), shortcut: "e", icon: <CircleCheck />, run: solve },
        { id: "merge", label: tr("detail.merge"), icon: <GitMerge />, run: () => setMergeOpen(true) },
        { id: "history", label: historyShown ? tr("detail.hideHistory") : tr("detail.showHistory"), keywords: ["history", "events", "activity"], icon: <History />, run: () => setTicketHistoryShown(!historyShown) },
        { id: "print", label: tr("print.action"), keywords: ["print", "pdf", "export", "save"], icon: <Printer />, run: () => setPrintOpen(true) },
        { id: "spam", label: t.spam ? tr("detail.notSpam") : tr("detail.markSpam"), icon: <ShieldAlert />, run: spam },
      ],
    });
    return () => usePageCommands.setState({ commands: [] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.id, t?.status, t?.spam, t?.severity, canEdit, aiOn, teamsCtx.hasTeams, tr, tAi, indicatorText, display.finish, display.severity, finishLabel, historyShown]);

  if (ticket.isError) {
    return (
      <div className="flex h-full flex-col">
        <EmptyState
          lit={3}
          title={isApiError(ticket.error, "not_found") ? tr("detail.notFound") : tr("detail.loadError")}
          description={isApiError(ticket.error, "not_found") ? tr("detail.notFoundHint") : tr("error.description")}
          action={
            <>
              {!isApiError(ticket.error, "not_found") && <Button onClick={() => void ticket.refetch()}>{tr("error.retry")}</Button>}
              <Button variant="ghost" onClick={onClose}>
                {tr("detail.back")}
              </Button>
            </>
          }
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
        <Tooltip content={tr("detail.close")} shortcut="esc">
          <Button variant="ghost" size="sm" square aria-label={indicatorText("tickets.closeTicket")} icon={<X className="size-4" />} onClick={onClose} />
        </Tooltip>
        <div className="hidden items-center sm:flex">
          <Tooltip content={tr("detail.previous")} shortcut="tickets.previous">
            <Button variant="ghost" size="sm" square aria-label={indicatorText("tickets.previousTicket")} disabled={!onPrev} onClick={onPrev} icon={<ChevronUp className="size-4" />} />
          </Tooltip>
          <Tooltip content={tr("detail.next")} shortcut="tickets.next">
            <Button variant="ghost" size="sm" square aria-label={indicatorText("tickets.nextTicket")} disabled={!onNext} onClick={onNext} icon={<ChevronDown className="size-4" />} />
          </Tooltip>
          {position && (
            <span className="mono ml-1 hidden text-[11px] text-fg-4 tabular-nums sm:inline">
              {position.index} / {position.total}
            </span>
          )}
        </div>
        <span className="mx-1 hidden h-5 w-px bg-line sm:block" />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {t ? (
            <>
              {t.channel !== "email" && (
                <Tooltip content={channelLabel(t.channel)}>
                  <span className="hidden shrink-0 sm:flex">
                    <ChannelIcon channel={t.channel} plain />
                  </span>
                </Tooltip>
              )}
              <TicketNumber n={t.number} className="shrink-0" />
              <SubjectEditor value={t.subject} disabled={!canEdit} onSave={(subject) => update.mutate({ id: t.id, patch: { subject } })} />
              <HeaderPills t={t} bar={bar} />
              <FollowUpOf ticket={t} />
            </>
          ) : (
            <Skeleton className="h-3 w-64" />
          )}
        </div>
        {viewers.length > 0 && (
          <Tooltip content={viewers.map((v) => `${v.name} ${v.state === "replying" ? "is replying" : "is here"}`).join(", ")}>
            <span className="flex items-center">
              <AvatarStack people={viewers.map((v) => ({ id: v.user_id, name: v.name, avatar: v.avatar, state: v.state }))} />
            </span>
          </Tooltip>
        )}
        {t && (
          <div className="flex items-center gap-1">
            {canEdit && (
              <>
            <Tooltip content={solved ? tr("detail.reopen") : finish.verb === "solve" ? finishLabel : finish.command()} shortcut="e">
              <Button
                size="sm"
                variant="secondary"
                icon={
                  <Morph k={burst ? `b${burst}` : solved ? "reopen" : "solve"}>
                    {burst && solved ? (
                      <CheckBurst size={14} />
                    ) : solved ? (
                      <RotateCcw className="size-3.5" />
                    ) : (
                      <CircleCheck className={cn("size-3.5", tone.green.text)} />
                    )}
                  </Morph>
                }
                onClick={solve}
                aria-label={solved || finish.verb === "solve" ? undefined : finish.command()}
              >
                <span className="max-sm:sr-only">{solved ? tr("detail.reopen") : finishLabel}</span>
              </Button>
            </Tooltip>
            <SnoozeMenu
              open={snoozeOpen}
              onOpenChange={setSnoozeOpen}
              onSnooze={(at) =>
                update.mutateThen({ id: t.id, patch: { snoozed_until: at.toISOString(), status: "on_hold" } }, () => {
                  toast.success(tr("toast.snoozed"));
                  if (onNext) onNext();
                })
              }
            />
              </>
            )}
            <Menu>
              <Tooltip content={tr("detail.more")}>
                <MenuTrigger asChild>
                  <Button variant="ghost" size="sm" square aria-label={indicatorText("tickets.moreActions")} icon={<MoreHorizontal className="size-4" />} />
                </MenuTrigger>
              </Tooltip>
              <MenuContent align="end" className="w-[210px]">
                {canEdit && (
                  <>
                    <MenuItem icon={<UserRound />} shortcut="ticket.assignMe" onSelect={assignMe}>
                      {tr("commands.assignMe")}
                    </MenuItem>
                    <MenuItem icon={<GitMerge />} onSelect={() => setMergeOpen(true)}>
                      {tr("detail.merge")}
                    </MenuItem>
                  </>
                )}
                <MenuItem
                  icon={<Copy />}
                  onSelect={async () => {
                    if (await copyText(`${location.origin}/inbox/open/${t.id}`)) toast.success(tr("toast.linkCopied"));
                  }}
                >
                  {tr("props.copyLink")}
                </MenuItem>
                <MenuItem icon={<ClipboardCopy />} disabled={!messages.data || !forAgent} onSelect={() => messages.data && forAgent?.ticket(messages.data)}>
                  {tr("detail.copyForAgent")}
                </MenuItem>
                <MenuItem icon={<History />} onSelect={() => setTicketHistoryShown(!historyShown)}>
                  {historyShown ? tr("detail.hideHistory") : tr("detail.showHistory")}
                </MenuItem>
                <MenuItem icon={<Printer />} onSelect={() => setPrintOpen(true)}>
                  {tr("print.action")}
                </MenuItem>
                {canEdit && (
                  <>
                    <MenuSeparator />
                    <MenuItem icon={t.spam ? <ShieldCheck /> : <ShieldAlert />} onSelect={spam}>
                      {t.spam ? tr("detail.notSpam") : tr("detail.markSpam")}
                    </MenuItem>
                    <MenuItem icon={<Trash2 />} danger onSelect={remove}>
                      {tr("detail.deleteTicket")}
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          </div>
        )}
        <Tooltip content={panel ? tr("detail.hideDetails") : tr("detail.showDetails")} shortcut="ticket.panel">
          <Button variant="ghost" size="sm" square aria-label={indicatorText("tickets.toggleDetails")} aria-pressed={panel} onClick={togglePanel} icon={<PanelRight className="size-4" />} className={cn("hidden lg:inline-flex", panel && "text-fg")} />
        </Tooltip>
      </header>

      {bar &&
        (t ? (
          <TicketPropertiesBar t={t} picker={picker} onPicker={setPicker} />
        ) : (
          <div className="flex h-[41px] shrink-0 items-center gap-2 border-b border-line px-3">
            {[56, 64, 80, 72].map((w) => (
              <Skeleton key={w} className="h-5 rounded-md" style={{ width: w }} />
            ))}
          </div>
        ))}

      {t?.channel === "chat" && <ChatPresence ticket={t} />}
      <div ref={rowRef} className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <Timeline
            ticketId={realId}
            messages={messages.data}
            activities={visibleActivities(activities.data, historyShown)}
            loading={!messages.data}
            onRetry={(m) => composer.current?.retry(m)}
            onToReply={canEdit ? (m) => composer.current?.fromNote(m) : undefined}
            onForward={canEdit ? (m) => composer.current?.forward(m) : undefined}
            onCopyForAgent={forAgent?.message}
            onRetract={canEdit && t?.channel === "chat" ? retract : undefined}
            contactName={t?.contact?.name}
            receivedAt={t && t.channel !== "email" ? null : t?.received_at}
            threads={threads.data}
            threadActions={threadActions}
            visitorReadAt={t?.channel === "chat" ? (t.visitor_read_at ?? null) : undefined}
          />
          {t && <AIWorkingLine ticket={t} className={canEdit ? undefined : "pb-3"} />}
          {t && canEdit && <Composer ref={composer} ticket={t} onSent={onSent && ((status, heldMs) => !refused(status) && onSent(t, status, heldMs))} />}
        </div>
        {panel && (
          <ResizeHandle
            pane="details"
            side="after"
            target={panelBodyRef}
            room={() => rowRef.current?.clientWidth}
            width={panelWidth}
            onLive={(px) => setLiveWidth(panelBodyRef.current, "details", px === null ? null : `${px}px`)}
            onWidth={setPanelWidth}
            className="hidden lg:block"
          />
        )}
        <AnimatePresence initial={false}>
          {panel && (
            <motion.aside
              key="panel"
              aria-label={indicatorText("tickets.ticketDetails")}
              initial={reduced ? { opacity: 0 } : { width: 0, opacity: 0 }}
              animate={reduced ? { opacity: 1 } : { width: "auto", opacity: 1 }}
              exit={reduced ? { opacity: 0 } : { width: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="hidden shrink-0 overflow-hidden lg:block"
            >
              <PanelBody ref={panelBodyRef} row={rowRef} width={panelWidth}>
                {t ? (
                  <TicketProperties t={t} picker={picker} onPicker={setPicker} bar={bar} onSideConversation={() => composer.current?.focus("thread")} />
                ) : (
                  <div className="flex flex-col gap-3.5 p-4">
                    {[0, 1, 2, 3, 4].map((i) => (
                      <div key={i} className="flex items-center gap-3">
                        <Skeleton className="h-2.5 w-14" />
                        <Skeleton className="h-2.5" style={{ width: `${40 + i * 7}%` }} />
                      </div>
                    ))}
                  </div>
                )}
              </PanelBody>
            </motion.aside>
          )}
        </AnimatePresence>
      </div>
      {t && <MergeDialog ticket={t} open={mergeOpen} onOpenChange={setMergeOpen} />}
      {t && <PrintDialog ticketId={t.id} open={printOpen} onOpenChange={setPrintOpen} />}
    </div>
  );
}

/**
 * The details column's content, border included, at the width its edge was dragged to, at most
 * half the open ticket so the conversation keeps the rest; the column itself sizes to it. Only
 * this follows the window, so a resize never redraws the ticket.
 */
function PanelBody({ ref, row, width, children }: { ref: RefObject<HTMLDivElement | null>; row: RefObject<HTMLDivElement | null>; width: number | null; children: ReactNode }) {
  const [room, setRoom] = useState<number>();
  useEffect(() => {
    const el = row.current;
    if (width === null || !el) return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setRoom(el.clientWidth));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [row, width]);
  return (
    <div
      ref={ref}
      className="h-full w-[var(--pane-details-live,var(--pane-details,300px))] overflow-y-auto border-l border-line"
      style={width === null ? undefined : ({ "--pane-details": `${clampWidth("details", width, room)}px` } as CSSProperties)}
    >
      {children}
    </div>
  );
}

/**
 * What the header says about the ticket next to its subject. With the properties in the bar
 * under it, status, priority, severity, team and brand are left to the bar's controls, so
 * nothing shows twice; the SLA and spam, which the bar has not, stay.
 */
export function HeaderPills({ t, bar }: { t: Ticket; bar: boolean }) {
  const { t: tr } = useTranslation("inbox");
  const display = useDisplay();
  const teamsCtx = useTeamsCtx();
  const late = slaAtRisk(slaState(t));
  if (bar && !late && !t.spam) return null;
  return (
    <span className="hidden shrink-0 items-center gap-1.5 md:flex" data-header-pills>
      {!bar && <StatusPill status={t.status} label={display.status(t.status)} hue={display.statusTone(t.status)} />}
      {!bar && <PriorityPill priority={t.priority} label={display.priority(t.priority)} hue={display.priorityTone(t.priority)} />}
      {!bar && display.severity && t.severity && <HeaderSeverity t={t} />}
      {late && <SlaPill ticket={t} />}
      {t.spam && <Badge tone="red">{tr("detail.spam")}</Badge>}
      {!bar && <TicketTeamChips t={t} ctx={teamsCtx} className="ml-0.5" />}
    </span>
  );
}

/** The header's severity chip; its tooltip says when Ollie set it and how sure Jev was. */
function HeaderSeverity({ t }: { t: Ticket }) {
  useTranslation("indicators");
  const note = useOllieNote();
  if (!t.severity) return null;
  const d = aiDecisions(t)?.fields.severity;
  const byAi = !!d?.applied && d.value === t.severity;
  return (
    <Tooltip content={byAi ? `${severityLabel(t.severity)} · ${note(t, "severity")}` : severityLabel(t.severity)}>
      <span className="flex">
        <SeverityChip severity={t.severity} className="h-[19px] min-w-[26px] text-[10.5px]" />
      </span>
    </Tooltip>
  );
}

/** Whether a chat's visitor is on the page, above the conversation. */
function ChatPresence({ ticket }: { ticket: Ticket }) {
  return <VisitorPresenceBar p={useVisitorPresence(ticket)} verification={useChatVerification(ticket)} />;
}
