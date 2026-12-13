// A contact's phone number, as a tel: link whenever it is dialable: the operating system hands
// it to the default phone app. With a phone system connected (contracts/phone.md) that is the
// system's app, such as Aircall Workspace or the Voys app once it handles phone links; without
// one it is the computer's own phone app or a softphone.

import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { q } from "@/lib/queries";

/** A dialable tel: link for a number as people write it, or null. A 00 prefix becomes +. */
export function telHref(raw: string): string | null {
  const s = raw.trim().replace(/\(0\)/g, "");
  if (!s || /[^\d\s+().\-/]/.test(s) || s.indexOf("+") > 0) return null;
  let digits = s.replace(/\D/g, "");
  let plus = s.startsWith("+");
  if (!plus && digits.startsWith("00")) {
    digits = digits.slice(2);
    plus = true;
  }
  if (digits.length < 3 || digits.length > 15) return null;
  return `tel:${plus ? "+" : ""}${digits}`;
}

/** Phone providers by their key (contracts/phone.md). */
export const PROVIDER_NAMES: Record<string, string> = { aircall: "Aircall", voys: "Voys" };

/**
 * `inLink` is for a number inside a row that is itself a link: it calls without opening the
 * row, as a link role rather than a nested anchor.
 */
export function PhoneNumber({ phone, className, inLink }: { phone: string; className?: string; inLink?: boolean }) {
  const { t } = useTranslation("contacts");
  const { data: phones } = useQuery({ ...q.phoneConnections(), staleTime: 5 * 60_000 });
  const href = telHref(phone);
  if (!href) {
    return (
      <span className={className} data-ph-mask>
        {phone}
      </span>
    );
  }
  const provider = phones?.[0]?.provider;
  const tip = provider ? t("callWith", { provider: PROVIDER_NAMES[provider] ?? provider }) : t("call");
  const look = cn("underline-offset-2 hover:text-fg hover:underline", className);
  if (inLink) {
    const call = (e: React.SyntheticEvent) => {
      e.preventDefault();
      e.stopPropagation();
      window.location.href = href;
    };
    return (
      <Tooltip content={tip}>
        <span role="link" tabIndex={0} className={cn("cursor-pointer", look)} onClick={call} onKeyDown={(e) => e.key === "Enter" && call(e)} data-ph-mask>
          {phone}
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={tip}>
      <a href={href} className={look} data-ph-mask>
        {phone}
      </a>
    </Tooltip>
  );
}
