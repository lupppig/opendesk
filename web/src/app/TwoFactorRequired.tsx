// The page a member sees while their workspace requires two-factor authentication and their
// account has none (contracts/api.md "Workspace security"): every workspace route answers
// 403 two_factor_required, so the app offers the account's own setup here instead of the
// inbox. Turning on an authenticator app or adding a passkey opens the workspace.

import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { PasskeysSection, passkeysQuery } from "@/components/auth/PasskeysSection";
import { Button } from "@/components/ui/button";
import { EmptyArt } from "@/components/ui/empty";
import { reloadSession, useSession } from "@/lib/session";
import { TwoFactorSection } from "@/pages/settings/Security";
import { useAccountActions } from "./useAccounts";

export function TwoFactorRequired() {
  const { t } = useTranslation("shell");
  const { switchTo, logOut } = useAccountActions();
  const uid = useSession((s) => s.user?.id);
  const totp = useSession((s) => !!s.user?.totp_enabled);
  const current = useSession((s) => s.memberships.find((m) => m.workspace.id === s.workspaceId));
  const other = useSession((s) => s.memberships.find((m) => m.workspace.id !== s.workspaceId && !m.suspended && !m.two_factor_required));
  const { data: passkeys } = useQuery({ ...passkeysQuery, select: (r) => r.data.length });

  // Either factor lifts the requirement: re-read the memberships and the workspace opens.
  const ready = totp || (passkeys ?? 0) > 0;
  useEffect(() => {
    if (ready) void reloadSession(current?.workspace.id);
  }, [ready, current?.workspace.id]);

  return (
    <div className="fixed inset-0 overflow-y-auto bg-frame text-fg">
      <div className="mx-auto flex max-w-[620px] flex-col gap-8 px-4 py-14 sm:px-6">
        <div className="flex flex-col items-center text-center">
          <EmptyArt kind="spam" size={56} />
          <h1 className="mt-5 text-[17px] font-semibold tracking-[-0.015em]">{t("twoFactorRequired.title", { name: current?.workspace.name ?? "" })}</h1>
          <p className="mt-1.5 max-w-[460px] text-[13px] leading-5 text-fg-3">{t("twoFactorRequired.body")}</p>
        </div>
        <TwoFactorSection />
        <PasskeysSection />
        <div className="flex flex-wrap items-center justify-center gap-2">
          {other && uid && (
            <Button onClick={() => void switchTo(uid, other.workspace.id)}>{t("twoFactorRequired.open", { name: other.workspace.name })}</Button>
          )}
          <Button variant="ghost" onClick={() => void logOut()}>
            {t("twoFactorRequired.signOut")}
          </Button>
        </div>
      </div>
    </div>
  );
}
