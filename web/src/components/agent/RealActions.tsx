// The playground's "Run actions for real" switch (contracts/agent.md "Playground"):
// off every time the playground opens, a confirm dialog the first time it is switched on
// in a browser session, and a warning while it is on.

import { TriangleAlert, Zap } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Eyebrow } from "@/components/agent/bits";
import { useConfirm } from "@/components/ui/confirm";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/cn";
import { tone } from "@/lib/tones";

const ACK = "od.playground.real-actions-ok";

function acknowledged(): boolean {
  try {
    return sessionStorage.getItem(ACK) === "1";
  } catch {
    return false;
  }
}

function acknowledge() {
  try {
    sessionStorage.setItem(ACK, "1");
  } catch {
    // Without storage the dialog asks again next time, which is the safe side.
  }
}

/** The switch's state: kept in the page, so leaving the playground turns it off. */
export function useRealActions() {
  const { t } = useTranslation("agent");
  const confirm = useConfirm();
  const [on, setOn] = useState(false);
  const change = (next: boolean) => {
    if (!next) return setOn(false);
    if (acknowledged()) return setOn(true);
    confirm.show(
      t("playground.real.confirmBody"),
      () => {
        acknowledge();
        setOn(true);
      },
      { title: t("playground.real.confirmTitle"), confirmLabel: t("playground.real.confirmLabel"), danger: true },
    );
  };
  return { on, change };
}

export function RealActionsPanel({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  const { t } = useTranslation("agent");
  return (
    <div className={cn("flex flex-col gap-2.5 rounded-lg border px-4 py-3 shadow-xs transition-colors duration-150", on ? cn(tone.amber.soft, tone.amber.line) : "border-line bg-surface")}>
      <Eyebrow>
        <span className="inline-flex items-center gap-1.5">
          <Zap className="size-3" />
          {t("playground.real.eyebrow")}
        </span>
      </Eyebrow>
      <label className="flex items-start justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-[12.5px] font-medium text-fg">{t("playground.real.label")}</span>
          <span className="block text-[11.5px] leading-[17px] text-fg-3">{t("playground.real.hint")}</span>
        </span>
        <Switch checked={on} onCheckedChange={onChange} aria-label={t("playground.real.label")} />
      </label>
      {on && (
        <p className={cn("flex gap-1.5 text-[11.5px] leading-[17px]", tone.amber.text)} role="status">
          <TriangleAlert className="mt-0.5 size-3 shrink-0" />
          {t("playground.real.warning")}
        </p>
      )}
    </div>
  );
}
