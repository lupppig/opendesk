// Shows the team that a bot works on a ticket (contracts/agent.md "Working on a ticket"):
// a quiet line above the composer and a small mark on the ticket's row in lists, with the
// bot's look in its thinking state. Ollie when the run has no bot of its own. Reduced
// motion stills the face and the shimmer and drops the slide.

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import type { AIActivity, Ticket } from "@/lib/api/types";
import { useAIActivity } from "@/lib/aiActivity";
import { dur, ease } from "@/lib/motion";
import { cn } from "@/lib/cn";
import { OllieMark } from "@/components/assistant/OllieMark";
import { BotRefFace } from "@/components/bots/BotFace";
import { ShimmerText } from "@/components/ai/ui/Thinking";
import { Tooltip } from "@/components/ui/tooltip";
import { useAssistantName } from "./ollie";

/** "Ollie is writing a reply", with the run's bot and what it runs. */
function useWorkingLine(a: AIActivity) {
  const { t } = useTranslation("inbox");
  const assistant = useAssistantName();
  const name = a.bot?.name || assistant;
  switch (a.kind) {
    case "triage":
      return t("aiWorking.triage", { name });
    case "reply":
      return t("aiWorking.reply", { name });
    case "summary":
      return t("aiWorking.summary", { name });
    default:
      return a.label ? t("aiWorking.running", { name, label: a.label }) : t("aiWorking.busy", { name });
  }
}

function WorkingFace({ a, size }: { a: AIActivity; size: number }) {
  return a.bot ? <BotRefFace bot={a.bot} size={size} state="thinking" /> : <OllieMark size={size} state="thinking" eyes={size >= 14} />;
}

/** The line above the composer while a bot works on the ticket. */
export function AIWorkingLine({ ticket, className }: { ticket: Ticket; className?: string }) {
  const a = useAIActivity(ticket.ai_activity);
  const reduce = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {a && (
        <motion.div
          key="ai-working"
          initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
          animate={reduce ? { opacity: 1 } : { opacity: 1, height: "auto" }}
          exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
          transition={{ duration: dur.base, ease: ease.out }}
          className={cn("shrink-0 overflow-hidden", className)}
        >
          <Line a={a} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Line({ a }: { a: AIActivity }) {
  const line = useWorkingLine(a);
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-2 px-5 pb-1.5 pt-1 text-[12.5px] font-medium">
      <WorkingFace a={a} size={18} />
      <span className="min-w-0 truncate">
        <ShimmerText>{line}…</ShimmerText>
      </span>
    </div>
  );
}

/** A small mark on a ticket's row in lists while a bot works on it. */
export function AIWorkingMark({ ticket }: { ticket: Ticket }) {
  if (!ticket.ai_activity) return null;
  return <LiveMark a={ticket.ai_activity} />;
}

function LiveMark({ a: stored }: { a: AIActivity }) {
  const a = useAIActivity(stored);
  if (!a) return null;
  return <Mark a={a} />;
}

function Mark({ a }: { a: AIActivity }) {
  const line = useWorkingLine(a);
  return (
    <Tooltip content={line}>
      <span role="img" aria-label={line} className="inline-flex shrink-0 animate-fade-in items-center">
        <WorkingFace a={a} size={14} />
      </span>
    </Tooltip>
  );
}
