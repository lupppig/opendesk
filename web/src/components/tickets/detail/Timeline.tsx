import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlarmClock, Hand, MousePointerClick, ShieldAlert, Sparkles, ArrowRightLeft, CircleDot, GitMerge, Link2, MailX, MessagesSquare, PencilLine, Star, Tag as TagIcon, TimerOff, Trash2, Undo2, Users, UserRound, Reply } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useReducedMotion } from "motion/react";
import { create } from "zustand";
import type { Activity, Mailbox, Member, Message, Priority, Tag, Team, Thread, TicketStatus, UserRef } from "@/lib/api/types";
import { dayLabel, fullDate, relShort, shortDate } from "@/lib/format";
import { q } from "@/lib/queries";
import { useRealtime, isCustomerTyping } from "@/lib/realtime/store";
import { Skeleton } from "@/components/ui/skeleton";
import { TagChip } from "@/components/ui/badge";
import { cn } from "@/lib/cn";
import { AI_TONE, tone } from "@/lib/tones";
import { Tooltip } from "@/components/ui/tooltip";
import { PriorityIcon, priorityOrder, SeverityChip, severityLabel, StatusIcon, statusOrder } from "../bits";
import { isSeverity, pct } from "@/lib/decisions";
import { MessageItem, type ThreadActions } from "./MessageItem";
import { LiveAgentReply } from "./AgentReply";
import { WhyPopover } from "./WhyPopover";
import { ProcedureLog } from "./ProcedureLog";
import { CallEntry } from "./CallEntry";
import { latestMessageFloor, stickToBottom, type Stick } from "./stickToBottom";
import { BotFace } from "@/components/bots/BotFace";
import { isAIActor, OllieAvatar, useAssistantName } from "../ollie";
import { fieldText, useDisplay, useTicketFields, type CustomField } from "../fields";
import { messageSide, sideClass } from "./messageFrame";
import { useConversationLayout } from "@/lib/conversationLayout";
import { conversationMaxWidth, useConversationWidth } from "@/lib/conversationWidth";

type Item = { kind: "message"; at: string; m: Message } | { kind: "activity"; at: string; a: Activity };

/** The message the timeline brings into view and rings for a moment; `at` tells two asks for the same one apart. */
const usePointedAt = create<{ id: string | null; at: number }>(() => ({ id: null, at: 0 }));

/** Shows a message in the timeline (a side conversation in the sidebar points at its latest). */
export function showInTimeline(messageId: string) {
  usePointedAt.setState({ id: messageId, at: Date.now() });
}

/** A user in activity data: a UserRef, or a user id (resolved through the members list). */
function ref(v: unknown, members: Member[] | undefined): UserRef | null {
  if (v && typeof v === "object" && "name" in (v as object)) return v as UserRef;
  if (typeof v === "string") return members?.find((m) => m.user.id === v)?.user ?? { id: v, name: "a former member", email: "", avatar_url: "" };
  return null;
}

function actorName(a: Activity, t: TFunction<"inbox">, ollie: string) {
  // The AI acts on someone's behalf (actor.user), but the change is Ollie's.
  if (isAIActor(a.actor)) return ollie;
  if (a.actor.user) return a.actor.user.name;
  // An API key's change (a routine, an integration) names the key it was made with.
  if (a.actor.api_key?.name) return a.actor.api_key.name;
  if (typeof a.data.automation_name === "string") return t("activity.automationNamed", { name: a.data.automation_name });
  if (a.actor.type === "automation") return t("activity.automation");
  if (a.actor.type === "contact") return t("activity.customer");
  return "opendesk";
}

/** The bot an AI activity names (data.bot, as it was called then), else the assistant. */
function botWho(d: Record<string, unknown>, ollie?: string): { who?: string } {
  if (typeof d.bot === "string" && d.bot) return { who: d.bot };
  return ollie ? { who: ollie } : {};
}

const B = <span className="font-medium text-fg-2" />;
const M = <span className="mono text-fg-2" />;

type Line = { icon: ReactNode; text: ReactNode; hue?: "red" | "amber" | "ai" };

/** Only https links from other tools are opened. */
function safeLink(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

type Ctx = { teams?: Team[]; members?: Member[]; tags?: Tag[]; fields?: CustomField[]; mailboxes?: Mailbox[]; display: ReturnType<typeof useDisplay>; ollie: string };

/** A team in activity data: an id, a name (older activities) or an object with one. */
function teamLabel(v: unknown, teams: Team[] | undefined): string | null {
  if (!v) return null;
  if (typeof v === "object" && "name" in (v as object)) return String((v as { name: unknown }).name);
  if (typeof v === "string") return teams?.find((x) => x.id === v)?.name ?? (/^[0-9a-f-]{36}$/i.test(v) ? null : v);
  return null;
}

function contactLabel(v: unknown, t: TFunction<"inbox">): string {
  if (v && typeof v === "object") {
    const contact = v as { name?: unknown; email?: unknown };
    if (typeof contact.name === "string" && contact.name) return contact.name;
    if (typeof contact.email === "string" && contact.email) return contact.email;
  }
  return t("activity.noContact");
}

/** An address in activity data: a mailbox id, an email or an object with one. */
function addressOf(v: unknown, mailboxes: Mailbox[] | undefined): string | null {
  if (!v) return null;
  if (typeof v === "object" && "email" in (v as object)) return String((v as { email: unknown }).email);
  if (typeof v === "string") return v.includes("@") ? v : (mailboxes?.find((m) => m.id === v)?.email ?? null);
  return null;
}

function describe(a: Activity, t: TFunction<"inbox">, { teams, members, tags, fields, mailboxes, display, ollie }: Ctx): Line {
  const who = actorName(a, t, ollie);
  const d = a.data;
  const line = (key: Parameters<TFunction<"inbox">>[0], values: Record<string, unknown> = {}) => (
    <Trans t={t} i18nKey={key as never} values={{ who, ...values }} components={{ b: B, m: M }} />
  );
  switch (a.type) {
    case "note_edited":
      return { icon: <PencilLine />, text: line("activity.noteEdited") };
    case "note_deleted":
      return { icon: <Trash2 />, text: line("activity.noteDeleted") };
    case "reply_retracted":
      return { icon: <Undo2 />, text: line("activity.replyRetracted") };
    case "message_deleted":
      return { icon: <Trash2 />, text: line("activity.messageDeleted") };
    case "message_purged":
      return { icon: <Trash2 />, text: line("activity.messagePurged") };
    case "message_restored":
      return { icon: <Undo2 />, text: line("activity.messageRestored") };
    case "note_sent_as_reply":
      return { icon: <Reply />, text: line("activity.noteSentAsReply") };
    case "status_changed": {
      const to = d.to as TicketStatus;
      if (d.reason === "thread_replied") {
        // An answer in a third-party thread brought a waiting ticket back.
        return { icon: <MessagesSquare />, text: line("activity.statusThread") };
      }
      if (d.reason === "reply_not_delivered") {
        // A reply that did not reach the customer brought the ticket back.
        return { icon: <MailX />, hue: "red", text: line("activity.statusNotDelivered") };
      }
      if (d.reason === "sender_unverified") {
        // A reply that failed sender checks did not reopen the ticket.
        return {
          icon: <ShieldAlert />,
          hue: "amber",
          text: line("activity.statusKept", { status: statusOrder.includes(to) ? display.status(to) : String(d.to) }),
        };
      }
      return {
        icon: statusOrder.includes(to) ? <StatusIcon status={to} className="size-3" /> : <CircleDot />,
        text: line("activity.status", { status: (statusOrder.includes(to) ? display.status(to) : String(d.to)).toLowerCase() }),
      };
    }
    case "priority_changed": {
      const to = d.to as Priority;
      return {
        icon: priorityOrder.includes(to) ? <PriorityIcon priority={to} className="size-3" /> : <CircleDot />,
        text: line("activity.priority", { priority: priorityOrder.includes(to) ? display.priority(to) : String(d.to) }),
      };
    }
    case "severity_changed": {
      const to = d.to;
      return isSeverity(to)
        ? { icon: <SeverityChip severity={to} className="h-[13px] min-w-[18px] px-0.5 text-[8.5px]" />, text: line("activity.severity", { severity: severityLabel(to) }) }
        : { icon: <CircleDot />, text: line("activity.severityCleared") };
    }
    case "assigned": {
      const to = ref(d.to, members);
      // A customer's follow-up of a closed ticket, given to whoever had that ticket.
      if (to && d.via === "previous_ticket") {
        // A closed ticket in another, private team is not named.
        if (typeof d.previous_ticket_number === "number") {
          return { icon: <UserRound />, text: line("activity.assignedFollowUp", { to: to.name, number: d.previous_ticket_number }) };
        }
        return { icon: <UserRound />, text: line("activity.assignedFollowUpHidden", { to: to.name }) };
      }
      return {
        icon: <UserRound />,
        text: to ? (a.actor.user?.id === to.id && !isAIActor(a.actor) ? line("activity.took") : line("activity.assigned", { to: to.name })) : line("activity.unassigned"),
      };
    }
    case "team_changed": {
      const to = teamLabel(d.to, teams);
      const from = teamLabel(d.from, teams);
      const rule = typeof d.rule_name === "string" ? d.rule_name : null;
      const main = !to
        ? line("activity.teamRemoved")
        : d.via === "rule" && rule
          ? line("activity.teamRule", { team: to, rule })
          : from
            ? line("activity.teamFrom", { from, team: to })
            : line("activity.team", { team: to });
      const replyTo = addressOf(d.mailbox_to, mailboxes);
      return {
        icon: <Users />,
        text: replyTo ? (
          <>
            {main}
            <span className="text-fg-4"> · </span>
            {line("activity.replyAddress", { address: replyTo })}
          </>
        ) : (
          main
        ),
      };
    }
    case "contact_changed":
      return {
        icon: <Users />,
        // A ticket opened by the workspace's own mail goes to the person who answered it.
        text: line(d.reason === "customer_answered" ? "activity.contactAnswered" : "activity.contactChanged", {
          from: contactLabel(d.from, t),
          to: contactLabel(d.to, t),
        }),
      };
    case "tagged":
    case "untagged": {
      const raw = d.tag as string | { name?: string; color?: string | null } | undefined;
      const name = typeof raw === "string" ? raw : (raw?.name ?? "");
      const color = (typeof raw === "object" ? raw?.color : null) ?? tags?.find((x) => x.name === name)?.color;
      return {
        icon: <TagIcon />,
        text: (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {line(a.type === "tagged" ? "activity.tagged" : "activity.untagged")}
            <TagChip name={name} color={color} className={cn(a.type === "untagged" && "opacity-60")} />
          </span>
        ),
      };
    }
    case "field_changed": {
      const f = fields?.find((x) => x.key === d.key);
      const name = f?.name ?? (typeof d.name === "string" ? d.name : typeof d.key === "string" ? d.key : "");
      const to = fieldText(f, d.to, (id) => members?.find((m) => m.user.id === id)?.user.name) || null;
      return { icon: <PencilLine />, text: to ? line("activity.fieldSet", { field: name, value: to }) : line("activity.fieldCleared", { field: name }) };
    }
    case "sla_breached":
      return { icon: <TimerOff />, hue: "red", text: line(d.kind === "first_response" ? "activity.slaFirst" : "activity.slaResolution") };
    case "follow_up_skipped":
      // A chat reply that could not be emailed to the visitor who had left.
      return { icon: <MailX />, hue: "amber", text: line("activity.followUpSkipped") };
    case "subject_changed":
      return { icon: <ArrowRightLeft />, text: line("activity.subject") };
    case "alias_changed":
      return { icon: <ArrowRightLeft />, text: line("activity.alias") };
    case "snoozed":
      return { icon: <AlarmClock />, text: typeof d.until === "string" ? line("activity.snoozedUntil", { when: shortDate(d.until) }) : line("activity.snoozed") };
    case "unsnoozed":
      return { icon: <AlarmClock />, text: line("activity.unsnoozed") };
    case "marked_spam":
      return { icon: <ShieldAlert />, text: line("activity.spam") };
    case "unmarked_spam":
      return { icon: <ShieldAlert />, text: line("activity.unspam") };
    case "deleted":
      return { icon: <Trash2 />, text: line("activity.ticketDeleted") };
    case "restored":
      return { icon: <Undo2 />, text: line("activity.ticketRestored") };
    case "custom_updated":
      return { icon: <ArrowRightLeft />, text: Array.isArray(d.keys) ? line("activity.customKeys", { keys: (d.keys as string[]).join(", ") }) : line("activity.custom") };
    case "merged": {
      const into = typeof d.into_number === "number" ? { number: d.into_number } : typeof d.into === "object" ? (d.into as { number?: number }) : undefined;
      const from = typeof d.from_number === "number" ? { number: d.from_number } : (d.from as { number?: number } | undefined);
      if (into?.number) return { icon: <GitMerge />, text: line("activity.mergedInto", { number: into.number }) };
      if (from?.number) return { icon: <GitMerge />, text: line("activity.mergedFrom", { number: from.number }) };
      // The target is in a private team the viewer may not see: it is not named.
      return { icon: <GitMerge />, text: line("activity.mergedIntoHidden") };
    }
    case "linked":
    case "unlinked": {
      const href = safeLink(d.url);
      const title = (typeof d.title === "string" && d.title) || (href ? new URL(href).host : "");
      return {
        icon: <Link2 />,
        text: (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="shrink-0">{line(a.type === "linked" ? "activity.linked" : "activity.unlinked")}</span>
            {href && a.type === "linked" ? (
              <a href={href} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate font-medium text-fg-2 underline decoration-line-strong underline-offset-2 hover:text-fg">
                {title}
              </a>
            ) : (
              <span className="min-w-0 truncate font-medium text-fg-3">{title}</span>
            )}
          </span>
        ),
      };
    }
    case "linked_ticket":
    case "unlinked_ticket": {
      const linked = a.type === "linked_ticket";
      const number = typeof d.number === "number" ? d.number : null;
      const id = typeof d.ticket_id === "string" ? d.ticket_id : null;
      // The other ticket is in a private team the viewer may not see: it is not named.
      if (number === null || !id) return { icon: <Link2 />, text: line(linked ? "activity.linkedTicketHidden" : "activity.unlinkedTicketHidden") };
      const subject = typeof d.subject === "string" ? d.subject : "";
      return {
        icon: <Link2 />,
        text: (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="shrink-0">{line(linked ? "activity.linkedTicket" : "activity.unlinkedTicket")}</span>
            <Link to="/inbox/$folder/{-$ticketId}" params={{ folder: "open", ticketId: id }} className="min-w-0 truncate font-medium text-fg-2 underline decoration-line-strong underline-offset-2 hover:text-fg">
              #{number}
              {subject && ` ${subject}`}
            </Link>
          </span>
        ),
      };
    }
    case "csat_received":
      return {
        icon: <Star className={tone.amber.text} />,
        text: (
          <>
            {line("activity.csat", { score: String(d.score) })}
            {typeof d.comment === "string" && d.comment ? <span className="text-fg-3"> · “{d.comment}”</span> : null}
          </>
        ),
      };
    case "ai_triaged":
      return {
        icon: <Sparkles />,
        hue: "ai",
        text: typeof d.category === "string" ? line("activity.triagedAs", { category: d.category.replace(/_/g, " ") }) : line("activity.triaged"),
      };
    case "ai_answered":
      return { icon: <Sparkles />, hue: "ai", text: line(d.channel === "email" ? "activity.aiAnsweredEmail" : "activity.aiAnswered") };
    case "ai_procedure_ran": {
      const name = String(d.name ?? "");
      const key = d.outcome === "failed" ? "activity.procedureFailed" : d.outcome === "nothing_to_do" ? "activity.procedureNothing" : "activity.procedureRan";
      return { icon: <Sparkles />, hue: "ai", text: line(key, { name }) };
    }
    case "panel_action":
      return {
        icon: <MousePointerClick />,
        text: line(d.ok === false ? "activity.panelActionFailed" : "activity.panelAction", { label: String(d.label ?? d.action ?? ""), panel: String(d.panel ?? ""), message: String(d.message ?? "") }),
      };
    case "ai_suggested_reply":
      return { icon: <Sparkles />, hue: "ai", text: line("activity.aiSuggested") };
    case "ai_suggested_reply_sent":
      return { icon: <Sparkles />, text: line("activity.aiSuggestedSent", { ollie }) };
    case "thread_started":
      return {
        icon: <MessagesSquare />,
        text: line("activity.threadStarted", { subject: String(d.subject ?? ""), to: Array.isArray(d.to) ? d.to.join(", ") : "" }),
      };
    case "thread_closed":
      return { icon: <MessagesSquare />, text: line("activity.threadClosed", { subject: String(d.subject ?? "") }) };
    case "thread_reopened":
      return { icon: <MessagesSquare />, text: line("activity.threadReopened", { subject: String(d.subject ?? "") }) };
    case "ai_handoff":
      if (a.actor.type === "contact") return { icon: <Hand />, text: line("activity.handoffCustomer") };
      // The bot that handed over, by the name it had then.
      return { icon: <Hand />, text: line("activity.handoffAi", botWho(d)) };
    case "ai_skipped":
      // The bot that left the message, by the name it had then.
      return { icon: <Sparkles />, hue: "ai", text: line("activity.aiSkipped", botWho(d)) };
    default:
      return { icon: <ArrowRightLeft />, text: line("activity.other", { type: a.type }) };
  }
}

function ActivityLine({ a }: { a: Activity }) {
  const { t } = useTranslation("inbox");
  useTranslation("indicators");
  const { data: teams } = useQuery(q.teams());
  const { data: members } = useQuery(q.members());
  const { data: tags } = useQuery(q.tags());
  const { data: mailboxes } = useQuery(q.mailboxes());
  const { data: fields } = useTicketFields();
  const display = useDisplay();
  const ollie = useAssistantName();
  const line = describe(a, t, { teams, members, tags, fields, mailboxes, display, ollie });
  // A handoff or a message left for the team shows the face of the bot that did it.
  const botId = (a.type === "ai_handoff" || a.type === "ai_skipped") && typeof a.data.bot_id === "string" ? a.data.bot_id : null;
  const { data: bots } = useQuery({ ...q.bots(), enabled: !!botId });
  const bot = botId ? bots?.find((b) => b.id === botId) : undefined;
  // Anything the AI did carries its violet mark as the actor.
  const ai = isAIActor(a.actor) || line.hue === "ai";
  const { text, hue } = line;
  const icon = bot ? <BotFace look={bot.look} image={bot.image_url} size={20} /> : ai ? <OllieAvatar size={20} className="rounded-sm" /> : line.icon;
  return (
    <div className="flex items-center gap-2.5 py-1 pl-[18px] text-[12px] text-fg-3">
      <span
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-sm [&_svg]:size-3",
          ai ? "" : hue === "red" ? tone.red.chip : hue === "amber" ? tone.amber.chip : hue === "ai" ? tone[AI_TONE].chip : "bg-sunken text-fg-3",
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 truncate">{text}</span>
      {a.type === "ai_skipped" && <SkippedWhy data={a.data} ollie={ollie} />}
      {ai && <DecisionMeta a={a} ollie={ollie} />}
      {a.type === "ai_handoff" && <HandoffWhy data={a.data} ollie={ollie} />}
      {a.type === "ai_procedure_ran" && <ProcedureLog data={a.data} />}
      {a.type !== "ai_procedure_ran" && a.data.via === "procedure" && typeof a.data.procedure_name === "string" && (
        <span className="min-w-0 shrink truncate text-[11px] text-fg-4">{t("activity.viaProcedure", { name: a.data.procedure_name })}</span>
      )}
      <span className="flex-1" />
      <Tooltip content={fullDate(a.created_at)}>
        <time dateTime={a.created_at} className="mono shrink-0 text-[10.5px] text-fg-4">
          {relShort(a.created_at)}
        </time>
      </Tooltip>
    </div>
  );
}

const HANDOFF_RULES = ["agent", "visitor_request", "reply_limit", "needs_human"] as const;
type HandoffRule = (typeof HANDOFF_RULES)[number];
const isHandoffRule = (r: unknown): r is HandoffRule => (HANDOFF_RULES as readonly unknown[]).includes(r);

/** Why a handoff happened: the rule that applied, naming the bot that handed over, and when it decided, its own words. */
export function HandoffWhy({ data, ollie }: { data: Record<string, unknown>; ollie: string }) {
  const { t } = useTranslation("inbox");
  if (!isHandoffRule(data.rule)) return null; // older handoffs kept no reason
  const reason = typeof data.reason === "string" ? data.reason : "";
  return (
    <WhyPopover title={t(`activity.handoffRule.${data.rule}`, botWho(data, ollie))}>
      {reason && (
        <p className="mt-1.5 text-[12px] leading-[18px] text-fg-2" data-ph-mask>
          <span className="label-caps mr-1.5">{t("activity.handoffReason")}</span>
          {reason}
        </p>
      )}
    </WhyPopover>
  );
}

const SKIP_REASONS = ["contact_limit", "monthly_cap", "no_balance"] as const;
const isSkipReason = (r: unknown): r is (typeof SKIP_REASONS)[number] => (SKIP_REASONS as readonly unknown[]).includes(r);

/** Why the agent left a message unanswered: the rule that applied, naming the bot that left it. */
export function SkippedWhy({ data, ollie }: { data: Record<string, unknown>; ollie: string }) {
  const { t } = useTranslation("inbox");
  if (!isSkipReason(data.reason)) return null;
  return <WhyPopover title={t(`activity.skippedReason.${data.reason}`, botWho(data, ollie))} />;
}

/** How sure Ollie was about an AI change ({confidence} in the activity data). */
function DecisionMeta({ a, ollie }: { a: Activity; ollie: string }) {
  const { t } = useTranslation("inbox");
  const sure = typeof a.data.confidence === "number" ? pct(a.data.confidence) : null;
  if (sure == null) return null;
  const threshold = typeof a.data.threshold === "number" ? pct(a.data.threshold) : null;
  const note = [t("ollie.setThis", { name: ollie }), t("ollie.sure", { pct: sure }), ...(threshold != null ? [t("ollie.threshold", { pct: threshold })] : [])].join(" · ");
  return (
    <Tooltip content={note}>
      <span className={cn("mono shrink-0 rounded-sm px-1 text-[10px] tabular-nums", tone[AI_TONE].text, tone[AI_TONE].soft)}>{sure}%</span>
    </Tooltip>
  );
}

function TypingDots() {
  return (
    <span className="inline-flex items-center gap-[3px]" aria-hidden>
      {[0, 1, 2].map((i) => (
        <span key={i} className="size-1 animate-bounce rounded-full bg-fg-3" style={{ animationDelay: `${i * 120}ms`, animationDuration: "900ms" }} />
      ))}
    </span>
  );
}

export function TypingIndicator({ ticketId, contactName }: { ticketId: string; contactName?: string }) {
  const { t } = useTranslation("inbox");
  const typing = useRealtime((s) => s.typing[ticketId]);
  const customerAt = useRealtime((s) => s.customerTyping[ticketId]);
  const agents = (typing ?? []).filter((t) => Date.now() - t.at < 5000);
  const customer = isCustomerTyping(customerAt);
  if (!agents.length && !customer) return null;
  const who = customer ? (contactName ?? t("activity.customer")) : agents.map((a) => a.name.split(" ")[0]).join(", ");
  return (
    <div aria-live="polite" className="flex items-center gap-2.5 py-1 pl-[18px] text-[12px] text-fg-3 animate-rise-in motion-reduce:animate-none">
      <span className="flex size-5 items-center justify-center rounded-sm bg-sunken">
        <TypingDots />
      </span>
      {t("typing", { who, count: customer ? 1 : agents.length })}
    </div>
  );
}

export function Timeline({
  ticketId,
  messages,
  activities,
  loading,
  onRetry,
  onToReply,
  onRetract,
  onForward,
  onCopyForAgent,
  contactName,
  receivedAt,
  threads,
  threadActions,
  visitorReadAt,
}: {
  ticketId: string;
  messages: Message[] | undefined;
  activities: Activity[] | undefined;
  loading: boolean;
  onRetry: (m: Message) => void;
  onToReply?: (m: Message) => void;
  /** Set on a chat ticket: an agent's sent reply can be taken back from the customer. */
  onRetract?: (m: Message) => void;
  /** Starts a side conversation forwarding an email of the conversation. */
  onForward?: (m: Message) => void;
  /** Copies a message as a prompt for an AI agent (copyForAgent.ts). */
  onCopyForAgent?: (m: Message) => void;
  contactName?: string;
  /** The address the customer first wrote to, for inbound messages that don't say. */
  receivedAt?: string | null;
  /** The ticket's third-party threads (contracts/api.md "Threads"). */
  threads?: Thread[];
  /** Offered on each thread's latest message; absent for viewers. */
  threadActions?: ThreadActions;
  /** A chat's: when its visitor last read it in the widget (null: not yet); undefined for other channels. */
  visitorReadAt?: string | null;
}) {
  const { t } = useTranslation("indicators");
  // Messages to the customer's side and the team's (Settings → Profile → Appearance); activity stays full width.
  const conversation = useConversationLayout();
  // A readable measure, or the pane's whole width (Settings → Profile → Appearance).
  const width = useConversationWidth();
  const threadById = useMemo(() => new Map((threads ?? []).map((th) => [th.id, th])), [threads]);
  // Each thread's latest message carries its actions; its first says what went along.
  const [firstInThread, lastInThread] = useMemo(() => {
    const first = new Map<string, string>();
    const last = new Map<string, string>();
    for (const m of messages ?? []) {
      if (!m.thread_id || m.id.startsWith("tmp-")) continue;
      if (!first.has(m.thread_id)) first.set(m.thread_id, m.id);
      last.set(m.thread_id, m.id);
    }
    return [new Set(first.values()), new Set(last.values())];
  }, [messages]);
  // A chat's latest reply to the visitor says whether they have read it.
  const lastReply = useMemo(() => {
    if (visitorReadAt === undefined) return null;
    const replies = (messages ?? []).filter((m) => m.kind === "reply" && m.direction === "outbound" && !m.id.startsWith("tmp-"));
    return replies[replies.length - 1] ?? null;
  }, [messages, visitorReadAt]);
  const items = useMemo<Item[]>(() => {
    const out: Item[] = [
      ...(messages ?? []).map((m) => ({ kind: "message" as const, at: m.created_at, m })),
      ...(activities ?? []).map((a) => ({ kind: "activity" as const, at: a.created_at, a })),
    ];
    return out.sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  }, [messages, activities]);

  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef<Stick | null>(null);
  const reduced = useReducedMotion();
  const pointed = usePointedAt();
  useEffect(() => {
    if (!pointed.id) return;
    // A message further up was asked for: the timeline no longer holds the latest one.
    stick.current?.release();
    scroller.current?.querySelector(`[id="m-${pointed.id}"]`)?.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    const id = setTimeout(() => usePointedAt.setState({ id: null }), 1400);
    return () => clearTimeout(id);
  }, [pointed, reduced]);
  const count = items.length;
  // Items present when the conversation first showed stay still; later ones rise in.
  const seen = useRef<Set<string> | null>(null);
  const sentBodies = useRef(new Set<string>());
  const opening = useRef(false);
  if (!seen.current && !loading) {
    seen.current = new Set(items.map((it) => (it.kind === "message" ? it.m.id : it.a.id)));
    opening.current = true;
  }
  useEffect(() => {
    if (!opening.current) return;
    const id = setTimeout(() => (opening.current = false), 600);
    return () => clearTimeout(id);
  });

  // Open on the latest message, from its first line, and stay there while emails, images and
  // the reply box settle; follow new ones only if already at the bottom (stickToBottom).
  const liveLen = useRealtime((s) => {
    const l = s.live[ticketId];
    return l ? l.text.length + l.tools.length : 0;
  });
  useLayoutEffect(() => {
    const el = scroller.current!, box = content.current!;
    // A long message reads from its top, and history after it (triage, rules, API keys) never scrolls it away.
    const s = stickToBottom(el, box, () => latestMessageFloor(el, box));
    stick.current = s;
    return () => {
      s.stop();
      stick.current = null;
    };
  }, []);
  useLayoutEffect(() => stick.current?.follow(), [count, loading, liveLen]);

  let lastDay = "";
  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto" aria-label={t("tickets.conversation")} role="log">
      <div ref={content} className={cn("mx-auto flex w-full flex-col gap-2 px-5 py-5", conversationMaxWidth(width), conversation && "@container")}>
        {loading ? (
          <div className="flex flex-col gap-3">
            {[0, 1].map((i) => (
              <div key={i} className="rounded-lg border border-line p-4">
                <div className="flex items-center gap-2.5">
                  <Skeleton className="size-6 rounded-sm" />
                  <Skeleton className="h-2.5 w-32" />
                </div>
                <div className="mt-4 flex flex-col gap-2 pl-[34px]">
                  <Skeleton className="h-2.5 w-[85%]" />
                  <Skeleton className="h-2.5 w-[70%]" />
                  <Skeleton className="h-2.5 w-[40%]" />
                </div>
              </div>
            ))}
          </div>
        ) : (
          items.map((it, idx) => {
            const id = it.kind === "message" ? it.m.id : it.a.id;
            // A sent message swaps its temporary id for the real one; it has already risen.
            const swapped = it.kind === "message" && !id.startsWith("tmp-") && sentBodies.current.has(it.m.body_html);
            const fresh = !!seen.current && !seen.current.has(id) && !swapped;
            if (it.kind === "message" && id.startsWith("tmp-")) sentBodies.current.add(it.m.body_html);
            // On open the latest few rise in one after another; older ones sit still.
            const intro = opening.current ? items.length - 1 - idx : 99;
            const day = dayLabel(it.at);
            const sep = day !== lastDay;
            lastDay = day;
            return (
              <Fragment key={id}>
                {sep && (
                  <div className="flex items-center gap-3 py-2" role="separator">
                    <span className="h-px flex-1 bg-line-soft" />
                    <span className="label-caps">{day}</span>
                    <span className="h-px flex-1 bg-line-soft" />
                  </div>
                )}
                <div
                  className={cn(
                    (fresh || intro < 6) && "animate-rise-in motion-reduce:animate-none [animation-fill-mode:both]",
                    it.kind === "message" && sideClass(messageSide(it.m), conversation),
                  )}
                  style={intro < 6 && !fresh ? { animationDelay: `${Math.max(0, Math.min(5, items.length - 1) - intro) * 35}ms` } : undefined}
                >
                  {it.kind === "message" ? (
                    <MessageItem
                      m={it.m}
                      onRetry={onRetry}
                      onToReply={onToReply}
                      onRetract={onRetract}
                      onForward={onForward}
                      onCopyForAgent={onCopyForAgent}
                      highlight={pointed.id === it.m.id}
                      receivedAt={receivedAt}
                      thread={it.m.thread_id ? threadById.get(it.m.thread_id) : undefined}
                      threadActions={lastInThread.has(it.m.id) ? threadActions : undefined}
                      threadFirst={firstInThread.has(it.m.id)}
                      seen={lastReply?.id === it.m.id ? !!visitorReadAt && Date.parse(visitorReadAt) >= Date.parse(it.m.created_at) : undefined}
                      seenAt={visitorReadAt ?? undefined}
                    />
                  ) : it.a.type === "call" ? (
                    <CallEntry a={it.a} />
                  ) : (
                    <ActivityLine a={it.a} />
                  )}
                </div>
              </Fragment>
            );
          })
        )}
        {!loading && <LiveAgentReply ticketId={ticketId} messages={messages} className={sideClass("team", conversation)} />}
        <TypingIndicator ticketId={ticketId} contactName={contactName} />
      </div>
    </div>
  );
}
