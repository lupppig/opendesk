// The playground's email channel (POST /v1/ai/agent/playground/email): the tester
// writes an email to one of the workspace's mailboxes and sees what the email agent
// would do with it, the reply rendered as the customer would get it, or why it
// stays silent or hands off. Nothing is sent and no ticket is created.

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BookOpen, FileText, Globe, Hand, Inbox, Mail, MessageSquareQuote, MoonStar, ScrollText, Send, Wrench } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BotFace } from "@/components/bots/BotFace";
import { EmptyState } from "@/components/ui/empty";
import { Button } from "@/components/ui/button";
import { Field, Textarea, TextInput } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { AgentSource, Bot, PlaygroundEmailResult, PlaygroundSettings } from "@/lib/api/types";
import { cn } from "@/lib/cn";
import { formatUsd } from "@/lib/format";
import { springs } from "@/lib/motion";
import { q } from "@/lib/queries";
import { AI_TONE, tone, type Tone } from "@/lib/tones";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SOURCE_ICON: Record<AgentSource["kind"], typeof Globe> = { article: BookOpen, page: Globe, file: FileText, snippet: MessageSquareQuote };

type Form = { mailbox: string; name: string; email: string; subject: string; body: string };

export function EmailPlayground({ settings, bots, className }: { settings: PlaygroundSettings | undefined; bots: Bot[] | undefined; className?: string }) {
  const { t } = useTranslation("agent");
  const { data: mailboxes, isLoading } = useQuery(q.mailboxes());
  const [form, setForm] = useState<Form>({ mailbox: "", name: "Jane Cooper", email: "jane@example.com", subject: "", body: "" });
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const usable = (mailboxes ?? []).slice().sort((a, b) => Number(b.ai_answers) - Number(a.ai_answers) || a.name.localeCompare(b.name));

  useEffect(() => {
    if (!form.mailbox && usable[0]) set({ mailbox: usable[0].id });
  }, [form.mailbox, usable]);

  const run = useMutation({
    mutationFn: () =>
      api.ai.agent.playgroundEmail({
        mailbox_id: form.mailbox,
        from_name: form.name.trim() || undefined,
        from_email: form.email.trim(),
        subject: form.subject.trim(),
        body: form.body.trim(),
        settings,
      }),
  });
  const emailOk = EMAIL.test(form.email.trim());
  const ready = !!form.mailbox && emailOk && !!form.body.trim() && !run.isPending;
  const mailbox = usable.find((m) => m.id === form.mailbox);

  if (!isLoading && !usable.length)
    return (
      <section className={cn("flex min-h-[460px] items-center justify-center rounded-xl border border-line bg-surface shadow-xs", className)}>
        <EmptyState
          icon={<Inbox />}
          title={t("playground.email.noMailboxesTitle")}
          description={t("playground.email.noMailboxes")}
          action={
            <Link to="/settings/mailboxes" className="text-[12.5px] font-medium text-fg-2 underline decoration-line-strong underline-offset-2 hover:text-fg">
              {t("playground.email.openMailboxes")}
            </Link>
          }
        />
      </section>
    );

  return (
    <div className={cn("flex min-w-0 flex-col gap-4", className)}>
      <form
        className="flex flex-col gap-3 rounded-xl border border-line bg-surface px-4 py-4 shadow-xs"
        aria-label={t("playground.email.compose")}
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) run.mutate();
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label={t("playground.email.to")}>
            {(p) => (
              <Select
                id={p.id}
                size="sm"
                value={form.mailbox || undefined}
                onChange={(v) => set({ mailbox: v })}
                placeholder={t("playground.email.chooseMailbox")}
                options={usable.map((m) => ({ value: m.id, label: m.name, icon: <Mail />, hint: m.ai_answers ? undefined : t("playground.email.off") }))}
              />
            )}
          </Field>
          <Field label={t("playground.email.fromName")} optional>
            {(p) => <TextInput {...p} inputSize="sm" value={form.name} maxLength={100} onChange={(e) => set({ name: e.target.value })} />}
          </Field>
          <Field label={t("playground.email.fromEmail")} error={form.email && !emailOk ? t("playground.emailInvalid") : null}>
            {(p) => <TextInput {...p} inputSize="sm" type="email" value={form.email} maxLength={254} onChange={(e) => set({ email: e.target.value })} />}
          </Field>
        </div>
        <Field label={t("playground.email.subject")}>
          {(p) => <TextInput {...p} inputSize="sm" value={form.subject} maxLength={300} placeholder={t("playground.email.subjectPlaceholder")} onChange={(e) => set({ subject: e.target.value })} />}
        </Field>
        <Field label={t("playground.email.body")}>
          {(p) => (
            <Textarea
              {...p}
              rows={5}
              value={form.body}
              maxLength={10000}
              placeholder={t("playground.email.bodyPlaceholder")}
              onChange={(e) => set({ body: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && ready) {
                  e.preventDefault();
                  run.mutate();
                }
              }}
            />
          )}
        </Field>
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 text-[11.5px] leading-[17px] text-fg-3">{t("playground.email.nothingSent")}</p>
          <Button size="sm" variant="primary" type="submit" icon={<Send className="size-3.5" />} loading={run.isPending} disabled={!ready}>
            {t("playground.email.run")}
          </Button>
        </div>
      </form>
      {run.isError ? (
        <div className="rounded-xl border border-line bg-surface px-4 py-3 text-[12.5px] text-danger-fg shadow-xs" role="alert">
          {errorMessage(run.error, t("playground.email.error"))}
        </div>
      ) : run.data ? (
        <EmailResult result={run.data} mailboxName={mailbox?.name ?? ""} bots={bots} />
      ) : run.isPending ? (
        <div className="flex h-40 items-center justify-center rounded-xl border border-line bg-surface shadow-xs">
          <Spinner className="size-4 text-fg-4" />
        </div>
      ) : null}
    </div>
  );
}

const OUTCOME: Record<PlaygroundEmailResult["outcome"], { icon: typeof Send; tone: Tone }> = {
  send: { icon: Send, tone: "green" },
  draft: { icon: FileText, tone: AI_TONE },
  handoff: { icon: Hand, tone: "amber" },
  silent: { icon: MoonStar, tone: "gray" },
};

function EmailResult({ result: r, mailboxName, bots }: { result: PlaygroundEmailResult; mailboxName: string; bots: Bot[] | undefined }) {
  const { t } = useTranslation("agent");
  const reduce = useReducedMotion();
  const o = OUTCOME[r.outcome];
  const Icon = o.icon;
  const bot = bots?.find((b) => b.id === r.bot.id) ?? bots?.find((b) => b.is_default);
  const why =
    r.outcome === "silent"
      ? t(`playground.email.silent.${r.reason || "no_answer"}` as "playground.email.silent.no_answer")
      : r.outcome === "handoff"
        ? r.reason === "needs_human"
          ? t("playground.email.handoffNeedsHuman")
          : r.handoff_reason
            ? t("playground.email.handoffAgent", { reason: r.handoff_reason })
            : t("playground.email.handoffAgentPlain")
        : r.outcome === "draft"
          ? t("playground.email.draftHint")
          : t("playground.email.sendHint");
  return (
    <motion.section initial={reduce ? false : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={springs.snap} className="flex flex-col gap-3" aria-live="polite">
      <div className="flex items-start gap-3 rounded-xl border border-line bg-surface px-4 py-3 shadow-xs">
        <BotFace look={bot?.look ?? null} image={bot?.image_url ?? null} size={28} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-[11px] font-medium", tone[o.tone].chip)}>
              <Icon className="size-3" />
              {t(`playground.email.outcome.${r.outcome}`)}
            </span>
            <span className="text-[12.5px] font-medium text-fg">{r.bot.name}</span>
            {r.usd > 0 && <span className="mono ml-auto text-[10.5px] tabular-nums text-fg-4">{formatUsd(r.usd, { precise: true })}</span>}
          </div>
          <p className="mt-1 text-[12.5px] leading-[18px] text-fg-2" data-ph-mask>
            {why}
          </p>
          {!r.mailbox_on && <p className="mt-1 text-[11.5px] leading-[17px] text-fg-3">{t("playground.email.mailboxOff", { mailbox: mailboxName })}</p>}
        </div>
      </div>
      {r.email && (
        <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-sunken shadow-xs">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-b border-line bg-surface px-4 py-2.5 text-[12px]">
            <Row label={t("playground.email.from")}>
              {r.email.from_name} <span className="text-fg-3">&lt;{r.email.from_email}&gt;</span>
            </Row>
            <Row label={t("playground.email.to")}>{r.email.to}</Row>
            <Row label={t("playground.email.subject")}>{r.email.subject}</Row>
          </dl>
          <div className="h-[440px] p-3">
            <iframe
              title={t("playground.email.preview")}
              // No scripts and no access to the app; links open in a new tab.
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              srcDoc={r.email.html}
              className="h-full w-full rounded-md border border-line bg-white shadow-xs"
              data-ph-mask
            />
          </div>
        </div>
      )}
      {(r.sources.length > 0 || r.tools.length > 0 || r.procedures.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 px-1">
          {r.procedures.length > 0 && (
            <span className="inline-flex items-center gap-1.5 text-[12px] text-fg-3">
              <ScrollText className={cn("size-3.5", tone[AI_TONE].text)} />
              {t("playground.followed", { names: r.procedures.map((p) => p.name).join(", ") })}
            </span>
          )}
          {r.tools.map((name) => (
            <span key={name} className="inline-flex h-5 items-center gap-1 rounded-sm border border-line bg-surface px-1.5 text-[11px] text-fg-2">
              <Wrench className="size-3 text-fg-4" />
              {name}
            </span>
          ))}
          {r.sources.map((s) => {
            const SIcon = SOURCE_ICON[s.kind] ?? BookOpen;
            return (
              <span key={`${s.kind}-${s.id}`} className="inline-flex h-5 max-w-[220px] items-center gap-1 rounded-sm border border-line bg-surface px-1.5 text-[11px] text-fg-2">
                <SIcon className={cn("size-3 shrink-0", tone[AI_TONE].text)} />
                <span className="truncate">{s.title}</span>
              </span>
            );
          })}
        </div>
      )}
    </motion.section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-fg-4">{label}</dt>
      <dd className="min-w-0 truncate text-fg-2" data-ph-mask>
        {children}
      </dd>
    </>
  );
}
