// The sidebar with Collab on: the member's sections in their order, with Favorites
// (pinned boxes, folders, accounts, views, view sections and teams) and Mail, kept short: All inboxes,
// Shared with me and Assigned to me while they hold something (the work queues always once
// an account has Handling on), then one row per account
// (its folders unfold on request) with its own Assigned to me under it while it has some. Unread counts come from GET /v1/collab/counts, kept
// fresh by collab.changed events.

import { accountView, useAccountViews } from "@/lib/collab/accountView";
import { applyRowOrder } from "@/lib/collab/rowOrder";
import type { EditSource } from "@/lib/collab/sidebarEditModel";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { AlertCircle, ChevronRight, Inbox, Layers, Plus } from "lucide-react";
import { useCanHandOver } from "@/components/tickets/inboxes/handOver";
import { type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ActivePill, Count, givesWay, Label, markOpener, NavTip, rowActive, rowBase, rowIdle, rowShape, Section, useOpener } from "@/app/sidebarParts";
import { useFoldedSections, useOpenView, ViewSectionGroup } from "@/app/ViewSectionGroup";
import { buildRow, NavItemRow, RowEmoji, rowNumber, useMailLocation, useRowLabels, type MailHere, type RowModel } from "@/components/spaces/rows";
import { useWaitingFor } from "@/components/tickets/useUrgentChats";
import { Tooltip } from "@/components/ui/tooltip";
import type { MailAccount, MailBox, MailCounts, MailFolder, SidebarPin, SidebarPrefs, SidebarSectionId, View, ViewIcon } from "@/lib/api/types";
import { accountAssignedNumbers, accountNumbers, allInboxNumbers, folderNumbers, handlingSpam, listBoxNumbers, tracksHandling, type RowNumbers } from "@/lib/collab/badges";
import { ACCOUNT_BOXES, accountName, buildFolderTree, flattenTree, folderWithRole } from "@/lib/collab/boxes";
import { useAllFolders, useMailAccounts, useSaveSidebarPrefs } from "@/lib/collab/hooks";
import { badgeFor, hid, iconOf, livePins, nameOf, pickCount, toggleExpanded, type MailBadge } from "@/lib/collab/sidebarPrefs";
import { dropOverCls, useThreadDrop } from "@/lib/collab/threadDrag";
import { cn } from "@/lib/cn";
import { q } from "@/lib/queries";
import { useOpenWorkspaceData } from "@/lib/spaces/hooks";
import { findSection } from "@/lib/viewSections";
import { AccountTags } from "./AccountTags";
import { AccountDot, boxIcon, FolderGlyph } from "./bits";
import { quickAdd } from "@/app/quickAdd";
import { FavoritePageRows, useHasFavoritePages } from "@/components/wiki/PagesSection";
import { RowMenu, type RowMenuProps } from "./RowMenu";
import { SidebarRow, useRowEdit } from "./SidebarRow";

const sectionAction =
  "flex size-5 items-center justify-center rounded text-fg-4 opacity-0 transition-opacity hover:bg-chrome-hover hover:text-fg group-hover/section:opacity-100 focus-visible:opacity-100";

type MailLink = { box: MailBox | "folder"; account?: string; folder?: string };

/** What a mail row shows for its chosen number: the count beside it, the rail's dot (unread only, never for none), and every number it could show. */
type Shown = { count?: number; dot: boolean; nums?: RowNumbers };

/**
 * A mail row's number by the member's choice (contracts/collab.md SidebarPrefs.badges).
 * `fallback` is what the row showed before anyone chose: unread, or nothing for rows that never had a number.
 */
function mailShown(prefs: SidebarPrefs, key: string, sections: SidebarSectionId[], nums: RowNumbers, fallback?: MailBadge): Shown {
  const b = badgeFor(prefs, key, sections, "mail", fallback);
  return { count: pickCount(b, nums), dot: b !== "none" && !!nums.unread, nums };
}

type Menu = Omit<RowMenuProps, "children" | "enabled" | "prefs" | "rail" | "label">;

function MailRow({
  link,
  active,
  icon,
  label,
  shown,
  rail,
  depth = 0,
  title,
  end,
  tag,
  prefs,
  menu,
}: {
  link: MailLink;
  active: boolean;
  icon: ReactNode;
  label: string;
  shown?: Shown;
  rail: boolean;
  depth?: number;
  title?: string;
  end?: ReactNode;
  /** Beside the label, before the count (the Away pill, the addresses pill). */
  tag?: ReactNode;
  prefs: SidebarPrefs;
  menu?: Menu;
}) {
  const count = shown?.count;
  // The member's own name and emoji for the row (contracts/collab.md "Names and icons").
  const rowKey = menu?.hideId ?? "";
  const name = rowKey ? nameOf(prefs, rowKey, label) : label;
  const glyph = rowKey ? iconOf(prefs, rowKey) : undefined;
  // Pinned to Favorites as well, the row clicked lights up alone (app/sidebarParts.tsx).
  const who = useOpener();
  const target = `mail:${link.box}:${link.account ?? ""}:${link.folder ?? ""}`;
  const lit = active && !givesWay(who, target, "mail");
  // The menu lists what each choice would show.
  const withNums: Menu | undefined = menu?.badge && shown?.nums ? { ...menu, badge: { ...menu.badge, numbers: shown.nums } } : menu;
  const rowEdit = useRowEdit();
  // Accounts keep the member's order inside Mail; every mail row drags into Favorites and their own sections.
  const pin = menu?.pin;
  const source: EditSource | undefined = rowKey
    ? { kind: "row", from: rowKey.startsWith("account:") ? "mail" : "mail:box", key: rowKey, pin, row: pin && pin.kind !== "view_section" ? { kind: pin.kind, id: pin.id } : undefined }
    : undefined;
  // Conversations dragged from the list land here: moved, starred, marked or assigned (lib/collab/threadDrag.ts).
  const drop = useThreadDrop(link);
  return (
    <SidebarRow id={`mail|${rowKey || target}`} source={source} label={name} edit={rowKey ? rowEdit(rowKey, label) : undefined} rail={rail}>
    <NavTip rail={rail} label={name}>
      <RowMenu enabled={!!menu} prefs={prefs} rail={rail} label={label} {...withNums}>
      <Link
        to="/mail/$box/{-$threadId}"
        params={{ box: link.box, threadId: undefined }}
        search={{ account: link.account, folder: link.folder }}
        onClick={() => markOpener(target, "mail")}
        {...drop.props}
        className={cn(rowBase, rowShape(rail), lit ? rowActive : rowIdle, drop.over && dropOverCls)}
        data-status={lit ? "active" : undefined}
        aria-current={active ? "page" : undefined}
        aria-label={rail ? label : undefined}
        title={rail ? undefined : title}
        style={!rail && depth ? { paddingLeft: `${8 + depth * 14}px` } : undefined}
      >
        {lit && <ActivePill />}
        {glyph ? <RowEmoji emoji={glyph} /> : icon}
        <Label rail={rail}>{name}</Label>
        {!rail && tag}
        {end}
        {!end && count !== undefined && count > 0 && <Count n={count} rail={rail} />}
        {rail && shown?.dot && <span className="absolute right-1 top-1 size-1.5 rounded-full bg-fg ring-2 ring-chrome" />}
      </Link>
      </RowMenu>
    </NavTip>
    </SidebarRow>
  );
}

/** An account's trouble, in place of its count: it needs a reconnect, or its sync failed. */
function AccountAlert({ account }: { account: MailAccount }) {
  const { t } = useTranslation("collab");
  const navigate = useNavigate();
  if (!account.reconnect && account.status !== "error") return null;
  const problem = account.reconnect ? t("nav.reconnect") : account.last_error || t("nav.syncError");
  // The provider's message ends its own sentence ("Gmail is busy. We will try again.").
  const sentence = /[.!?]$/.test(problem) ? problem : `${problem}.`;
  // Inside the row's link: the click opens the account's settings instead of its inbox. The
  // row's ⋯ menu has the same step for the keyboard.
  return (
    <Tooltip content={`${sentence} ${t("nav.fixHint")}`}>
      <span
        className="ml-auto flex cursor-pointer rounded-full text-tone-red transition-transform hover:scale-110 motion-reduce:transition-none"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void navigate({ to: "/settings/mail-accounts/$accountId", params: { accountId: account.id } });
        }}
      >
        <AlertCircle className="size-3.5" />
      </span>
    </Tooltip>
  );
}

/**
 * One account: a single row that opens its inbox (or Unread, when that was used last for
 * it), with its unread count. Its other
 * folders stay folded until asked for (the mail page's folder bar has every one), so
 * Mail never pushes the ticket inbox out of sight.
 */
function AccountGroup({
  account,
  folders,
  prefs,
  hidden,
  counts,
  here,
  rail,
  queues,
}: {
  account: MailAccount;
  folders: MailFolder[] | undefined;
  prefs: SidebarPrefs;
  hidden: ReadonlySet<string>;
  counts: MailCounts | undefined;
  here: MailHere;
  rail: boolean;
  /** The work queues are always shown above the accounts. */
  queues: boolean;
}) {
  const { t } = useTranslation("collab");
  const navigate = useNavigate();
  const save = useSaveSidebarPrefs();
  const name = accountName(account);
  const key = `account:${account.id}`;
  const shown = mailShown(prefs, key, ["mail"], accountNumbers(account, folders, counts));
  const openSettings = () => void navigate({ to: "/settings/mail-accounts/$accountId", params: { accountId: account.id } });
  const { t: tInbox } = useTranslation("inbox");
  const handOver = useCanHandOver(account);
  const menu: Menu = {
    badge: { key, kind: "mail", sections: ["mail"] },
    pin: { kind: "account", id: account.id },
    hideId: hid.account(account.id),
    settings: { label: t("rowMenu.accountSettings"), onSelect: openSettings },
    // An admin turns an address they connected into a ticket inbox (contracts/collab.md "Using an account for tickets").
    items: handOver ? [{ label: tInbox("inboxes.useForTickets"), icon: <Inbox />, onSelect: () => quickAdd.inbox({ accountId: account.id }) }] : undefined,
  };
  const expanded = !rail && prefs.expanded_accounts.includes(account.id);
  // The row opens Inbox or Unread, whichever was used last for the account (GH#523).
  useAccountViews();
  const view = accountView(account.id, here);
  const atView = here.box === view && here.account === account.id && !here.folder;
  const assignedHere = here.box === "assigned" && here.account === account.id;
  const trouble = account.reconnect || account.status === "error";
  if (trouble)
    menu.action = {
      label: account.reconnect ? t("nav.fixReconnect") : t("nav.fixSync"),
      icon: <AlertCircle className="!text-tone-red" />,
      onSelect: openSettings,
    };
  if (rail)
    return (
      <MailRow
        link={{ box: view, account: account.id }}
        active={atView}
        icon={<span className="flex size-[15px] shrink-0 items-center justify-center"><AccountDot color={account.color} className="size-2.5" /></span>}
        label={name}
        shown={shown}
        rail
        prefs={prefs}
        menu={menu}
      />
    );

  // Expanded: the everyday folders the provider has (the row above is the inbox; Spam and
  // Trash wait in the folder bar's More), then the account's own.
  const specialShown = ACCOUNT_BOXES.filter((b) => {
    if (b === "inbox" || b === "spam" || b === "trash" || hidden.has(hid.folder(b))) return false;
    const f = folderWithRole(folders, b);
    if (f && hidden.has(hid.folder(f.id))) return false;
    // Archive shows on Gmail, which archives by removing the inbox label and has no such folder.
    return b === "starred" || (b === "archive" && account.provider === "google") || !folders || !!f;
  });
  const tree = expanded ? flattenTree(buildFolderTree(folders ?? [])).filter(({ node }) => !node.folder || !hidden.has(hid.folder(node.folder.id))) : [];
  const toggleLabel = expanded ? t("nav.hideFolders", { name }) : t("nav.showFolders", { name });

  return (
    <div className="flex flex-col gap-px">
      <div className="group/account relative">
        <MailRow
          link={{ box: view, account: account.id }}
          active={atView}
          icon={
            <span className="flex size-[15px] shrink-0 items-center justify-center">
              <AccountDot color={account.color} className={cn("size-2.5 transition-opacity", expanded ? "opacity-0" : "group-hover/account:opacity-0")} />
            </span>
          }
          label={name}
          title={account.email}
          rail={false}
          end={trouble ? <AccountAlert account={account} /> : undefined}
          tag={<AccountTags account={account} />}
          shown={shown}
          prefs={prefs}
          menu={menu}
        />
        {/* Over the dot: folds and unfolds the account's folders. */}
        <Tooltip content={toggleLabel}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={toggleLabel}
            onClick={() => save.mutate(toggleExpanded(prefs, account.id))}
            className={cn(
              "absolute left-[15px] top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-fg-3 outline-none transition-[opacity,color,background-color] hover:bg-chrome-hover hover:text-fg focus-visible:opacity-100 focus-visible:shadow-[0_0_0_2px_var(--focus)]",
              expanded ? "opacity-100" : "opacity-0 group-hover/account:opacity-100",
            )}
          >
            <ChevronRight className={cn("size-3 transition-transform duration-150 motion-reduce:transition-none", expanded && "rotate-90")} />
          </button>
        </Tooltip>
      </div>
      {/* With the work queues in sight above, Assigned to me is one row there (GH#430). */}
      {!hidden.has(hid.box("assigned")) && (assignedHere || (!queues && !!counts?.assigned?.[account.id])) && (
        <MailRow
          link={{ box: "assigned", account: account.id }}
          active={assignedHere}
          icon={boxIcon.assigned}
          label={t("box.assigned")}
          shown={mailShown(prefs, "box:assigned", ["mail"], accountAssignedNumbers(account.id, counts))}
          rail={false}
          depth={1}
          prefs={prefs}
          menu={{ badge: { key: "box:assigned", kind: "mail", sections: ["mail"] }, hideId: hid.box("assigned") }}
        />
      )}
      {expanded && (
        <>
          {specialShown.map((b) => {
            const f = folderWithRole(folders, b);
            // Starred showed its unread conversations before anyone chose; the others nothing.
            const fkey = f ? `folder:${f.id}` : "";
            return (
              <MailRow
                key={b}
                link={{ box: b, account: account.id }}
                active={here.box === b && here.account === account.id && !here.folder}
                icon={boxIcon[b]}
                label={t(`box.${b}`)}
                shown={f ? mailShown(prefs, fkey, ["mail"], folderNumbers(f, counts), b === "starred" ? undefined : "none") : undefined}
                rail={false}
                depth={1}
                prefs={prefs}
                menu={f ? { badge: { key: fkey, kind: "mail", sections: ["mail"] }, pin: { kind: "folder", id: f.id }, hideId: hid.folder(f.id) } : undefined}
              />
            );
          })}
          {tree.map(({ node, depth }) =>
            node.folder ? (
              <MailRow
                key={node.key}
                link={{ box: "folder", folder: node.folder.id, account: account.id }}
                active={here.folder === node.folder.id}
                icon={<FolderGlyph folder={node.folder} />}
                label={node.name}
                title={node.path}
                shown={mailShown(prefs, `folder:${node.folder.id}`, ["mail"], folderNumbers(node.folder, counts))}
                rail={false}
                depth={1 + depth}
                prefs={prefs}
                menu={{
                  badge: { key: `folder:${node.folder.id}`, kind: "mail", sections: ["mail"] },
                  pin: { kind: "folder", id: node.folder.id },
                  hideId: hid.folder(node.folder.id),
                  labelColor: account.microsoft_shared_mailbox ? undefined : { folder: node.folder, provider: account.provider },
                }}
              />
            ) : (
              <div key={node.key} className={cn(rowBase, rowShape(false), "text-fg-3")} style={{ paddingLeft: `${8 + (1 + depth) * 14}px` }}>
                <FolderGlyph folder={null} className="text-fg-4" />
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
              </div>
            ),
          )}
        </>
      )}
    </div>
  );
}

/** `shown`: the prefs it shows by, when a Space arranges it (components/spaces/arranged.ts); its menus change `prefs`. */
export function MailSection({ prefs, shown: view = prefs, rail, first }: { prefs: SidebarPrefs; shown?: SidebarPrefs; rail: boolean; first: boolean }) {
  const { t } = useTranslation("collab");
  const { data: accounts } = useMailAccounts();
  const { data: counts } = useQuery(q.mailCounts());
  const folders = useAllFolders(accounts);
  const here = useMailLocation();
  const hidden = new Set(view.hidden);
  // In the member's order (contracts/collab.md "Row order").
  const shown = applyRowOrder((accounts ?? []).filter((a) => !hidden.has(hid.account(a.id))), (a) => hid.account(a.id), view.row_order.mail);
  const unified = prefs.unified_inbox && (accounts?.length ?? 0) >= 2 && !hidden.has(hid.box("inbox"));
  // Each account shows its own assigned conversations; the row across them shows while they
  // span two accounts, or some are in an account without a row here (and always on the rail,
  // which has no rows under an account).
  const assignedIn = Object.entries(counts?.assigned ?? {}).filter(([, n]) => n > 0).map(([id]) => id);
  const assignedAcross = !!counts?.boxes.assigned && (rail || assignedIn.length > 1 || assignedIn.some((id) => !shown.some((a) => a.id === id)));
  // Spam never reaches Needs action, so handling accounts show their unread spam after the work
  // queues, and keep the row while it is open (contracts/collab.md "Spam beside Needs action").
  const spam = handlingSpam(accounts, counts);
  const atSpam = here.box === "spam" && !here.folder;
  const openHandling = atSpam && (here.account ? !!accounts?.some((a) => a.id === here.account && tracksHandling(a)) : !!accounts?.some(tracksHandling));
  const spamAccount = spam.n ? spam.account : here.account;
  const spamRow = !hidden.has(hid.box("spam")) && (spam.n > 0 || openHandling);
  // With Handling on for a shared account the team works from queues: Ready for review,
  // Assigned to me, Needs action and Snoozed stay in sight even while empty, so people know
  // they exist (GH#430). Without it they show only while they hold something.
  const handling = !!accounts?.some((a) => a.visibility === "shared" && a.handling_enabled);

  return (
    <Section
      id="mail"
      label={t("nav.mail")}
      rail={rail}
      first={first}
      action={
        <Tooltip content={t("nav.connect")}>
          <button type="button" aria-label={t("nav.connect")} onClick={() => quickAdd.mail()} className={sectionAction}>
            <Plus className="size-3.5" />
          </button>
        </Tooltip>
      }
    >
      {unified && (
        <MailRow
          link={{ box: "inbox" }}
          active={here.box === "inbox" && !here.account && !here.folder}
          icon={<Layers />}
          label={t("nav.allInboxes")}
          shown={mailShown(prefs, "box:inbox", ["mail"], allInboxNumbers(shown, folders, counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:inbox", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "inbox" }, hideId: hid.box("inbox") }}
        />
      )}
      {/* Shared and assigned conversations show only while there are some (or while open);
          the mail page reaches them always. */}
      {!hidden.has(hid.box("shared")) && (here.box === "shared" || !!counts?.boxes.shared) && (
        <MailRow
          link={{ box: "shared" }}
          active={here.box === "shared"}
          icon={boxIcon.shared}
          label={t("box.shared")}
          shown={mailShown(prefs, "box:shared", ["mail"], listBoxNumbers("shared", counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:shared", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "shared" }, hideId: hid.box("shared") }}
        />
      )}
      {!hidden.has(hid.box("assigned")) && ((here.box === "assigned" && (rail || !here.account)) || assignedAcross || handling) && (
        <MailRow
          link={{ box: "assigned" }}
          active={here.box === "assigned" && (rail || !here.account)}
          icon={boxIcon.assigned}
          label={t("box.assigned")}
          shown={mailShown(prefs, "box:assigned", ["mail"], listBoxNumbers("assigned", counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:assigned", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "assigned" }, hideId: hid.box("assigned") }}
        />
      )}
      {/* Conversations where a teammate mentioned or answered you, out of the inbox's way, until
          you remove yourself (contracts/collab.md "Mentions"). Shown while it holds any, or while open. */}
      {!hidden.has(hid.box("mentions")) && (here.box === "mentions" || !!counts?.boxes.mentions) && (
        <MailRow
          link={{ box: "mentions" }}
          active={here.box === "mentions"}
          icon={boxIcon.mentions}
          label={t("box.mentions")}
          shown={mailShown(prefs, "box:mentions", ["mail"], listBoxNumbers("mentions", counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:mentions", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "mentions" }, hideId: hid.box("mentions") }}
        />
      )}
      {/* AI drafts waiting for a person to send, edit or discard (contracts/collab.md "AI queue"). */}
      {!hidden.has(hid.box("ai_review")) && (here.box === "ai_review" || !!counts?.boxes.ai_review || handling) && (
        <MailRow
          link={{ box: "ai_review" }}
          active={here.box === "ai_review"}
          icon={boxIcon.ai_review}
          label={t("box.ai_review")}
          shown={mailShown(prefs, "box:ai_review", ["mail"], listBoxNumbers("ai_review", counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:ai_review", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "ai_review" }, hideId: hid.box("ai_review") }}
        />
      )}
      {!hidden.has(hid.box("needs_action")) && (here.box === "needs_action" || !!counts?.boxes.needs_action || handling) && (
        <MailRow
          link={{ box: "needs_action" }}
          active={here.box === "needs_action"}
          icon={boxIcon.needs_action}
          label={t("box.needs_action")}
          shown={mailShown(prefs, "box:needs_action", ["mail"], listBoxNumbers("needs_action", counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:needs_action", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "needs_action" }, hideId: hid.box("needs_action") }}
        />
      )}
      {!hidden.has(hid.box("snoozed")) && (here.box === "snoozed" || !!counts?.boxes.snoozed || handling) && (
        <MailRow
          link={{ box: "snoozed" }}
          active={here.box === "snoozed"}
          icon={boxIcon.snoozed}
          label={t("box.snoozed")}
          shown={mailShown(prefs, "box:snoozed", ["mail"], listBoxNumbers("snoozed", counts))}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:snoozed", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "snoozed" }, hideId: hid.box("snoozed") }}
        />
      )}
      {spamRow && (
        <MailRow
          link={{ box: "spam", account: spamAccount }}
          active={atSpam && here.account === spamAccount}
          icon={boxIcon.spam}
          label={t("box.spam")}
          shown={mailShown(prefs, "box:spam", ["mail"], { unread: spam.n, total: spamAccount ? folderWithRole(folders[spamAccount], "spam")?.total : undefined })}
          rail={rail}
          prefs={prefs}
          menu={{ badge: { key: "box:spam", kind: "mail", sections: ["mail"] }, pin: { kind: "box", id: "spam" }, hideId: hid.box("spam") }}
        />
      )}
      {shown.map((a) => (
        <AccountGroup key={a.id} account={a} folders={folders[a.id]} prefs={prefs} hidden={hidden} counts={counts} here={here} rail={rail} queues={handling} />
      ))}
      {accounts && accounts.length === 0 && (
        <NavTip rail={rail} label={t("nav.noAccounts")}>
          <button type="button" onClick={() => quickAdd.mail()} className={cn(rowBase, rowShape(rail), rowIdle, "text-fg-3")}>
            <Plus />
            <Label rail={rail}>{t("nav.noAccounts")}</Label>
          </button>
        </NavTip>
      )}
    </Section>
  );
}

/**
 * Favorites: the pinned rows of every kind, each drawn by the shared row renderer
 * (components/spaces/rows.tsx), and pinned view sections with their views, folded here on
 * their own (app/ViewSectionGroup.tsx).
 */
export function FavoritesSection({ prefs, shown = prefs, rail, first }: { prefs: SidebarPrefs; shown?: SidebarPrefs; rail: boolean; first: boolean }) {
  const { t } = useTranslation("collab");
  const waitingFor = useWaitingFor();
  const here = useMailLocation();
  const labels = useRowLabels();
  const data = useOpenWorkspaceData();
  const navigate = useNavigate();
  const [folded, toggle] = useFoldedSections("favorites");
  const openView = useOpenView();
  const pages = useHasFavoritePages();
  const rowEdit = useRowEdit();
  if (!data) return null;
  // A favorite is unpinned rather than hidden, and reads Favorites' number first, then its own section's.
  const ctx = { labels, via: ["favorites"] as SidebarSectionId[], here, waiting: waitingFor };
  // In a Space that adds rows to Favorites, its rows come first (lib/spaces/arrange.ts).
  const pins = livePins<Favorite>(shown, (pin) => {
    if (pin.kind !== "view_section") {
      const model = buildRow(pin, data, ctx);
      return model && { kind: "row", model };
    }
    // Every view of the section the member sees, those hidden from Views too, like a pinned view.
    const section = findSection(data.views ?? [], pin.id);
    return section && { kind: "section", name: section.name, icon: section.icon, views: section.views };
  });
  if (!pins.length && !pages) return null;
  const menuFor = (model: RowModel, pin: SidebarPin) => (row: ReactElement) => (
    <RowMenu
      enabled
      prefs={prefs}
      rail={rail}
      label={model.label}
      badge={model.badge && { key: model.key, kind: model.badge.kind, sections: model.badge.sections, numbers: model.badge.nums }}
      pin={pin}
      settings={
        pin.kind === "account"
          ? { label: t("rowMenu.accountSettings"), onSelect: () => void navigate({ to: "/settings/mail-accounts/$accountId", params: { accountId: pin.id } }) }
          : undefined
      }
    >
      {row}
    </RowMenu>
  );
  const viewRow = (v: View) => buildRow({ kind: "view", id: v.id }, data, ctx);
  return (
    <Section id="favorites" label={t("nav.favorites")} rail={rail} first={first}>
      {pins.map(({ pin, target }, i) => {
        if (target.kind === "row")
          return (
            <SidebarRow
              key={`${pin.kind}:${pin.id}`}
              id={`favorites|${pin.kind}:${pin.id}`}
              source={{ kind: "row", from: "favorites", key: `${pin.kind}:${pin.id}`, pin, row: pin.kind === "view_section" ? undefined : { kind: pin.kind, id: pin.id } }}
              label={prefs.names[target.model.key] || target.model.label}
              edit={rowEdit(target.model.key, target.model.label)}
              rail={rail}
            >
              <NavItemRow model={target.model} rail={rail} prefs={prefs} place="favorites" menu={menuFor(target.model, pin)} />
            </SidebarRow>
          );
        return (
          <ViewSectionGroup
            key={`${pin.kind}:${pin.id}`}
            name={target.name}
            icon={target.icon}
            views={target.views}
            rail={rail}
            folded={folded.has(pin.id)}
            onToggle={() => toggle(pin.id)}
            divider={i > 0}
            openView={openView}
            row={(v) => {
              const model = viewRow(v);
              return model && <NavItemRow model={model} rail={rail} prefs={prefs} nested={!rail} place="favorites" menu={menuFor(model, { kind: "view", id: v.id })} />;
            }}
            count={(v) => {
              const model = viewRow(v);
              return model ? rowNumber(model, prefs).n : undefined;
            }}
            waiting={(v) => waitingFor({ kind: "view", id: v.id })}
            menu={(header) => (
              <RowMenu enabled prefs={prefs} rail={rail} label={target.name} pin={pin}>
                {header}
              </RowMenu>
            )}
          />
        );
      })}
      {/* The member's favorite pages, the wiki's own list, after the pins. */}
      <FavoritePageRows rail={rail} />
    </Section>
  );
}

/** What a favorite shows: one row, or a pinned view section and its views. */
type Favorite = { kind: "row"; model: RowModel } | { kind: "section"; name: string; icon: ViewIcon | null; views: View[] };
