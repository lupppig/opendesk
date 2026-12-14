// A procedure run's log beside its timeline line (contracts/ai.md "Ollie runs a
// procedure"): each change it made or tried, in order.

import { Check, CircleSlash, Hand, PenLine } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Popover } from "@/components/ui/popover";
import type { Priority, ProcedureStep, TicketStatus } from "@/lib/api/types";
import { cn } from "@/lib/cn";
import { AI_TONE, tone } from "@/lib/tones";
import { useDisplay } from "../fields";

const OUTCOMES = ["done", "drafted", "asked", "refused"] as const;

/** The steps in an ai_procedure_ran activity's data, dropping anything malformed. */
export function procedureSteps(data: Record<string, unknown>): ProcedureStep[] {
  if (!Array.isArray(data.steps)) return [];
  return data.steps.filter(
    (s): s is ProcedureStep => !!s && typeof s === "object" && typeof (s as ProcedureStep).tool === "string" && OUTCOMES.includes((s as ProcedureStep).outcome),
  );
}

const STEP_KEYS = ["reply_to_customer", "assign_ticket", "set_status", "set_priority", "add_note", "update_ticket"] as const;
type StepKey = (typeof STEP_KEYS)[number];
const isStepKey = (v: string): v is StepKey => (STEP_KEYS as readonly string[]).includes(v);

export function ProcedureLog({ data }: { data: Record<string, unknown> }) {
  const { t } = useTranslation("inbox");
  const display = useDisplay();
  const steps = procedureSteps(data);
  if (!steps.length) return null;

  const label = (s: ProcedureStep) => {
    const detail = s.detail ?? "";
    if (s.tool === "set_status") return t("procedureLog.set_status", { detail: display.status(detail as TicketStatus) });
    if (s.tool === "set_priority") return t("procedureLog.set_priority", { detail: display.priority(detail as Priority) });
    if (s.tool === "reply_to_customer") return t(s.outcome === "drafted" ? "procedureLog.replyDrafted" : "procedureLog.reply_to_customer");
    if (isStepKey(s.tool)) return t(`procedureLog.${s.tool}`, { detail });
    return t("procedureLog.tool", { detail: detail || s.tool });
  };

  return (
    <Popover
      align="start"
      className="w-80 p-3"
      trigger={
        <button type="button" className="shrink-0 rounded-sm px-1 text-[11px] text-fg-3 underline decoration-line underline-offset-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          {t("procedureLog.open", { count: steps.length })}
        </button>
      }
    >
      <p className="text-[12.5px] font-medium text-fg">{t("procedureLog.title", { name: String(data.name ?? "") })}</p>
      <ol className="mt-2 flex flex-col gap-1.5">
        {steps.map((s, i) => (
          <li key={i} className="flex items-start gap-2 text-[12px] leading-[18px] text-fg-2">
            <StepIcon outcome={s.outcome} />
            <span className="min-w-0 flex-1">
              <span className={cn(s.outcome === "refused" && "text-fg-3 line-through decoration-fg-4")}>{label(s)}</span>
              {s.outcome !== "done" && <span className="ml-1.5 text-[11px] text-fg-4">{t(`procedureLog.outcome.${s.outcome}`)}</span>}
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-2 text-[11px] text-fg-4">{t("activity.whyInternal")}</p>
    </Popover>
  );
}

function StepIcon({ outcome }: { outcome: ProcedureStep["outcome"] }) {
  const Icon = outcome === "done" ? Check : outcome === "drafted" ? PenLine : outcome === "asked" ? Hand : CircleSlash;
  return (
    <span className={cn("mt-px flex size-4 shrink-0 items-center justify-center rounded-sm [&_svg]:size-2.5", outcome === "refused" ? "bg-sunken text-fg-4" : cn(tone[AI_TONE].soft, tone[AI_TONE].text))}>
      <Icon />
    </span>
  );
}
