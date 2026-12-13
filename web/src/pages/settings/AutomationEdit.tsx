import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { Plus, Trash2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BackLink, NoAccess, SettingsPage } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty";
import {  } from "@/components/ui/tooltip";
import { useConfirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { RichEditor } from "@/components/editor/RichEditor";
import { TemplateEditor } from "@/components/templates/TemplateEditor";
import { EmailChips } from "@/components/tickets/detail/composerParts";
import { UnsavedGuard } from "@/components/settings2/UnsavedGuard";
import {
  SinglePick,
  TagPick,
  TriggerIcon,
  priorityItems,
  severityItems,
  statusItems,
  triggerItems,
  useMailboxItems,
  useMemberItems,
  useTeamItems,
} from "@/components/settings2/pickers";
import { rowSpring } from "@/components/settings2/motion";
import { ConditionRow, RemoveButton, conditionInvalid, isFieldRule, type Rule } from "@/components/settings2/ConditionRow";
import {
  actionFitsTrigger,
  actionLabel,
  MAX_FORWARD_TO,
  actionNeedsValue,
  aiActions,
  callFields,
  durationFields,
  hasWaitCondition,
  isPhraseOp,
  mergeWindows,
  newAction,
  offered,
  phrases,
  timeStarter,
  validMergeWindow,
  validPhrases,
} from "@/components/settings2/automation";
import { useDisplay } from "@/components/tickets/fields";
import { AiIcon, useCostText } from "@/components/ai/bits";
import { formatUsd } from "@/lib/format";
import { useAI } from "@/lib/ai";
import { useTranslation } from "react-i18next";
import { api } from "@/lib/api/endpoints";
import { errorMessage } from "@/lib/api/client";
import type { Action, ActionType, Automation, AutomationMatch, AutomationTrigger, Condition, ConditionField } from "@/lib/api/types";
import {
  FieldValueInput,
  useAutomationFields,
} from "@/components/settings2/fieldRules";
import { typeIcon } from "@/components/settings2/fields/model";
import { q, qk, removeFromList, upsertInList } from "@/lib/queries";
import { atLeast, useRole } from "@/lib/session";
import { cn } from "@/lib/cn";
import { RuleHint, hintLink } from "@/components/settings2/bits";
import { tone, type Tone } from "@/lib/tones";
import { sameJSON } from "@/lib/sameJSON";

/** Built-in fields an automation offers: call fields only on call_ended, durations only on time (never Ollie's
 *  questions there), and never a destination's time. */
const automationFields = (trigger: AutomationTrigger, severity: boolean) => (f: ConditionField) =>
  f !== "time" &&
  (trigger === "call_ended" || !callFields.has(f)) &&
  (trigger === "time" ? f !== "ai_decide" : !durationFields.has(f)) &&
  (severity || f !== "severity");

type Draft = {
  name: string;
  trigger: AutomationTrigger;
  match: AutomationMatch;
  conditions: Rule[];
  actions: Action[];
  enabled: boolean;
};

const blank: Draft = {
  name: "",
  trigger: "ticket_created",
  match: "all",
  conditions: [{ field: "subject", op: "contains", value: "" }],
  actions: [{ type: "add_tag", value: "" }],
  enabled: true,
};

const allActions = Object.keys(actionLabel) as ActionType[];

function useActionItems(current: ActionType, trigger: AutomationTrigger) {
  const { enabled, cost } = useAI();
  const costText = useCostText();
  const { all } = useAutomationFields();
  const hasTicketFields = all.some((f) => f.entity === "ticket" && !f.archived);
  const display = useDisplay();
  return offered(allActions, aiActions, enabled, current)
    .filter((a) => a !== "set_field" || hasTicketFields || current === "set_field")
    .filter((a) => a !== "set_severity" || display.severity || current === "set_severity")
    .filter((a) => actionFitsTrigger(a, trigger) || a === current)
    .map((a) => {
      const n = aiActions.has(a) ? cost(a === "run_procedure" ? "procedure" : "triage") : null;
      return {
        value: a,
        label: actionLabel[a],
        icon: aiActions.has(a) ? <AiIcon /> : undefined,
        hint: n !== null ? costText(n) : undefined,
      };
    });
}

const isEmptyHtml = (h: string) => !h || h.replace(/<[^>]+>/g, "").trim() === "";

export default function AutomationEdit() {
  const { automationId } = useParams({
    from: "/app/settings/automations/$automationId",
  });
  const isNew = automationId === "new";
  const role = useRole();
  const display = useDisplay();
  const { data: all, isLoading } = useQuery({
    ...q.automations(),
    enabled: atLeast(role, "admin"),
  });
  const existing = all?.find((a) => a.id === automationId);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { t } = useTranslation("settingsInbox");
  const reduce = useReducedMotion();
  // The call trigger is offered once a phone system is connected (contracts/phone.md).
  const { data: phones } = useQuery(q.phoneConnections());
  const hasPhone = (phones?.length ?? 0) > 0;
  // Stable keys for builder rows, so a removed row folds away instead of its neighbour.
  const seq = useRef(0);
  const [condKeys, setCondKeys] = useState<number[]>([]);
  const [actKeys, setActKeys] = useState<number[]>([]);

  const initial: Draft | null = useMemo(() => {
    if (isNew) return blank;
    if (!existing) return null;
    return {
      name: existing.name,
      trigger: existing.trigger,
      match: existing.match ?? "all",
      conditions: existing.conditions as Rule[],
      actions: existing.actions,
      enabled: existing.enabled,
    };
  }, [isNew, existing]);

  const [draft, setDraft] = useState<Draft | null>(initial);
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (initial && !draft) setDraft(initial);
  }, [initial, draft]);
  if (draft && condKeys.length !== draft.conditions.length) setCondKeys(draft.conditions.map(() => seq.current++));
  if (draft && actKeys.length !== draft.actions.length) setActKeys(draft.actions.map(() => seq.current++));

  const dirty = !!draft && !!initial && !saved && !sameJSON(draft, initial);

  const save = useMutation({
    mutationFn: (d: Draft) => {
      const body = {
        ...d,
        // A time automation's scan needs every condition (contracts/api.md "Time automations").
        match: d.trigger === "time" ? "all" : d.match,
        // The API type narrows ops to the built-in set; field rules carry their own (contracts/api.md).
        conditions: d.conditions as Condition[],
        name: d.name.trim(),
        position: existing?.position ?? all?.length ?? 0,
      };
      return isNew ? api.automations.create(body) : api.automations.update(automationId, body);
    },
    onSuccess: (a: Automation) => {
      upsertInList(qc, qk.automations, a);
      toast.success(isNew ? t("edit.created") : t("edit.saved"));
      setSaved(true);
      if (isNew)
        setTimeout(
          () =>
            void navigate({
              to: "/settings/automations/$automationId",
              params: { automationId: a.id },
              replace: true,
            }),
        );
      else
        setDraft({
          name: a.name,
          trigger: a.trigger,
          match: a.match ?? "all",
          conditions: a.conditions as Rule[],
          actions: a.actions,
          enabled: a.enabled,
        });
    },
    onError: (e) => setError(errorMessage(e)),
  });
  useEffect(() => setSaved(false), [existing]);

  if (!atLeast(role, "admin"))
    return (
      <SettingsPage title={t("edit.fallbackTitle")}>
        <NoAccess what="automations" />
      </SettingsPage>
    );

  const back = <BackLink to="/settings/automations">{t("edit.back")}</BackLink>;

  if (!isNew && !isLoading && !existing)
    return (
      <SettingsPage title={t("edit.fallbackTitle")} back={back}>
        <EmptyState
          lit={3}
          title={t("edit.notFound")}
          description={t("edit.notFoundHint")}
          action={
            <Button size="sm" onClick={() => void navigate({ to: "/settings/automations" })}>
              {t("edit.backToList")}
            </Button>
          }
        />
      </SettingsPage>
    );
  if (!draft)
    return (
      <SettingsPage title={t("edit.fallbackTitle")} back={back}>
        <div className="flex flex-col gap-5" aria-busy="true">
          <div className="skeleton h-8 w-2/3 rounded-md" />
          <div className="skeleton h-16 rounded-lg" />
          <div className="skeleton h-28 rounded-lg" />
          <div className="skeleton h-20 rounded-lg" />
        </div>
      </SettingsPage>
    );

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const condInvalid = conditionInvalid;
  /** A phrase list past the API's bounds; an empty one is a missing value. */
  const overPhrases = (c: Rule) => !isFieldRule(c) && isPhraseOp(c.op) && phrases(c.value).length > 0 && !validPhrases(c.value);
  /** An action that cannot run on the chosen trigger (a merge runs only when a ticket is created). */
  const offTrigger = (a: Action) => !actionFitsTrigger(a.type, draft.trigger);
  const actInvalid = (a: Action) =>
    offTrigger(a) ||
    (a.type === "set_field"
      ? !a.field
      : a.type === "merge_into_open_ticket"
        ? !validMergeWindow(a.value)
        : a.type === "forward_email"
          ? !a.to?.length || a.to.length > MAX_FORWARD_TO
          : actionNeedsValue(a.type) && (a.type === "send_reply" || a.type === "add_note" ? isEmptyHtml(a.value) : !a.value.trim()));
  const problems: string[] = [];
  if (!draft.name.trim()) problems.push(t("edit.problems.name"));
  if (!draft.actions.length) problems.push(t("edit.problems.action"));
  if (draft.conditions.some((c) => condInvalid(c) && !overPhrases(c))) problems.push(t("edit.problems.condition"));
  if (draft.conditions.some(overPhrases)) problems.push(t("edit.problems.phrases"));
  if (draft.actions.some((a) => actInvalid(a) && !offTrigger(a))) problems.push(t("edit.problems.actionValue"));
  if (draft.actions.some((a) => offTrigger(a) && a.type !== "run_procedure")) problems.push(t("edit.problems.mergeTrigger"));
  if (draft.actions.some((a) => offTrigger(a) && a.type === "run_procedure")) problems.push(t("edit.problems.procedureTrigger"));
  if (draft.trigger !== "call_ended" && draft.conditions.some((c) => callFields.has(c.field as ConditionField))) problems.push(t("edit.problems.callTrigger"));
  if (draft.trigger !== "time" && draft.conditions.some((c) => durationFields.has(c.field as ConditionField))) problems.push(t("edit.problems.durationTrigger"));
  if (draft.trigger === "time" && !hasWaitCondition(draft.conditions)) problems.push(t("edit.problems.timeWait"));
  if (draft.trigger === "time" && draft.conditions.some((c) => c.field === "ai_decide")) problems.push(t("edit.problems.timeDecide"));

  const rowMotion = {
    layout: reduce ? false : ("position" as const),
    initial: reduce ? false : { opacity: 0, y: -4 },
    animate: { opacity: 1, y: 0 },
    exit: reduce ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, transition: { duration: 0.12 } },
    transition: rowSpring,
  };
  const addCondition = () => {
    setCondKeys((k) => [...k, seq.current++]);
    set({
      conditions: [...draft.conditions, { field: "subject", op: "contains", value: "" }],
    });
  };
  const removeCondition = (i: number) => {
    setCondKeys((k) => k.filter((_, j) => j !== i));
    set({ conditions: draft.conditions.filter((_, j) => j !== i) });
  };
  const addAction = () => {
    setActKeys((k) => [...k, seq.current++]);
    set({ actions: [...draft.actions, { type: "add_tag", value: "" }] });
  };
  const removeAction = (i: number) => {
    setActKeys((k) => k.filter((_, j) => j !== i));
    set({ actions: draft.actions.filter((_, j) => j !== i) });
  };

  const submit = () => {
    setError(null);
    setShowErrors(true);
    if (problems.length) return;
    save.mutate(draft);
  };

  return (
    <SettingsPage
      back={back}
      title={isNew ? t("edit.newTitle") : draft.name || t("edit.fallbackTitle")}
      description={isNew ? t("edit.newHint") : existing ? t("edit.ran", { n: existing.run_count.toLocaleString() }) : undefined}
      actions={
        <>
          {!isNew && existing && (
            <Button
              variant="ghost"
              icon={<Trash2 className="size-3.5" />}
              onClick={() =>
                confirm.show(
                  <>
                    <span className="font-medium text-fg">{existing.name}</span> {t("automations.deleteBody")}
                  </>,
                  async () => {
                    await api.automations.remove(existing.id);
                    removeFromList(qc, qk.automations, existing.id);
                    setSaved(true);
                    toast.success(t("edit.deleted"));
                    setTimeout(() => void navigate({ to: "/settings/automations" }));
                  },
                  {
                    title: t("automations.deleteTitle"),
                    confirmLabel: t("common.delete"),
                    danger: true,
                  },
                )
              }
            >
              {t("common.delete")}
            </Button>
          )}
          <Button variant="primary" loading={save.isPending} onClick={submit} disabled={!isNew && !dirty}>
            {isNew ? t("edit.create") : t("edit.save")}
          </Button>
        </>
      }
    >
      <UnsavedGuard when={dirty && !save.isPending} />

      <div className="flex items-end gap-4">
        <Field label={t("edit.nameLabel")} className="flex-1" error={showErrors && !draft.name.trim() ? t("edit.problems.name") : undefined}>
          {(p) => (
            <TextInput
              {...p}
              autoFocus={isNew}
              value={draft.name}
              maxLength={80}
              placeholder={t("edit.namePlaceholder")}
              onChange={(e) => set({ name: e.target.value })}
            />
          )}
        </Field>
        <label
          className={cn(
            "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[12.5px] font-medium transition-colors",
            draft.enabled ? tone.green.chip : "bg-hover text-fg-3",
          )}
        >
          <span className={cn("size-1.5 rounded-full", draft.enabled ? tone.green.solid : "bg-fg-4")} aria-hidden />
          {draft.enabled ? t("edit.on") : t("edit.off")}
          <Switch checked={draft.enabled} onCheckedChange={(enabled) => set({ enabled })} aria-label={t("edit.enabled")} />
        </label>
      </div>

      <div className="flex flex-col">
        <Step n={1} title={t("edit.when")} hue="blue">
          <div className="flex flex-wrap items-center gap-2.5 px-4 py-3">
            <TriggerIcon trigger={draft.trigger} />
            <Select
              size="sm"
              value={draft.trigger}
              onChange={(trigger) => {
                // A new automation's blank first condition becomes a call one when it is about calls, and
                // "pending for more than 3 days" when it runs on time.
                const blankFirst = draft.conditions.length === 1 && !isFieldRule(draft.conditions[0]) && draft.conditions[0].field === "subject" && !draft.conditions[0].value;
                set(
                  blankFirst && trigger === "call_ended"
                    ? { trigger, conditions: [{ field: "call_outcome", op: "equals", value: "missed" }] }
                    : blankFirst && trigger === "time"
                      ? { trigger, conditions: timeStarter.map((c) => ({ ...c })) }
                      : { trigger },
                );
              }}
              options={triggerItems().filter((x) => x.value !== "call_ended" || hasPhone || draft.trigger === "call_ended")}
              className="w-[240px]"
              aria-label={t("edit.trigger")}
            />
            {draft.trigger === "time" && <span className="text-[12px] text-fg-3">{t("edit.timeHint")}</span>}
          </div>
        </Step>

        <Step
          n={2}
          hue="amber"
          title={
            draft.conditions.length ? (
              <span className="flex items-center gap-1.5">
                {t("edit.matchBefore")}
                {draft.trigger === "time" ? (
                  <span className="font-semibold">{t("edit.matchAll")}</span>
                ) : (
                  <Select
                    size="sm"
                    value={draft.match}
                  onChange={(match) => set({ match })}
                  options={[
                    { value: "all", label: t("edit.matchAll") },
                    { value: "any", label: t("edit.matchAny") },
                  ]}
                  className="w-auto font-semibold"
                  aria-label={t("edit.matchLabel")}
                />
                )}
                {t("edit.matchAfter")}
              </span>
            ) : (
              t("edit.everyTicket")
            )
          }
          hint={draft.conditions.length ? undefined : t("edit.noConditions")}
        >
          <AnimatePresence initial={false}>
            {draft.conditions.map((c, i) => (
              <motion.div key={condKeys[i] ?? `c${i}`} {...rowMotion} className="border-b border-line-soft">
                <ConditionRow
                  c={c}
                  first={i === 0}
                  any={draft.match === "any" && draft.trigger !== "time"}
                  allow={automationFields(draft.trigger, display.severity)}
                  invalid={showErrors && condInvalid(c)}
                  onChange={(nc) =>
                    set({
                      conditions: draft.conditions.map((x, j) => (j === i ? nc : x)),
                    })
                  }
                  onRemove={() => removeCondition(i)}
                />
              </motion.div>
            ))}
          </AnimatePresence>
          <div className="px-3 py-2">
            <Button size="xs" variant="ghost" icon={<Plus className="size-3" />} onClick={addCondition}>
              {t("edit.addCondition")}
            </Button>
          </div>
        </Step>

        <Step n={3} title={t("edit.then")} hue="green" last>
          <AnimatePresence initial={false}>
            {draft.actions.map((a, i) => (
              <motion.div key={actKeys[i] ?? `a${i}`} {...rowMotion} className="border-b border-line-soft">
                <ActionRow
                  a={a}
                  trigger={draft.trigger}
                  invalid={showErrors && actInvalid(a)}
                  onChange={(na) =>
                    set({
                      actions: draft.actions.map((x, j) => (j === i ? na : x)),
                    })
                  }
                  onRemove={() => removeAction(i)}
                />
              </motion.div>
            ))}
          </AnimatePresence>
          {!draft.actions.length && <p className={cn("px-4 pt-3 text-[12.5px]", showErrors ? "text-danger-fg" : "text-fg-3")}>{t("edit.problems.action")}</p>}
          <div className="px-3 py-2">
            <Button size="xs" variant="ghost" icon={<Plus className="size-3" />} onClick={addAction}>
              {t("edit.addAction")}
            </Button>
          </div>
        </Step>
      </div>

      {(error || (showErrors && problems.length > 0)) && (
        <div role="alert" className={cn("-mt-3 flex animate-rise-in flex-col gap-1 rounded-lg border px-3.5 py-3 text-[12.5px]", tone.red.line, tone.red.soft)}>
          {error && <p className="text-danger-fg">{error}</p>}
          {showErrors &&
            problems.map((p) => (
              <p key={p} className="flex items-center gap-2 text-fg-2">
                <span className={cn("size-1.5 rounded-full", tone.red.solid)} />
                {p}
              </p>
            ))}
        </div>
      )}
    </SettingsPage>
  );
}

/** One card in the flow, hung on a thin vertical rail with a step dot. */
function Step({ n, title, hint, children, last, hue }: { n: number; title: ReactNode; hint?: string; children: ReactNode; last?: boolean; hue: Tone }) {
  return (
    <div className="relative pb-5 pl-9 last:pb-0">
      {!last && <span aria-hidden className="absolute bottom-0 left-[11px] top-7 w-px bg-line" />}
      <span
        aria-hidden
        className={cn("mono absolute left-0 top-2 flex size-6 items-center justify-center rounded-md text-[11px] font-semibold", tone[hue].chip)}
      >
        {n}
      </span>
      <div className="mb-2 flex h-[38px] items-center gap-2">
        <h2 className="text-[13.5px] font-semibold tracking-[-0.01em]">{title}</h2>
        {hint && <span className="text-[12px] text-fg-3">{hint}</span>}
      </div>
      <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-xs">{children}</div>
    </div>
  );
}

function ActionRow({
  a,
  trigger,
  invalid,
  onChange,
  onRemove,
}: {
  a: Action;
  trigger: AutomationTrigger;
  invalid: boolean;
  onChange: (a: Action) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation("ai");
  useTranslation("indicators");
  const { t: ts } = useTranslation("settingsInbox");
  const { cost } = useAI();
  const actionItems = useActionItems(a.type, trigger);
  const members = useMemberItems();
  const teams = useTeamItems();
  const mailboxes = useMailboxItems();
  const { t: tt } = useTranslation("settingsTeams");
  const rich = a.type === "send_reply" || a.type === "add_note";
  const set = (value: string) => onChange({ ...a, value });

  let control: ReactNode = null;
  // An action's note goes on its own line under the row (RuleHint), so the row's fields stay on one line.
  let hint: ReactNode = a.type === "send_reply" ? ts("edit.replyVariablesHint") : null;
  switch (a.type) {
    case "set_status":
      control = (
        <SinglePick
          items={statusItems()}
          value={a.value}
          onChange={set}
          placeholder={ts("edit.chooseStatus")}
          invalid={invalid}
          className="w-full"
        />
      );
      break;
    case "set_priority":
      control = (
        <SinglePick items={priorityItems()} value={a.value} onChange={set} placeholder={ts("edit.choosePriority")} invalid={invalid} className="w-full" />
      );
      break;
    case "set_severity":
      control = (
        <SinglePick items={severityItems()} value={a.value} onChange={set} placeholder={ts("edit.chooseSeverity")} invalid={invalid} width={300} className="w-full" />
      );
      break;
    case "assign_user":
      control = (
        <SinglePick items={[{ value: "none", label: ts("edit.assignNobody") }, ...members]} value={a.value} onChange={set} placeholder={ts("edit.chooseTeammate")} invalid={invalid} width={280} className="w-full" />
      );
      break;
    case "assign_replier":
      control = <span className="text-[12px] text-fg-3">{ts("edit.assignReplierHint")}</span>;
      break;
    case "assign_team":
      control = <SinglePick items={teams} value={a.value} onChange={set} placeholder={ts("edit.chooseTeam")} invalid={invalid} className="w-full" />;
      break;
    case "set_reply_address":
      control = <SinglePick items={mailboxes} value={a.value} onChange={set} placeholder={ts("edit.chooseMailbox")} invalid={invalid} width={300} className="w-full" />;
      hint = tt("scoped.replyAddressHint");
      break;
    case "add_tag":
    case "remove_tag":
      control = (
        <TagPick
          value={a.value}
          onChange={set}
          placeholder={ts("edit.chooseTag")}
          invalid={invalid}
          onCreate={a.type === "add_tag" ? set : undefined}
          className="w-full"
        />
      );
      break;
    case "mark_spam":
      control = <span className="text-[12px] text-fg-3">{ts("edit.markSpamHint")}</span>;
      break;
    case "delete_ticket":
      control = <span className="text-[12px] text-fg-3">{ts("edit.deleteTicketHint")}</span>;
      break;
    case "merge_into_open_ticket":
      control = <MergeControl a={a} onChange={onChange} />;
      hint = ts("edit.mergeHint");
      break;
    case "set_field":
      control = <SetFieldControl a={a} invalid={invalid} onChange={onChange} />;
      break;
    case "run_procedure":
      control = <ProcedureControl value={a.value} onChange={set} invalid={invalid} />;
      hint = <ProcedureHint />;
      break;
    case "send_webhook":
      control = <WebhookControl value={a.value} onChange={set} invalid={invalid} />;
      hint = <WebhookHint />;
      break;
    case "forward_email":
      control = (
        <label className="flex h-8 items-center gap-2 text-[12.5px] text-fg-2">
          <Switch checked={a.include_attachments !== false} onCheckedChange={(include_attachments) => onChange({ ...a, include_attachments })} />
          {ts("edit.forwardFiles")}
        </label>
      );
      hint = ts("edit.forwardHint");
      break;
    case "ai_triage": {
      const n = cost("triage");
      control = (
        <span className="text-[12px] text-fg-3">
          {t("automation.ai_triage_hint")}
          {n !== null && <span className="mono ml-1.5 whitespace-nowrap text-[11px] text-fg-4">{t("automation.per_run", { cost: formatUsd(n, { precise: true }) })}</span>}
        </span>
      );
      break;
    }
  }

  return (
    <div className="px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-9 shrink-0 text-[12px] text-fg-4">{ts("edit.do")}</span>
        <SinglePick
          items={actionItems}
          value={a.type}
          onChange={(v) => onChange(newAction(v as ActionType))}
          placeholder={ts("edit.action")}
          className="w-[190px]"
          width={240}
        />
        <div className="min-w-[180px] flex-1">{control}</div>
        <RemoveButton onClick={onRemove} label={ts("edit.removeAction")} />
      </div>
      {rich && (
        <div
          className={cn(
            "ml-11 mt-2 rounded-md border focus-within:border-fg-3 focus-within:shadow-[0_0_0_3px_var(--focus)]",
            invalid ? "border-danger" : "border-line",
            a.type === "add_note" && "bg-note",
          )}
        >
          {a.type === "send_reply" ? (
            <TemplateEditor kind="reply" framed={false} value={a.value} onChange={set} placeholder={ts("edit.replyPlaceholder")} minHeight={72} ariaLabel={ts("edit.replyText")} />
          ) : (
            <RichEditor value={a.value} onChange={set} placeholder={ts("edit.notePlaceholder")} contentClassName="min-h-[72px]" ariaLabel={ts("edit.noteText")} />
          )}
        </div>
      )}
      {a.type === "forward_email" && (
        <div
          className={cn(
            "ml-11 mt-2 overflow-hidden rounded-md border focus-within:border-fg-3 focus-within:shadow-[0_0_0_3px_var(--focus)]",
            invalid ? "border-danger" : "border-line",
          )}
        >
          <EmailChips label={ts("edit.forwardTo")} values={a.to ?? []} onChange={(to) => onChange({ ...a, to })} />
          <RichEditor value={a.value} onChange={set} placeholder={ts("edit.forwardNotePlaceholder")} contentClassName="min-h-[56px]" ariaLabel={ts("edit.forwardNote")} />
        </div>
      )}
      {hint && <RuleHint className={cn("ml-11", (rich || a.type === "forward_email") && "mt-1.5")}>{hint}</RuleHint>}
    </div>
  );
}

/** merge_into_open_ticket: how recent the ticket it joins must be, and whether it needs the same subject. */
/** run_procedure: one of the workspace's procedures (contracts/agent.md "Procedures"), with a way to write one. */
function ProcedureControl({ value, onChange, invalid }: { value: string; onChange: (v: string) => void; invalid?: boolean }) {
  const { t } = useTranslation("ai");
  const { data } = useQuery(q.procedures());
  const items = (data ?? []).map((p) => ({ value: p.id, label: p.name, hint: p.enabled ? undefined : t("automation.procedure_off") }));
  return <SinglePick items={items} value={value} onChange={onChange} placeholder={t("automation.choose_procedure")} invalid={invalid} width={300} className="w-full" />;
}

/** run_procedure's note, with a way to the procedures. */
function ProcedureHint() {
  const { t } = useTranslation("ai");
  const { data } = useQuery(q.procedures());
  return (
    <>
      {t("automation.run_procedure_hint")}{" "}
      <Link to="/settings/ai/procedures" className={hintLink}>
        {data?.length ? t("automation.manage_procedures") : t("automation.new_procedure")}
      </Link>
    </>
  );
}

/** send_webhook: one of the workspace's webhooks, which gets this ticket whatever events it subscribes to. */
function WebhookControl({ value, onChange, invalid }: { value: string; onChange: (v: string) => void; invalid?: boolean }) {
  const { t } = useTranslation("settingsInbox");
  const { data } = useQuery(q.webhooks());
  const items = (data ?? []).map((h) => ({
    value: h.id,
    label: h.description.trim() || webhookAddress(h.url),
    hint: !h.enabled ? t("edit.webhookOff") : !h.verified ? t("edit.webhookUnverified") : undefined,
    keywords: [h.url],
  }));
  return <SinglePick items={items} value={value} onChange={onChange} placeholder={t("edit.chooseWebhook")} invalid={invalid} width={320} className="w-full" />;
}

/** send_webhook's note, with a way to the webhooks. */
function WebhookHint() {
  const { t } = useTranslation("settingsInbox");
  const { data } = useQuery(q.webhooks());
  return (
    <>
      {t("edit.sendWebhookHint")}{" "}
      <Link to="/settings/webhooks" className={hintLink}>
        {data?.length ? t("edit.manageWebhooks") : t("edit.newWebhook")}
      </Link>
    </>
  );
}

/** A webhook's address without its query, which may hold a token. */
function webhookAddress(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

function MergeControl({ a, onChange }: { a: Action; onChange: (a: Action) => void }) {
  const { t } = useTranslation("settingsInbox");
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Select
        size="sm"
        value={a.value}
        onChange={(value) => onChange({ ...a, value })}
        options={mergeWindows(a.value).map((n) => ({ value: String(n), label: t("edit.mergeWindow", { count: n }) }))}
        className="w-[170px]"
        aria-label={actionLabel.merge_into_open_ticket}
      />
      <label className="flex items-center gap-2 text-[12.5px] text-fg-2">
        <Switch checked={a.same_subject !== false} onCheckedChange={(same_subject) => onChange({ ...a, same_subject })} />
        {t("edit.mergeSameSubject")}
      </label>
    </div>
  );
}

/** set_field: which ticket field, then its value ("" clears it). */
function SetFieldControl({ a, invalid, onChange }: { a: Action; invalid: boolean; onChange: (a: Action) => void }) {
  const { t } = useTranslation("settingsInbox");
  const { all } = useAutomationFields();
  const ticketFields = all.filter((f) => f.entity === "ticket" && (!f.archived || f.key === a.field));
  const field = ticketFields.find((f) => f.key === a.field);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <SinglePick
        items={ticketFields.map((f) => ({ value: f.key, label: f.name, icon: <span className="flex text-fg-3">{typeIcon[f.type]}</span>, keywords: [f.key] }))}
        value={a.field ?? null}
        onChange={(key) => onChange({ ...a, field: key, value: "" })}
        placeholder={t("customFields.chooseField")}
        invalid={invalid}
        width={260}
        className="w-[170px]"
      />
      {field && (
        <>
          <span className="text-[12px] text-fg-4">{t("customFields.to")}</span>
          <div className="min-w-[160px] flex-1">
            <FieldValueInput field={field} value={a.value} onChange={(value) => onChange({ ...a, value })} allowClear />
          </div>
        </>
      )}
    </div>
  );
}
