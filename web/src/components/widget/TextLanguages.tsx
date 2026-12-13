// The widget's texts per language (contracts/api.md "Widget"): the default texts,
// plus a version of each in any added language. The tabs pick the language the
// text fields edit; each text section repeats a compact switch so it is in reach.

import { Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Picker } from "@/components/ui/picker";
import { Select } from "@/components/ui/select";
import { TextInput } from "@/components/ui/input";
import { LOCALE_NAMES, SUPPORTED, type Locale } from "@/i18n";
import type { WidgetTexts, WidgetTopic } from "@/lib/api/types";
import { cn } from "@/lib/cn";
import { hasMarkup, LIMITS, suggestionProblem, tidy } from "./fields";

const DEFAULT = "__default";
const OFFLINE_MAX = 300;

export const localeName = (l: string) => LOCALE_NAMES[l as Locale] ?? l;

/** Whether one language's texts break a limit, so its tab is marked and the save waits. */
export function textsProblem(x: WidgetTexts): boolean {
  const line = (v: string | undefined, max: number) => !!v && (tidy(v).length > max || hasMarkup(v));
  return (
    line(x.greeting, LIMITS.greeting) ||
    line(x.intro, LIMITS.intro) ||
    line(x.title, LIMITS.title) ||
    line(x.subtitle, LIMITS.subtitle) ||
    line(x.launcher_label, LIMITS.launcher_label) ||
    line(x.offline_message, OFFLINE_MAX) ||
    (x.suggestions ?? []).some((v) => suggestionProblem(v)) ||
    Object.values(x.topics ?? {}).some((v) => tidy(v).length === 1 || line(v, 40))
  );
}

/** "Default" and the added languages; picks the language the fields edit, adds and removes languages. */
export function LanguageTabs({
  languages,
  value,
  onChange,
  onAdd,
  onRemove,
  problems,
}: {
  languages: string[];
  value: string;
  onChange: (l: string) => void;
  onAdd: (l: string) => void;
  onRemove: (l: string) => void;
  problems: Set<string>;
}) {
  const { t } = useTranslation("settingsDev");
  const free = SUPPORTED.filter((l) => !languages.includes(l));
  const tab = (l: string, label: string) => {
    const on = value === l;
    return (
      <span
        key={l || DEFAULT}
        className={cn(
          "group inline-flex h-7 items-center rounded-md border text-[12.5px] transition-colors duration-100",
          on ? "border-transparent bg-inverse text-inverse-fg" : "border-line bg-surface text-fg-2 hover:border-line-strong hover:text-fg",
        )}
      >
        <button type="button" role="tab" aria-selected={on} onClick={() => onChange(l)} className={cn("flex h-full items-center gap-1.5 rounded-md px-2.5 outline-none focus-visible:shadow-[0_0_0_3px_var(--focus)]", l && "pr-1.5")}>
          {label}
          {problems.has(l) && <span className="size-1.5 rounded-full bg-danger" aria-label={t("widget.languageProblem")} />}
        </button>
        {l && (
          <button
            type="button"
            aria-label={t("widget.languageRemove", { name: label })}
            onClick={() => onRemove(l)}
            className={cn("mr-1 flex size-5 items-center justify-center rounded-sm outline-none focus-visible:shadow-[0_0_0_2px_var(--focus)] [&_svg]:size-3", on ? "text-inverse-fg/70 hover:text-inverse-fg" : "text-fg-4 hover:bg-hover hover:text-fg")}
          >
            <X />
          </button>
        )}
      </span>
    );
  };
  return (
    <div className="flex flex-col gap-2">
      <div role="tablist" aria-label={t("widget.languages")} className="flex flex-wrap items-center gap-1.5">
        {tab("", t("widget.languageDefault"))}
        {languages.map((l) => tab(l, localeName(l)))}
        {free.length > 0 && (
          <Picker
            value={null}
            onSelect={onAdd}
            items={free.map((l) => ({ value: l, label: LOCALE_NAMES[l], keywords: [l] }))}
            placeholder={t("widget.languageSearch")}
            width={220}
            trigger={
              <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />}>
                {t("widget.languageAdd")}
              </Button>
            }
          />
        )}
      </div>
      <p className="text-[12px] text-fg-4">{value ? t("widget.languageFallback", { name: localeName(value) }) : languages.length ? t("widget.languageDefaultHint") : t("widget.languageNone")}</p>
    </div>
  );
}

/** The same choice as the tabs, compact, for a text section's header. */
export function LanguageSwitch({ languages, value, onChange }: { languages: string[]; value: string; onChange: (l: string) => void }) {
  const { t } = useTranslation("settingsDev");
  if (!languages.length) return null;
  return (
    <Select
      size="sm"
      className="w-[140px]"
      aria-label={t("widget.languageEditing")}
      value={value || DEFAULT}
      onChange={(v) => onChange(v === DEFAULT ? "" : v)}
      options={[{ value: DEFAULT, label: t("widget.languageDefault") }, ...languages.map((l) => ({ value: l, label: localeName(l) }))]}
    />
  );
}

/** Topic labels in one language; a label left empty shows the default one. New topics get labels once saved. */
export function TopicLabels({ topics, value, onChange }: { topics: WidgetTopic[]; value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const { t } = useTranslation("settingsDev");
  const saved = topics.filter((x) => !x.id.startsWith("new_"));
  return (
    <div className="flex flex-col gap-2">
      {saved.length > 0 && (
        <div className="overflow-hidden rounded-md border border-line">
          {saved.map((x, i) => {
            const v = value[x.id] ?? "";
            const bad = !!v.trim() && (tidy(v).length < 2 || tidy(v).length > 40 || hasMarkup(v));
            return (
              <div key={x.id} className="flex items-center gap-2 border-b border-line-soft px-3 py-2 last:border-0">
                <span className="mono w-4 shrink-0 text-right text-[11px] tabular-nums text-fg-4">{i + 1}</span>
                <TextInput
                  inputSize="sm"
                  className="min-w-0 flex-1"
                  aria-label={t("widget.topicLabelIn", { topic: x.label })}
                  placeholder={tidy(x.label)}
                  value={v}
                  maxLength={50}
                  invalid={bad}
                  onChange={(e) => onChange({ ...value, [x.id]: e.target.value })}
                />
              </div>
            );
          })}
        </div>
      )}
      <p className="text-[12px] text-fg-4">{saved.length ? t("widget.topicLabelsHint") : t("widget.topicLabelsNone")}</p>
      {saved.length < topics.length && <p className="text-[12px] text-fg-4">{t("widget.topicLabelsSaveFirst")}</p>}
    </div>
  );
}
