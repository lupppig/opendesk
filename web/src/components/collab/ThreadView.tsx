// A conversation: its subject, folders and labels, who it is shared with and
// assigned to, the actions (each mirrored at the provider), the messages oldest
// first with the older ones folded, the team's comments, and the reply composer.
// Writing a comment and the reply buttons are pinned under it, whatever its length; while a
// reply is written the reply buttons step aside for it, and the comment entry and count stay,
// with feedback on the AI draft being written beside them.
// Beside it, who it is with: the people panel (] shows and hides it). On the other side, the
// list ([ shows and hides it, so the conversation can take the full width).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  AtSign,
  ChevronDown,
  ChevronUp,
  Check,
  ClipboardCopy,
  Folder,
  Forward,
  Inbox,
  Link2,
  Lock,
  Mail,
  MailOpen,
  MessageSquare,
  MessageSquarePlus,
  MessageSquareText,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Reply,
  ReplyAll,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Tag,
  Ticket,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "@tanstack/react-router";
import { api } from "@/lib/api/endpoints";
import type { AIDraftRef, MailFolder, MailMessage, MailThreadAction, MailThreadDetail } from "@/lib/api/types";
import { isApiError } from "@/lib/api/client";
import { patchThreads } from "@/lib/collab/cache";
import { compose } from "@/lib/collab/compose";
import { accountCategories, PRIMARY } from "@/lib/collab/categories";
import { useReadOnOpen } from "@/lib/collab/useReadOnOpen";
import { useMailAccounts } from "@/lib/collab/hooks";
import { useSyncNow } from "@/lib/collab/syncNow";
import { hasReplyAll, normEmail, replyRecipients, replyTarget, type ComposeMode } from "@/lib/collab/recipients";
import { identitySignature, ownEmails, replyIdentity } from "@/lib/collab/identities";
import { cn } from "@/lib/cn";
import { AI_TONE, tone } from "@/lib/tones";
import { springs } from "@/lib/motion";
import { qk, q } from "@/lib/queries";
import { usePageCrumb } from "@/app/useBreadcrumbs";
import { useDocumentTitle } from "@/app/RootLayout";
import { AvatarStack } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Segmented } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/components/ui/copy-button";
import { mailThreadPrompt } from "@/lib/agentPrompt";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip } from "@/components/ui/tooltip";
import { AIDraftFeedbackDialog, UnusedAIDraft } from "./AIDraftFeedback";
import { AccountDot, LabelPill } from "./bits";
import { CommentBar, Comments, Count, type CommentBarHandle } from "./Comments";
import { DraftRow } from "./DraftRow";
import { FollowUpNotice } from "./FollowUps";
import { draftFromMessage, MailComposer, startDraft, useForwardBlock } from "./MailComposer";
import { MailMessageItem } from "./MailMessageItem";
import { useHeldSends, useUndoneSends } from "./outbox";
import { PersonPanel } from "./PersonPanel";
import { useMemberPictures } from "@/lib/collab/pictures";
import { AssignPicker, LabelsPicker, MovePicker, type MoveTarget } from "./pickers";
import { ShareDialog } from "./ShareDialog";
import { SnoozeUnavailable } from "./SnoozeUnavailable";
import { SnoozeMenu } from "@/components/tickets/detail/SnoozeMenu";
import { fullDate, upcomingTime } from "@/lib/format";

export type ThreadViewHandle = { reply: (mode: ComposeMode) => void; comment: () => void; move: () => void; labels: () => void; people: () => void };

export type ThreadViewProps = {
  threadId: string;
  onClose: () => void;
  /** Whether the list shows beside the conversation, and the button that hides or shows it ([). */
  listOpen?: boolean;
  onToggleList?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  position?: { index: number; total: number };
  /** Applies an action from the page, so its toast and Undo know the list. */
  onAction: (action: MailThreadAction, opts?: { folderId?: string; category?: string; label?: string; silent?: boolean; until?: string }) => void;
  markReadOnOpen: boolean;
  /** Open the composer in this mode once loaded. */
  intent?: ComposeMode | null;
  /** Opened from the Drafts box: its newest draft opens in the composer. */
  openDraft?: boolean;
  /** Opens another conversation (from the people panel). */
  onOpenThread?: (id: string) => void;
  /** Lists every conversation with someone (from the people panel). */
  onShowPerson?: (email: string) => void;
};

const PANEL_KEY = "od-mail-people";
/** Wide enough for the people panel beside the list and the conversation. */
const WIDE = "(min-width: 1280px)";

function readPanel() {
  try {
    // Away until it is asked for, then as the member left it.
    return localStorage.getItem(PANEL_KEY) === "1";
  } catch {
    return false;
  }
}

function useWide() {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(WIDE);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}

function HeaderButton({ label, shortcut, onClick, children, pressed, active, disabled, text }: { label: string; shortcut?: string; onClick?: () => void; children: ReactNode; pressed?: boolean; active?: boolean; disabled?: boolean; /** The everyday actions say their name beside the icon, where the bar has room. */ text?: string }) {
  const named = !!text;
  return (
    <Tooltip content={label} shortcut={shortcut}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed ?? active}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "flex h-7 items-center justify-center rounded-md outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:shadow-[0_0_0_2px_var(--focus)] disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-hover data-[state=open]:text-fg [&_svg]:size-[15px] [&_svg]:shrink-0",
          named ? "min-w-7 gap-1.5 px-1.5 text-[12.5px] font-medium text-fg-2 @[44rem]:px-2 [&_svg]:text-fg-3 hover:[&_svg]:text-fg" : "w-7 text-fg-3",
          pressed && "text-tone-amber hover:text-tone-amber",
          active && "bg-hover text-fg",
        )}
      >
        {children}
        {named && <span className="hidden @[44rem]:inline">{text}</span>}
      </button>
    </Tooltip>
  );
}

function ThreadSkeleton() {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 items-center gap-3 border-b border-line px-4">
        <Skeleton className="h-3 w-10" />
        <Skeleton className="h-3 w-64" />
      </div>
      <div className="mx-auto flex w-full max-w-[860px] flex-col gap-3 px-5 py-5">
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-24 rounded-lg" />
        <Skeleton className="h-16 rounded-lg opacity-60" />
      </div>
    </div>
  );
}

/** Folder and label names a conversation is in, skipping what says nothing (All mail, Important). */
function folderPills(detail: MailThreadDetail, folders: MailFolder[] | undefined, box: (b: string) => string) {
  if (!folders) return [];
  const skip = new Set(["all", "important", "starred", "sent", "drafts"]);
  return detail.thread.folder_ids
    .map((id) => folders.find((f) => f.id === id))
    .filter((f): f is MailFolder => !!f && !skip.has(f.role ?? ""))
    .map((f) => ({ id: f.id, name: f.role ? box(f.role) : f.name, color: f.color }));
}

export const ThreadView = forwardRef<ThreadViewHandle, ThreadViewProps>(function ThreadView({ threadId, onClose, listOpen, onToggleList, onPrev, onNext, position, onAction, markReadOnOpen, intent, openDraft, onOpenThread, onShowPerson }, ref) {
  const { t } = useTranslation("collab");
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: detail, isPending, error, isFetching, isFetchedAfterMount, isStale } = useQuery(q.mailThread(threadId));
  const { data: accounts } = useMailAccounts();
  const accountId = detail?.account.id;
  const { data: folders } = useQuery({ ...q.mailFolders(accountId ?? ""), enabled: !!accountId });
  const { data: teams } = useQuery(q.teams());
  const { data: members } = useQuery(q.members());
  const [composer, setComposer] = useState<ComposeMode | null>(null);
  const [composerKey, setComposerKey] = useState(0);
  const [commentThread, setCommentThread] = useState<string | null>(null);
  // The stored draft the composer continues, and the draft it saves to (hidden from the conversation while open).
  const [editing, setEditing] = useState<MailMessage | null>(null);
  // An AI draft just discarded: feedback on it, asked at once, never required.
  const [discardedAI, setDiscardedAI] = useState<AIDraftRef | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // Feedback on the AI draft open in the composer, from the bar under it.
  const [composerFeedback, setComposerFeedback] = useState(false);
  const [composerDraftId, setComposerDraftId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // The newest message is open unless folded by hand.
  const [foldedLast, setFoldedLast] = useState<string | null>(null);
  const [showOlder, setShowOlder] = useState(false);
  const [share, setShare] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [labelOpen, setLabelOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const composerRef = useRef<HTMLDivElement>(null);
  const commentsRef = useRef<HTMLDivElement>(null);
  const commentBar = useRef<CommentBarHandle>(null);
  const commentMode = commentThread === threadId;
  // A comment just posted comes into view once it is in the list.
  const posted = useRef<string | null>(null);
  const reduce = useReducedMotion();
  const behavior: ScrollBehavior = reduce ? "auto" : "smooth";
  // The bar lifts off the conversation while there is more of it underneath.
  const scroller = useRef<HTMLDivElement>(null);
  const [below, setBelow] = useState(false);
  const [flash, setFlash] = useState(false);
  // The people panel: docked when there is room (and kept as the member left it), else a sheet.
  const pictures = useMemberPictures();
  const wide = useWide();
  const [docked, setDocked] = useState(readPanel);
  const [sheet, setSheet] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const panelOpen = wide ? docked : sheet;
  const togglePanel = () => {
    if (!wide) return setSheet((v) => !v);
    setDocked((v) => {
      try {
        localStorage.setItem(PANEL_KEY, v ? "0" : "1");
      } catch {
        /* storage unavailable */
      }
      return !v;
    });
  };
  // The sheet closes on Escape (before the page's Escape closes the conversation) and on a click away.
  useEffect(() => {
    if (!sheet || wide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setSheet(false);
    };
    const onDown = (e: PointerEvent) => {
      const el = e.target as Element | null;
      if (sheetRef.current?.contains(el) || el?.closest?.("[data-people-toggle]")) return;
      setSheet(false);
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [sheet, wide]);

  const subject = detail?.thread.subject || t("list.noSubject");
  useDocumentTitle(detail ? subject : null);
  usePageCrumb(detail ? subject : null);

  // Unread messages open with the conversation, and stay open once it reads as read.
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    if (!detail || seeded.current === detail.thread.id) return;
    seeded.current = detail.thread.id;
    setExpanded(new Set(detail.messages.filter((m) => m.unread).map((m) => m.id)));
    setFoldedLast(null);
  }, [detail]);

  // Opening shows it read, when the member wants that (and can act). It decides on the
  // current conversation: a copy kept from an earlier visit can predate the new mail
  // that made it unread, so a stale copy waits for its refetch.
  const current = !!detail && !isFetching && (isFetchedAfterMount || !isStale);
  // Opened on a waiting AI draft, it stays unread until a reply is sent (GH#592).
  const replied = useReadOnOpen({ detail, current, enabled: markReadOnOpen, onAction });

  const all = useMemo(() => detail?.messages ?? [], [detail]);
  const messages = useMemo(() => all.filter((m) => !m.draft), [all]);
  // A draft on hold to send (Undo send) is not shown as a draft meanwhile.
  const heldSends = useHeldSends();
  const drafts = useMemo(
    () => all.filter((m) => m.draft && m.id !== composerDraftId && m.id !== editing?.id && !heldSends[m.draft_id ?? m.id] && !heldSends[m.id]),
    [all, composerDraftId, editing, heldSends],
  );
  const target = replyTarget(all);
  // Every address of the account (its own and its aliases): never a reply-all recipient.
  const ownEmail = useMemo(() => (detail ? ownEmails(detail.account) : []), [detail]);
  // A reply goes out from the address the answered message was written to.
  const replyFrom = detail ? replyIdentity(detail.account, composer === "new" ? undefined : target) : undefined;
  const forwardBlock = useForwardBlock(composer === "forward" ? target : undefined);
  const gmail = detail?.account.provider === "google";
  // Gmail labels and Outlook categories; IMAP has folders only.
  const hasLabels = !!detail && detail.account.provider !== "imap";
  const labelIds = (folders ?? []).filter((f) => f.kind === "label" && !f.role && detail?.thread.folder_ids.includes(f.id)).map((f) => f.id);
  // Moving to a label is Gmail's; an Outlook category is not a place to move to.
  const moveFolders = gmail ? (folders ?? []) : (folders ?? []).filter((f) => f.kind !== "label");

  // Once the composer has laid out, so all of it comes into view. Not smooth: the editor
  // focusing itself meanwhile would stop a smooth scroll partway.
  const showComposer = () => requestAnimationFrame(() => requestAnimationFrame(() => composerRef.current?.scrollIntoView({ block: "nearest" })));
  const openComposer = (mode: ComposeMode) => {
    if (!detail?.can_act) return;
    setCommentThread(null);
    setEditing(null);
    setComposerDraftId(null);
    setComposer(mode);
    setComposerKey((k) => k + 1);
    showComposer();
  };
  /** Continues a draft: under its conversation, or new mail in the floating composer. */
  const editDraft = (m: MailMessage) => {
    if (!detail?.can_act) return;
    setCommentThread(null);
    if (!messages.length) {
      compose.open({ fromDraft: m });
      onClose();
      return;
    }
    setComposer(null);
    setEditing(m);
    setComposerDraftId(m.id);
    setComposerKey((k) => k + 1);
    showComposer();
  };
  useImperativeHandle(ref, () => ({
    reply: openComposer,
    comment: () => detail?.can_act && setCommentThread(threadId),
    move: () => detail?.can_act && setMoveOpen(true),
    labels: () => detail?.can_act && hasLabels && setLabelOpen(true),
    people: togglePanel,
  }));

  useEffect(() => setCommentThread(null), [threadId]);

  // Mail taken back with Undo send opens again here, as it was written.
  const undone = useUndoneSends((s) => s[threadId]);
  useEffect(() => {
    if (!undone || !detail?.can_act) return;
    useUndoneSends.setState((s) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== threadId)), true);
    editDraft(undone);
    // editDraft is a fresh closure each render; the taken-back draft is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undone, detail?.can_act, threadId]);

  // A discard that finishes after the conversation changed offers no feedback on it.
  const shownThread = useRef<string | null>(threadId);
  useEffect(() => {
    shownThread.current = threadId;
    setDiscardedAI(null);
    setFeedbackOpen(false);
    return () => {
      shownThread.current = null;
    };
  }, [threadId]);

  useEffect(() => {
    if (commentMode && detail?.can_act) commentBar.current?.focus();
  }, [commentMode, detail?.can_act, threadId]);

  const commentCount = detail?.comments.length ?? 0;
  useEffect(() => {
    if (!posted.current || !document.getElementById(`comment-${posted.current}`)) return;
    posted.current = null;
    commentsRef.current?.scrollIntoView({ block: "end", behavior });
  }, [commentCount, behavior]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setBelow(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", measure);
      ro.disconnect();
    };
  }, [isPending]);

  // A comment's Reply set the reply target: the comment bar opens, or takes focus if open.
  const replyToComment = () => {
    setCommentThread(threadId);
    requestAnimationFrame(() => commentBar.current?.focus());
  };

  // Jumping to the comments marks them for a moment, so the eye lands there.
  const showComments = () => {
    commentsRef.current?.scrollIntoView({ block: "start", behavior });
    setFlash(true);
  };
  useEffect(() => {
    if (!flash) return;
    const id = setTimeout(() => setFlash(false), 900);
    return () => clearTimeout(id);
  }, [flash]);

  // Opened from the Drafts box: its newest draft continues in the composer.
  const draftOpened = useRef(false);
  useEffect(() => {
    if (!detail || !openDraft || draftOpened.current || !detail.can_act) return;
    draftOpened.current = true;
    const newest = [...detail.messages].reverse().find((m) => m.draft);
    if (newest) editDraft(newest);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, openDraft]);

  // Opened to answer (r, a or f in the list): the composer opens once the conversation is here.
  const intended = useRef(false);
  useEffect(() => {
    if (!detail || !intent || intended.current) return;
    intended.current = true;
    openComposer(intent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, intent]);

  const assign = useMutation({
    mutationFn: (ids: string[]) => api.collab.threads.assign(threadId, ids),
    onMutate: (ids) => {
      const prev = qc.getQueryData<MailThreadDetail>(qk.mailThread(threadId));
      if (prev) {
        const assignees = ids.map((id) => prev.thread.assignees.find((a) => a.id === id) ?? members?.find((m) => m.user.id === id)?.user).filter((x): x is NonNullable<typeof x> => !!x);
        qc.setQueryData<MailThreadDetail>(qk.mailThread(threadId), { ...prev, thread: { ...prev.thread, assignees: assignees.map((a) => ({ id: a.id, name: a.name, email: a.email, avatar_url: a.avatar_url })) } });
      }
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.mailThread(threadId), ctx.prev);
      toast.error(e);
    },
    onSuccess: (d) => {
      qc.setQueryData(qk.mailThread(d.thread.id), d);
      patchThreads(qc, [d.thread]);
    },
  });

  // In or out of the member's own Mentions box, and nobody else's (contracts/collab.md "Mentions").
  const follow = useMutation({
    mutationFn: (on: boolean) => (on ? api.collab.threads.follow(threadId) : api.collab.threads.unfollow(threadId)),
    onMutate: (on) => {
      const prev = qc.getQueryData<MailThreadDetail>(qk.mailThread(threadId));
      if (prev) qc.setQueryData<MailThreadDetail>(qk.mailThread(threadId), { ...prev, following: on });
      return { prev };
    },
    onError: (e, _on, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.mailThread(threadId), ctx.prev);
      toast.error(e);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.mailCounts });
      void qc.invalidateQueries({ queryKey: qk.mailThreadLists });
    },
  });
  const setFollowing = (on: boolean) =>
    follow.mutate(on, {
      onSuccess: () => (on ? toast.success(t("toast.followed")) : toast.undo(t("toast.unfollowed"), () => follow.mutate(true), t("toast.undo"))),
    });

  const move = (m: MoveTarget) => onAction(m.action, { folderId: m.folderId, category: m.category, label: m.label });
  // Shared with the list's sync button, which spins while it runs (GH#522).
  const syncNow = useSyncNow(accounts?.find((a) => a.id === detail?.account.id));


  if (isPending) return <ThreadSkeleton />;
  if (error || !detail)
    return (
      <div className="flex h-full flex-col">
        <div className="flex h-12 items-center border-b border-line px-3">
          <HeaderButton label={t("thread.back")} onClick={onClose}>
            <ArrowLeft />
          </HeaderButton>
        </div>
        <EmptyState
          art="generic"
          title={isApiError(error, "not_found") || !detail ? t("thread.notFound") : t("list.error.title")}
          description={t("thread.notFoundHint")}
          action={<Button onClick={onClose}>{t("thread.back")}</Button>}
        />
      </div>
    );

  const th = detail.thread;
  const canAct = detail.can_act;
  const inSpam = th.folder_ids.some((id) => folders?.find((f) => f.id === id)?.role === "spam");
  const inInbox = th.folder_ids.some((id) => folders?.find((f) => f.id === id)?.role === "inbox");
  const pills = folderPills(detail, folders, (b) => t(`box.${b as "inbox"}`, { defaultValue: b }));
  const sharedWith = (() => {
    const s = detail.shares;
    if (s.everyone) return t("thread.everyone");
    const names = [...s.team_ids.map((id) => teams?.find((x) => x.id === id)?.name), ...s.user_ids.map((id) => members?.find((m) => m.user.id === id)?.user.name)].filter((x): x is string => !!x);
    if (!names.length) return null;
    if (names.length === 1) return names[0];
    if (names.length === 2) return t("thread.and", { a: names[0], b: names[1] });
    return t("thread.andMore", { list: names.slice(0, 2).join(", "), count: names.length - 2 });
  })();

  // The newest message is open; older ones are a line each. Past five, the middle folds into one row.
  const last = messages.length - 1;
  const isOpen = (id: string, i: number) => (i === last ? foldedLast !== id : expanded.has(id));
  const toggle = (id: string) => setExpanded((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });
  const fold = messages.length > 5 && !showOlder;
  const hiddenCount = fold ? messages.slice(1, -2).filter((m, i) => !isOpen(m.id, i + 1)).length : 0;

  const account = accounts?.find((a) => a.id === detail.account.id);
  // Reply all comes first when the account answers everyone by default; r and a keep their meaning.
  const canReplyAll = !!target && hasReplyAll(target, ownEmail);
  // Who a plain reply goes to, by name: the reply field says so before it is opened.
  const replyTo = (() => {
    const first = target && replyRecipients(target, ownEmail, "reply").to[0];
    if (!first) return undefined;
    const known = [target.from, ...target.reply_to, ...target.to, ...target.cc].find((a) => normEmail(a.email) === normEmail(first));
    return known?.name || first;
  })();
  const replyModes: ("reply" | "reply_all")[] = !canReplyAll ? ["reply"] : (account?.reply_all ?? detail.account.reply_all) ? ["reply_all", "reply"] : ["reply", "reply_all"];
  const replyKind = {
    reply: { icon: <Reply />, label: t("action.reply"), shortcut: "r" },
    reply_all: { icon: <ReplyAll />, label: t("action.replyAll"), shortcut: "a" },
  };
  const composerAccounts = [{ ...detail.account, visibility: account?.visibility, handling_enabled: account?.handling_enabled }];
  const participants = th.participants;
  const composing = !!(editing || composer);
  // Replying or commenting, switched at the top of what is being written (the reply's own
  // kind names it: Reply, Reply all, Forward). A mode switch, never an action button: Send sends.
  // Nothing written yet (commenting): the reply it would open, the account's usual one.
  const writing = composer ?? (editing ? "reply" : (replyModes[0] ?? "reply"));
  const writeKind = writing === "forward" ? { icon: <Forward />, label: t("action.forward") } : writing === "reply_all" ? replyKind.reply_all : replyKind.reply;
  const writeSwitch = (value: "reply" | "comment") => (
    <Segmented
      aria-label={t("thread.replyOrComment")}
      value={value}
      onChange={(v) => {
        if (v === "comment") return setCommentThread(th.id);
        setCommentThread(null);
        if (!composing) return openComposer(replyModes[0] ?? "reply");
        // The switch clicked goes with the comment field: the reply being written takes the focus.
        requestAnimationFrame(() => composerRef.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus());
      }}
      options={[
        { value: "reply", label: writeKind.label, icon: writeKind.icon },
        { value: "comment", label: t("comments.add"), icon: <Lock /> },
      ]}
    />
  );
  // An AI draft open in the composer: its row is hidden meanwhile, so its feedback sits in
  // the bar under it, right of the comment entry. The newest copy says whether feedback was given.
  const composingAI = editing ? (all.find((m) => m.id === editing.id)?.ai_draft ?? editing.ai_draft) : undefined;
  const feedbackButton = composingAI && (
    <>
      <Tooltip content={t("aiFeedback.description", { name: composingAI.client })}>
        <Button size="md" variant="ghost" icon={<MessageSquareText />} onClick={() => setComposerFeedback(true)}>
          {composingAI.has_feedback ? t("aiFeedback.edit") : t("aiFeedback.give")}
        </Button>
      </Tooltip>
      <AIDraftFeedbackDialog draft={composingAI} threadId={th.id} open={composerFeedback} onOpenChange={setComposerFeedback} />
    </>
  );
  const commentsButton = detail.comments.length > 0 && (
    <Tooltip content={t("thread.showComments")}>
      <Button size="md" variant="ghost" icon={<MessageSquare />} aria-label={t("list.comments", { count: detail.comments.length })} onClick={showComments}>
        <Count n={detail.comments.length} className="text-[11.5px]" />
      </Button>
    </Tooltip>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="@container flex h-12 shrink-0 items-center gap-0.5 border-b border-line px-3">
        <HeaderButton label={t("thread.back")} shortcut="escape" onClick={onClose}>
          <ArrowLeft />
        </HeaderButton>
        {onToggleList && (
          // Only where the list sits beside the conversation; narrower screens already give it the full width.
          <span className="hidden lg:flex">
            <HeaderButton label={listOpen ? t("thread.hideList") : t("thread.showList")} shortcut="[" active={listOpen} onClick={onToggleList}>
              <PanelLeft />
            </HeaderButton>
          </span>
        )}
        <span aria-hidden className="mx-1.5 h-4 w-px bg-line" />
        {canAct && (
          <>
            {inInbox || !inSpam ? (
              <HeaderButton label={t("action.archive")} text={t("action.archive")} shortcut="e" onClick={() => onAction("archive")}>
                <Archive />
              </HeaderButton>
            ) : null}
            {!inInbox && (
              <HeaderButton label={t("action.inbox")} text={t("box.inbox")} onClick={() => onAction("inbox")}>
                <Inbox />
              </HeaderButton>
            )}
            <HeaderButton label={t("action.trash")} text={t("box.trash")} shortcut="#" onClick={() => onAction("trash")}>
              <Trash2 />
            </HeaderButton>
            {/* The bar keeps the everyday actions; Spam and Mark as unread are in More. */}
            <MovePicker
              accountId={detail.account.id}
              folders={moveFolders}
              categories={accountCategories(account)}
              current={th.category ?? PRIMARY}
              open={moveOpen}
              onOpenChange={setMoveOpen}
              onMove={move}
              trigger={
                <span className="flex">
                  <HeaderButton label={t("action.move")} text={t("action.moveShort")} shortcut="m">
                    <Folder />
                  </HeaderButton>
                </span>
              }
            />
            {hasLabels && (
              <LabelsPicker
                accountId={account?.microsoft_shared_mailbox ? undefined : detail.account.id}
                folders={folders ?? []}
                applied={labelIds}
                open={labelOpen}
                onOpenChange={setLabelOpen}
                onToggle={(id, on, name) => onAction(on ? "label" : "unlabel", { folderId: id, label: name, silent: true })}
                trigger={
                  <span className="flex">
                    <HeaderButton label={t("action.label")} text={t("action.label")} shortcut="l">
                      <Tag />
                    </HeaderButton>
                  </span>
                }
              />
            )}
            <span aria-hidden className="mx-1.5 h-4 w-px bg-line" />
            <HeaderButton label={th.starred ? t("action.unstar") : t("action.star")} shortcut="s" pressed={th.starred} onClick={() => onAction(th.starred ? "unstar" : "star", { silent: true })}>
              <Star className={cn(th.starred && "fill-current")} />
            </HeaderButton>
            {!account?.handling_enabled ? (
              // Always in view, so it is found where Gmail and Outlook keep it, and says why it is off (GH#532).
              <SnoozeUnavailable accounts={account ? [account] : []} />
            ) : (
              <>
                <HeaderButton label={th.needs_action ? t("action.done") : t("action.needsAction")} pressed={!th.needs_action} onClick={() => onAction(th.needs_action ? "done" : "needs_action", { silent: true })}>
                  <Check />
                </HeaderButton>
                {/* The ticket snooze picker, as is (contracts/collab.md "Snooze"). */}
                <SnoozeMenu
                  onSnooze={(at) => onAction("snooze", { until: at.toISOString() })}
                  // Gmail's own snooze reaches us as an archive (GH#533): say so where it matters.
                  note={account.provider === "google" ? t("action.snoozeGmailNote") : undefined}
                />
                {th.snoozed_until && (
                  // The date when it is a week or more away, so a snooze in February never reads as this week (GH#729).
                  <span className="mono ml-1 hidden whitespace-nowrap text-[11px] text-fg-4 sm:inline" title={t("thread.snoozedUntil", { when: fullDate(th.snoozed_until) })}>
                    {upcomingTime(th.snoozed_until)}
                  </span>
                )}
              </>
            )}
          </>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          {position && <span className="mono mr-1 hidden whitespace-nowrap text-[11px] text-fg-4 sm:inline">{position.index} / {position.total}</span>}
          <HeaderButton label={t("action.prev")} shortcut="k" onClick={onPrev} disabled={!onPrev}>
            <ChevronUp />
          </HeaderButton>
          <HeaderButton label={t("action.next")} shortcut="j" onClick={onNext} disabled={!onNext}>
            <ChevronDown />
          </HeaderButton>
          {canAct && (
            <>
              <span aria-hidden className="mx-1.5 h-4 w-px bg-line" />
              <Button size="sm" variant="ghost" icon={<Users />} onClick={() => setShare(true)}>
                {t("action.share")}
              </Button>
              <AssignPicker
                value={th.assignees.map((a) => a.id)}
                onChange={(ids) => assign.mutate(ids)}
                open={assignOpen}
                onOpenChange={setAssignOpen}
                trigger={
                  <Button size="sm" variant="ghost" icon={th.assignees.length ? undefined : <UserPlus />} aria-label={t("action.assign")}>
                    {th.assignees.length ? <AvatarStack size="xs" max={3} people={th.assignees.map((a) => ({ id: a.id, name: a.name, avatar: a.avatar_url }))} /> : t("action.assign")}
                  </Button>
                }
              />
            </>
          )}
          <Menu>
            <MenuTrigger asChild>
              <button
                type="button"
                aria-label={t("action.more")}
                className="flex size-7 items-center justify-center rounded-md text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:shadow-[0_0_0_2px_var(--focus)] data-[state=open]:bg-hover data-[state=open]:text-fg"
              >
                <MoreHorizontal className="size-[15px]" />
              </button>
            </MenuTrigger>
            <MenuContent>
              {canAct && (
                <>
                  {replyModes.map((mode) => (
                    <MenuItem key={mode} icon={replyKind[mode].icon} shortcut={replyKind[mode].shortcut} onSelect={() => openComposer(mode)}>
                      {replyKind[mode].label}
                    </MenuItem>
                  ))}
                  <MenuItem icon={<Forward />} shortcut="f" onSelect={() => openComposer("forward")}>
                    {t("action.forward")}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem icon={th.unread ? <MailOpen /> : <Mail />} shortcut={th.unread ? "shift i" : "shift u"} onSelect={() => onAction(th.unread ? "read" : "unread", { silent: true })}>
                    {th.unread ? t("action.read") : t("action.unread")}
                  </MenuItem>
                  <MenuItem icon={inSpam ? <ShieldCheck /> : <ShieldAlert />} shortcut={inSpam ? undefined : "!"} onSelect={() => onAction(inSpam ? "not_spam" : "spam")}>
                    {inSpam ? t("action.notSpam") : t("action.spam")}
                  </MenuItem>
                  <MenuSeparator />
                </>
              )}
              <MenuItem icon={<AtSign />} onSelect={() => setFollowing(!detail.following)}>
                {detail.following ? t("action.unfollow") : t("action.follow")}
              </MenuItem>
              <MenuItem
                icon={<Link2 />}
                onSelect={() => {
                  void navigator.clipboard?.writeText(`${location.origin}/mail/all/${th.id}`).then(() => toast.success(t("action.linkCopied")));
                }}
              >
                {t("action.copyLink")}
              </MenuItem>
              <MenuItem
                icon={<ClipboardCopy />}
                onSelect={() => {
                  void copyText(mailThreadPrompt(detail, location.origin)).then((ok) => (ok ? toast.success(t("action.copiedForAgent")) : toast.error(t("action.copyFailed"))));
                }}
              >
                {t("action.copyForAgent")}
              </MenuItem>
              <MenuItem
                icon={<RefreshCw />}
                disabled={syncNow.syncing}
                onSelect={() => {
                  const onQueued = () => toast.info(t("toast.syncing", { name: detail.account.name || detail.account.email }));
                  if (account) syncNow.sync(account, { onQueued, onError: (e) => toast.error(e) });
                  else void api.collab.accounts.sync(detail.account.id).then(onQueued, (e) => toast.error(e));
                }}
              >
                {t("action.syncAccount")}
              </MenuItem>
              {account?.can_manage && (
                <MenuItem icon={<Settings />} onSelect={() => void navigate({ to: "/settings/mail-accounts/$accountId", params: { accountId: detail.account.id } })}>
                  {t("action.openAccount")}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
          <span aria-hidden className="mx-1 h-4 w-px bg-line" />
          <span data-people-toggle className="flex">
            <HeaderButton label={panelOpen ? t("people.hide") : t("people.show")} shortcut="]" active={panelOpen} onClick={togglePanel}>
              <PanelRight />
            </HeaderButton>
          </span>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[760px] flex-col px-6 pb-14 pt-9 md:px-10">
          <div className="mb-4 flex flex-col gap-3">
            <h1 className="text-[23px] font-semibold leading-[30px] tracking-[-0.025em]" data-ph-mask>
              {subject}
            </h1>
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-3">
              <span className="inline-flex h-[18px] items-center gap-1.5 rounded-sm bg-hover px-1.5 font-medium text-fg-2">
                <AccountDot color={detail.account.color} />
                {detail.account.name || detail.account.email}
              </span>
              {th.to_address && (
                <Tooltip content={t("thread.toAliasHint")}>
                  <button
                    type="button"
                    onClick={() => void navigate({ to: "/mail/$box/{-$threadId}", params: { box: "inbox", threadId: undefined }, search: { account: detail.account.id, to: th.to_address! } })}
                    className="mono inline-flex h-[18px] items-center gap-1 rounded-sm bg-tone-blue-soft px-1.5 text-[11px] text-tone-blue outline-none hover:brightness-95 focus-visible:shadow-[0_0_0_2px_var(--focus)]"
                  >
                    <AtSign className="size-3" />
                    {t("thread.toAlias", { email: th.to_address })}
                  </button>
                </Tooltip>
              )}
              {detail.ticket && (
                <Tooltip content={t("thread.ticketHint", { subject: detail.ticket.subject })}>
                  <Link
                    to="/inbox/$folder/{-$ticketId}"
                    params={{ folder: "open", ticketId: detail.ticket.id }}
                    className="inline-flex h-[18px] items-center gap-1 rounded-sm bg-hover px-1.5 text-[11px] font-medium text-fg-2 outline-none hover:text-fg focus-visible:shadow-[0_0_0_2px_var(--focus)]"
                  >
                    <Ticket className="size-3 text-fg-4" />
                    {t("thread.onTicket", { number: detail.ticket.number })}
                  </Link>
                </Tooltip>
              )}
              {pills.map((p) => (
                <LabelPill key={p.id} name={p.name} color={p.color} />
              ))}
              {sharedWith && (
                <span className="inline-flex items-center gap-1 pl-1">
                  <Users className="size-3 text-fg-4" />
                  {t("thread.sharedWith", { who: sharedWith })}
                </span>
              )}
              {th.assignees.length > 0 && (
                <span className="inline-flex items-center gap-1 pl-1">
                  <UserPlus className="size-3 text-fg-4" />
                  {t("thread.assignedTo", { who: th.assignees.map((a) => a.name).join(", ") })}
                </span>
              )}
              {detail.following && (
                <Tooltip content={t("action.unfollow")}>
                  <button
                    type="button"
                    onClick={() => setFollowing(false)}
                    aria-label={t("action.unfollow")}
                    className="group inline-flex h-[18px] items-center gap-1 rounded-sm pl-1 pr-1 text-fg-3 outline-none hover:bg-hover hover:text-fg focus-visible:shadow-[0_0_0_2px_var(--focus)]"
                  >
                    <AtSign className="size-3 text-fg-4" />
                    {t("thread.following")}
                    <X className="size-3 text-fg-4 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none" />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          {messages.map((m, i) => {
            if (fold && i > 0 && i < messages.length - 2 && !isOpen(m.id, i)) {
              // The first folded message stands for all of them.
              const firstFolded = messages.findIndex((x, j) => j > 0 && j < messages.length - 2 && !isOpen(x.id, j));
              if (i !== firstFolded) return null;
              return (
                <button
                  key="older"
                  type="button"
                  onClick={() => setShowOlder(true)}
                  className="relative my-1 flex h-7 items-center justify-center text-[11.5px] text-fg-3 outline-none hover:text-fg focus-visible:text-fg"
                >
                  <span aria-hidden className="absolute inset-x-0 top-1/2 h-px bg-line" />
                  <span className="relative rounded-full border border-line bg-surface px-2.5 py-0.5">{t("thread.older", { count: hiddenCount })}</span>
                </button>
              );
            }
            return <MailMessageItem key={m.id} m={m} picture={pictures.get(normEmail(m.from.email))} open={isOpen(m.id, i)} onToggle={() => (i === last ? setFoldedLast((f) => (f === m.id ? null : m.id)) : toggle(m.id))} />;
          })}

          {/* Its next follow-up, until someone writes (contracts/collab.md "Follow-ups"). It sits right
              under the sent messages it follows, above any drafts, so it never reads as part of a draft. */}
          {detail.follow_up && <FollowUpNotice threadId={th.id} followUp={detail.follow_up} canAct={canAct} />}

          {drafts.map((m) => (canAct ? <DraftRow key={m.id} m={m} composing={!!composer || !!editing} onOpen={() => editDraft(m)} /> : <MailMessageItem key={m.id} m={m} open={false} onToggle={() => undefined} />))}

          {/* AI keys that looked at it in the queue and handed it back (contracts/collab.md "AI notes"). */}
          {detail.ai_skips?.map((s) => {
            const line = s.reason ? t("comments.aiSkipped", { name: s.client, reason: s.reason }) : t("comments.aiSkippedNoReason", { name: s.client });
            // One line: a long reason is cut short and reads in full on hover.
            return (
              <p key={`${s.client}-${s.at}`} className={cn("flex min-h-7 min-w-0 items-center gap-1.5 px-1 text-[11.5px]", tone[AI_TONE].text)}>
                <Sparkles className="size-3 shrink-0" aria-hidden />
                <Tooltip content={line}>
                  <span data-text className="min-w-0 cursor-text select-text truncate">
                    {line}
                  </span>
                </Tooltip>
              </p>
            );
          })}
          {canAct && detail.unused_ai_drafts?.map((d) => <UnusedAIDraft key={d.id} draft={d} threadId={th.id} />)}
          {discardedAI && <AIDraftFeedbackDialog draft={discardedAI} threadId={th.id} open={feedbackOpen} onOpenChange={setFeedbackOpen} defaultReason="should_not_answer" />}

          <AnimatePresence initial={false}>
            {detail.comments.length > 0 && (
              <motion.div
                key="comments"
                ref={commentsRef}
                initial={reduce ? { opacity: 0 } : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={springs.row}
                className={cn("mt-3 scroll-my-4 rounded-lg transition-shadow duration-500 ease-out motion-reduce:transition-none", flash && "shadow-[0_0_0_3px_var(--focus)] duration-150")}
              >
                <Comments detail={detail} onReply={canAct ? replyToComment : undefined} />
              </motion.div>
            )}
          </AnimatePresence>

          {canAct && (editing || composer) && (
            <div ref={composerRef} className="mt-1 scroll-mb-4" hidden={commentMode}>
              <div className="mb-1.5">{writeSwitch("reply")}</div>
              {editing ? (
                <MailComposer
                  key={`draft-${editing.id}-${composerKey}`}
                  variant="inline"
                  threadId={th.id}
                  accounts={composerAccounts}
                  accountId={detail.account.id}
                  message={all.find((m) => m.id === editing.in_reply_to_id) ?? target}
                  initial={draftFromMessage(editing)}
                  suggestions={participants}
                  autoFocus
                  onDraftId={setComposerDraftId}
                  onSent={() => {
                    setEditing(null);
                    setComposerDraftId(null);
                    replied(th.id, th.unread);
                  }}
                  onDiscard={(removed) => {
                    const ai = editing.ai_draft;
                    setEditing(null);
                    setComposerDraftId(null);
                    if (!ai) return;
                    // The feedback form opens at once, not behind a toast that expires (GH#592); closing it skips it.
                    void removed.then((ok) => {
                      if (!ok || shownThread.current !== threadId) return;
                      setDiscardedAI(ai);
                      setFeedbackOpen(true);
                      toast.success(t("aiFeedback.discardedToast", { name: ai.client }));
                    });
                  }}
                />
              ) : composer ? (
                <MailComposer
                  key={`${composer}-${composerKey}`}
                  variant="inline"
                  threadId={th.id}
                  accounts={composerAccounts}
                  accountId={detail.account.id}
                  message={target}
                  initial={startDraft(composer, { message: target, ownEmail, signature: replyFrom ? identitySignature(replyFrom) : detail.account.signature_html, from: replyFrom?.email, forwardBlock })}
                  suggestions={participants}
                  autoFocus
                  onDraftId={setComposerDraftId}
                  onSent={() => {
                    setComposer(null);
                    setComposerDraftId(null);
                    // A forward hands the mail on; it is not an answer to it.
                    if (composer !== "forward") replied(th.id, th.unread);
                  }}
                  onDiscard={() => {
                    setComposer(null);
                    setComposerDraftId(null);
                  }}
                />
              ) : null}
            </div>
          )}
        </div>
      </div>

      <footer className={cn("@container relative z-10 shrink-0 border-t border-line bg-surface transition-shadow duration-200 ease-out", below && "shadow-[0_-8px_16px_-12px_rgb(10_10_10/0.18)] dark:shadow-[0_-8px_16px_-12px_rgb(0_0_0/0.6)]")}>
        <div className="mx-auto w-full max-w-[760px] px-6 py-3 md:px-10">
          {canAct ? (
            commentMode ? (
              <>
                <div className="mb-2 flex items-center justify-between gap-2">
                  {writeSwitch("comment")}
                  <span className="flex items-center gap-1">
                    {commentsButton}
                    {feedbackButton}
                  </span>
                </div>
                <p className="mb-1.5 flex items-center gap-1.5 rounded-md bg-note px-2.5 py-1.5 text-[11.5px] text-fg-3">
                  <Lock aria-hidden className="size-3 shrink-0 text-fg-4" />
                  {t("comments.internalHint")}
                </p>
                <CommentBar ref={commentBar} detail={detail} onPosted={(id) => (posted.current = id)} />
              </>
            ) : (
              // One line until it is used: the account's usual reply as a field to click into, the other
              // ways to answer beside it. While a reply is written they step aside; the comment entry and count stay.
              <div className="flex items-center gap-1.5">
                {!composing && (
                  <>
                    <button
                      type="button"
                      aria-label={replyKind[replyModes[0]].label}
                      onClick={() => openComposer(replyModes[0])}
                      className="flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-line bg-surface px-3.5 text-left text-[13.5px] text-fg-4 shadow-[var(--shadow-xs)] outline-none transition-[border-color,color] duration-100 hover:border-line-strong hover:text-fg-3 focus-visible:shadow-[0_0_0_2px_var(--focus)] [&_svg]:size-4 [&_svg]:shrink-0"
                    >
                      {replyKind[replyModes[0]].icon}
                      <span className="min-w-0 flex-1 truncate" data-ph-mask>
                        {replyModes[0] === "reply" && replyTo ? t("thread.replyToName", { name: replyTo }) : replyKind[replyModes[0]].label}
                      </span>
                      <Kbd className="hidden @[28rem]:inline-flex">{replyKind[replyModes[0]].shortcut}</Kbd>
                    </button>
                    {replyModes.slice(1).map((mode) => (
                      <Tooltip key={mode} content={replyKind[mode].label} shortcut={replyKind[mode].shortcut}>
                        <Button size="md" variant="ghost" square icon={replyKind[mode].icon} aria-label={replyKind[mode].label} onClick={() => openComposer(mode)} />
                      </Tooltip>
                    ))}
                    <Tooltip content={t("action.forward")} shortcut="f">
                      <Button size="md" variant="ghost" square icon={<Forward />} aria-label={t("action.forward")} onClick={() => openComposer("forward")} />
                    </Tooltip>
                  </>
                )}
                <span className={cn("flex items-center gap-1", composing && "ml-auto")}>
                  <Tooltip content={t("comments.internalHint")} shortcut="shift c">
                    <Button size="md" variant="ghost" icon={<MessageSquarePlus />} aria-label={t("comments.add")} onClick={() => setCommentThread(th.id)}>
                      <span className="hidden @[28rem]:inline">{t("comments.add")}</span>
                    </Button>
                  </Tooltip>
                  {commentsButton}
                  {feedbackButton}
                </span>
              </div>
            )
          ) : (
            <p className="rounded-md bg-sunken px-3 py-2 text-[12px] text-fg-3">{t("thread.readOnly")}</p>
          )}
        </div>
      </footer>
      </div>
      <AnimatePresence initial={false}>
        {panelOpen &&
          (wide ? (
            <motion.aside
              key="docked"
              aria-label={t("people.title")}
              initial={reduce ? { opacity: 0 } : { width: 0, opacity: 0 }}
              animate={reduce ? { opacity: 1 } : { width: 300, opacity: 1 }}
              exit={reduce ? { opacity: 0 } : { width: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="shrink-0 overflow-hidden border-l border-line"
            >
              <div className="h-full w-[300px] overflow-y-auto">
                <PersonPanel detail={detail} onOpenThread={(id) => onOpenThread?.(id)} onShowAll={(email) => onShowPerson?.(email)} />
              </div>
            </motion.aside>
          ) : (
            <motion.aside
              key="sheet"
              ref={sheetRef}
              aria-label={t("people.title")}
              initial={reduce ? { opacity: 0 } : { x: 24, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              exit={reduce ? { opacity: 0 } : { x: 24, opacity: 0 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="absolute inset-y-0 right-0 z-20 w-[300px] max-w-full overflow-y-auto border-l border-line bg-surface shadow-[-12px_0_32px_-16px_rgb(10_10_10/0.25)] dark:shadow-[-12px_0_32px_-16px_rgb(0_0_0/0.7)]"
            >
              <PersonPanel
                detail={detail}
                onOpenThread={(id) => {
                  setSheet(false);
                  onOpenThread?.(id);
                }}
                onShowAll={(email) => {
                  setSheet(false);
                  onShowPerson?.(email);
                }}
              />
            </motion.aside>
          ))}
      </AnimatePresence>
      </div>
      <ShareDialog detail={detail} open={share} onOpenChange={setShare} />
    </div>
  );
});
