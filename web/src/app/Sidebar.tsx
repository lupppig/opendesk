// The sidebar: sits on the chrome beside the white work panel. Small
// tracked-uppercase section labels, 28px rows, hairlines between groups, and an
// icon-only rail (`b` or the Collapse row) that keeps every row reachable.

import { sidebarEdit, useSidebarEdit } from "@/lib/collab/sidebarEdit";
import { EditHint, SidebarMenu } from "@/components/collab/SidebarMenu";
import { FavoritesDrop, NewSectionDrop } from "@/components/collab/SidebarDrop";
import { SidebarDragProvider } from "@/components/collab/SidebarDrag";
import { SidebarRow, useRowEdit } from "@/components/collab/SidebarRow";
import { useBuiltinSectionEdit } from "@/components/collab/SectionMenu";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { AlarmClock, BarChart3, BookOpen, Check, ChevronRight, ChevronsUpDown, CircleCheck, CircleDashed, Clock, Copy, EyeOff, Inbox, Layers, Keyboard, Lock, LogOut, Monitor, Moon, NotebookText, PanelLeftClose, PanelLeftOpen, Pencil, PencilRuler, Plus, Server, Settings, ShieldAlert, SlidersHorizontal, Sun, User, UserPlus, Users } from "lucide-react";
import { DropdownMenu as M } from "radix-ui";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Fragment, lazy, Suspense, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { applyRowOrder } from "@/lib/collab/rowOrder";
import { useShownPrefs } from "@/components/spaces/arranged";
import { iconOf, nameOf } from "@/lib/collab/sidebarPrefs";
import { RowEmoji } from "@/components/spaces/rows";
import { useTranslation } from "react-i18next";
import { ChecklistMini, ProgressRing, stepsLeft } from "@/components/onboarding/Checklist";
import { useUrgentChats, useWaitingFor } from "@/components/tickets/useUrgentChats";
import { useNow } from "@/lib/useNow";
import { formatWait, urgentWash } from "@/components/tickets/waiting";
import { AvailabilityMenuItems } from "@/components/presence/availability";
import { Avatar } from "@/components/ui/avatar";
import { toast } from "@/components/ui/toast";
import { Kbd } from "@/components/ui/kbd";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuSub, MenuTrigger } from "@/components/ui/menu";
import { Picker } from "@/components/ui/picker";
import { sortTeams, TeamDot, useTeamsCtx } from "@/components/tickets/teams";
import { ViewIcon, viewName } from "@/components/tickets/ViewIcon";
import { useShortcuts } from "@/lib/shortcuts";
import { dur, ease } from "@/lib/motion";
import type { Team, TicketCounts, View } from "@/lib/api/types";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { useTicketFolders, type FolderId } from "@/lib/folders";
import { useAI } from "@/lib/ai";
import { useDismissOnboarding, useSetAvailability } from "@/lib/pictures";
import { q } from "@/lib/queries";
import { atLeast, loadAccounts, useRole, useSession, useUser, useWorkspace } from "@/lib/session";
import { canWriteView, viewRights } from "@/components/settings2/viewCopy";
import { quickAdd } from "./quickAdd";
import { useTheme, type ThemePref } from "@/lib/theme";
import { desktop } from "@/lib/desktop";
import { groupViews } from "@/lib/viewSections";
import { useFoldedSections, useOpenView, ViewSectionGroup } from "./ViewSectionGroup";
import { shell, toggleNav, useNav } from "./shellStore";
import { quickEntries, quickSwitchKeys, useAccountActions, useQuickSwitch, useSwitcherEntries } from "./useAccounts";
import { Count, Label, litLink, NavTip, PillCtx, rowActive, rowBase, rowIdle, rowShape, Section, SectionEditCtx, useOpener, WaitDot, WaitingBadge, withPill } from "./sidebarParts";
import { useSpaceKeys } from "@/components/spaces/actions";
import { SpaceGlyph } from "@/components/spaces/icons";
import { SwitcherSpaces, useSwitcherStarters } from "@/components/spaces/SwitcherSpaces";
import { SectionList, SpaceView } from "@/components/spaces/SpaceView";
import { useSpaces } from "@/lib/spaces/hooks";
import { pickedSpace } from "@/lib/spaces/model";
import { spaceUi, usePickedSpaceId } from "@/lib/spaces/store";

export { WorkspaceGlyph } from "./sidebarParts";
import type { SidebarPrefs, SidebarSectionId } from "@/lib/api/types";
import { RowMenu } from "@/components/collab/RowMenu";
import { useCollab, useSidebarPrefs } from "@/lib/collab/hooks";
import { useProducts } from "@/lib/products";
import { ticketRowNumbers } from "@/lib/collab/badges";
import { badgeFor, hid, isHidden, pickCount, type BadgeNumbers } from "@/lib/collab/sidebarPrefs";
import { entryKey, visibleEntries } from "@/lib/collab/ownSections";
import { AddSectionButton, OwnSection } from "@/components/collab/OwnSections";
import { AddInboxButton, InboxOffer, InboxSectionAt } from "@/components/tickets/inboxes/sidebar";
import { WorkspaceBadge } from "@/components/workspaces/WorkspaceBadge";

// Collab's sections load with Collab: a workspace without it never downloads them.
const LazyMail = lazy(() => import("@/components/collab/MailNav").then((m) => ({ default: m.MailSection })));
const LazyFavorites = lazy(() => import("@/components/collab/MailNav").then((m) => ({ default: m.FavoritesSection })));
const LazyPages = lazy(() => import("@/components/wiki/PagesSection").then((m) => ({ default: m.PagesSection })));
const LazyEditor = lazy(() => import("@/components/collab/SidebarEditor").then((m) => ({ default: m.SidebarEditor })));

const folderIcons: Record<FolderId, ReactNode> = {
  unassigned: <CircleDashed />,
  mine: <User />,
  open: <Inbox />,
  pending: <Clock />,
  solved: <CircleCheck />,
  spam: <ShieldAlert />,
  snoozed: <AlarmClock />,
  all: <Layers />,
};

/**
 * Visitors waiting in live chat with nobody on it: a red row on top of the inbox, on
 * every page, that opens the longest wait. Gone when nobody waits.
 */
function WaitingChats({ rail }: { rail: boolean }) {
  const { t } = useTranslation("shell");
  const navigate = useNavigate();
  const { urgent } = useUrgentChats();
  // The duration ticks here alone, not in everything that reads the waiting chats.
  const now = useNow(urgent.length > 0);
  if (!urgent.length) return null;
  const longest = urgent[0];
  const time = formatWait(now - longest.wait.since);
  const label = t("nav.waiting", { count: urgent.length, time });
  return (
    <NavTip rail={rail} label={label}>
      <button
        type="button"
        onClick={() => void navigate({ to: "/inbox/$folder/{-$ticketId}", params: { folder: "unassigned", ticketId: longest.ticket.id } })}
        aria-label={label}
        className={cn(
          rowBase,
          rowShape(rail),
          urgentWash,
          "mb-1 overflow-hidden font-medium text-tone-red shadow-[inset_0_0_0_1px_var(--tone-red-line)] hover:brightness-[0.98] active:scale-[0.99]",
        )}
      >
        {rail ? (
          <span className="mono text-[11px] font-semibold tabular-nums">{urgent.length > 9 ? "9+" : urgent.length}</span>
        ) : (
          <>
            <span className="flex size-[15px] shrink-0 items-center justify-center">
              <WaitDot size="size-2" />
            </span>
            <span className="min-w-0 flex-1 truncate">{t("nav.waitingShort", { count: urgent.length })}</span>
            <span className="mono ml-auto shrink-0 text-[11px] font-semibold tabular-nums">{time}</span>
          </>
        )}
      </button>
    </NavTip>
  );
}

const OTHER_TEAMS_KEY = "od-nav-other-teams";

/** The member's sidebar prefs, for a row's own menu and its number by their choice (with or without Collab). */
type RowPrefs = { prefs: SidebarPrefs };

/** One team inbox row: its colour dot, a lock when private, and what waits unassigned. */
function TeamRow({
  teamId,
  label,
  icon,
  locked,
  nums,
  title,
  rail,
  muted,
  rp,
  waiting = 0,
}: {
  teamId: string;
  label: string;
  icon: ReactNode;
  locked?: boolean;
  /** What the row can show (ticketRowNumbers). */
  nums: BadgeNumbers;
  title?: string;
  rail: boolean;
  muted?: boolean;
  rp: RowPrefs;
  /** Visitors waiting in chat on this team's tickets with nobody on them. */
  waiting?: number;
}) {
  const { t } = useTranslation("shell");
  const who = useOpener();
  const name = nameOf(rp.prefs, hid.team(teamId), label);
  const glyph = iconOf(rp.prefs, hid.team(teamId));
  const key = hid.team(teamId);
  const n = pickCount(badgeFor(rp.prefs, key, "teams", "team"), nums);
  const own = teamId !== "mine";
  const rowEdit = useRowEdit();
  return (
    <SidebarRow
      id={`teams|${key}`}
      source={{ kind: "row", from: "teams", key, pin: own ? { kind: "team", id: teamId } : undefined, row: { kind: "team", id: teamId } }}
      label={name}
      edit={rowEdit(key, label)}
      rail={rail}
    >
    <NavTip rail={rail} label={name}>
      <RowMenu
        enabled
        prefs={rp.prefs}
        badge={{ key, kind: "team", sections: ["teams"], numbers: nums }}
        pin={own ? { kind: "team", id: teamId } : undefined}
        hideId={key}
        rail={rail}
        label={name}
        ownName={label}
      >
      <Link
        to="/teams/$teamId/{-$ticketId}"
        params={{ teamId, ticketId: undefined }}
        className={cn(rowBase, rowShape(rail), rowIdle, muted && "text-fg-3")}
        {...litLink(who, `team:${teamId}`, "teams", <>
        <span className="flex size-[15px] shrink-0 items-center justify-center">{glyph ? <RowEmoji emoji={glyph} /> : icon}</span>
        <Label rail={rail}>
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate">{name}</span>
            {locked && <Lock aria-label={t("nav.privateTeam")} className="size-[11px] shrink-0 text-fg-4" />}
          </span>
        </Label>
        <WaitingBadge n={waiting} rail={rail} />
        {n !== undefined && n > 0 && <Count n={n} rail={rail} />}
        {rail && n !== undefined && n > 0 && <span className="absolute right-1 top-1 size-1.5 rounded-full bg-fg ring-2 ring-chrome" />}
      </>)}
        aria-label={rail ? name : undefined}
        title={rail ? undefined : title}
       />
      </RowMenu>
    </NavTip>
    </SidebarRow>
  );
}

/**
 * The caller's teams (once the workspace has one), "My teams" across them, and the
 * other public teams under a fold. g then t opens a team switcher.
 */
function TeamsSection({ rail, drawer, first, counts, hidden = NONE, rp, order }: { rail: boolean; drawer?: boolean; first?: boolean; counts: TicketCounts | undefined; hidden?: ReadonlySet<string>; rp: RowPrefs; order: string[] | undefined }) {
  const { t } = useTranslation("shell");
  const ctx = useTeamsCtx();
  const role = useRole();
  const navigate = useNavigate();
  const [switcher, setSwitcher] = useState(false);
  const [othersOpen, setOthersOpen] = useState(() => {
    try {
      return localStorage.getItem(OTHER_TEAMS_KEY) === "1";
    } catch {
      return false;
    }
  });
  useShortcuts({ "go.team": () => setSwitcher(true) }, !drawer && ctx.hasTeams);
  const waitingFor = useWaitingFor();
  if (!ctx.hasTeams) return null;
  const byName = (a: Team, b: Team) => a.name.localeCompare(b.name);
  const shown = (x: Team) => !hidden.has(hid.team(x.id));
  // The member's own order (contracts/collab.md "Row order"), or the Space's, else by name.
  const mine = applyRowOrder(ctx.teams.filter((x) => ctx.myTeams.has(x.id) && shown(x)).sort(byName), (x) => hid.team(x.id), order);
  const others = applyRowOrder(ctx.teams.filter((x) => !ctx.myTeams.has(x.id) && ctx.canSeeTeam(x) && shown(x)).sort(byName), (x) => hid.team(x.id), order);
  const myTeamsRow = mine.length > 1 && !hidden.has(hid.team("mine"));
  const countsOf = (id: string) => (id === "mine" ? counts?.my_teams : counts?.teams?.[id]);
  const titleOf = (id: string) => {
    const c = countsOf(id);
    return c ? t("nav.teamCounts", { unassigned: c.unassigned, open: c.open }) : undefined;
  };
  const toggleOthers = () => {
    setOthersOpen(!othersOpen);
    try {
      localStorage.setItem(OTHER_TEAMS_KEY, othersOpen ? "0" : "1");
    } catch {
      /* storage unavailable */
    }
  };
  const go = (teamId: string) => void navigate({ to: "/teams/$teamId/{-$ticketId}", params: { teamId, ticketId: undefined } });
  const row = (x: Team, muted?: boolean) => (
    <TeamRow
      key={x.id}
      teamId={x.id}
      label={x.name}
      icon={<TeamDot team={x} />}
      locked={x.private}
      nums={ticketRowNumbers(counts, hid.team(x.id))}
      title={titleOf(x.id)}
      rail={rail}
      muted={muted}
      rp={rp}
      waiting={waitingFor({ kind: "team", id: x.id })}
    />
  );
  return (
    <Section
      id="teams"
      label={t("nav.teams")}
      rail={rail}
      first={first}
      action={
        atLeast(role, "admin") ? (
          <Tooltip content={t("nav.newTeam")}>
            <button
              type="button"
              aria-label={t("nav.newTeam")}
              onClick={() => quickAdd.team()}
              className="flex size-5 items-center justify-center rounded text-fg-4 opacity-0 transition-opacity hover:bg-chrome-hover hover:text-fg group-hover/section:opacity-100 focus-visible:opacity-100"
            >
              <Plus className="size-3.5" />
            </button>
          </Tooltip>
        ) : undefined
      }
    >
      {!drawer && (
        <Picker
          open={switcher}
          onOpenChange={setSwitcher}
          side="right"
          width={260}
          placeholder={t("nav.switchTeam")}
          value={null}
          items={[
            ...(mine.length > 1 ? [{ value: "mine", label: t("nav.myTeams"), icon: <Users />, group: t("nav.yourTeams") }] : []),
            ...sortTeams([...mine, ...others], ctx.myTeams).map((x) => ({
              value: x.id,
              label: x.name,
              icon: <TeamDot team={x} />,
              hint: countsOf(x.id)?.unassigned ? String(countsOf(x.id)!.unassigned) : undefined,
              group: ctx.myTeams.has(x.id) ? t("nav.yourTeams") : t("nav.otherTeams"),
            })),
          ]}
          onSelect={go}
          trigger={<span aria-hidden className="pointer-events-none mx-2.5 block h-0" />}
        />
      )}
      {applyRowOrder(
        [
          ...(myTeamsRow
            ? [{ key: hid.team("mine"), el: <TeamRow key="mine" teamId="mine" label={t("nav.myTeams")} icon={<Users className="size-[15px] text-fg-3" />} nums={ticketRowNumbers(counts, hid.team("mine"))} title={titleOf("mine")} rail={rail} rp={rp} waiting={waitingFor({ kind: "team", id: "mine" })} /> }]
            : []),
          ...mine.map((x) => ({ key: hid.team(x.id), el: row(x) })),
        ],
        (r) => r.key,
        order,
      ).map((r) => r.el)}
      {others.length > 0 && !rail && (
        <button
          type="button"
          aria-expanded={othersOpen}
          onClick={toggleOthers}
          className={cn(rowBase, rowShape(rail), rowIdle, "text-fg-3")}
        >
          <ChevronRight className={cn("transition-transform duration-150 motion-reduce:transition-none", othersOpen && "rotate-90")} />
          <Label rail={rail}>{t("nav.otherTeams")}</Label>
          {/* Folded away: their waiting chats still show here. */}
          {!othersOpen && <WaitingBadge n={others.reduce((sum, x) => sum + waitingFor({ kind: "team", id: x.id }), 0)} rail={rail} />}
          <span className="mono ml-auto text-[11px] text-fg-4">{others.length}</span>
        </button>
      )}
      {(othersOpen || (rail && !mine.length)) && others.map((x) => row(x, true))}
    </Section>
  );
}

/**
 * The views, those of a section under a row that folds them (ViewSectionGroup). The fold is
 * the member's, kept in this browser per workspace; a section's menu pins it to Favorites.
 */
function ViewList({ views, rail, row, count, waiting, prefs }: {
  views: View[];
  rail: boolean;
  row: (v: View, nested: boolean) => ReactNode;
  /** The number a view's row shows. */
  count: (v: View) => number | undefined;
  /** Visitors waiting in chat on a view's tickets. */
  waiting: (v: View) => number;
  prefs: SidebarPrefs;
}) {
  const [folded, toggle] = useFoldedSections("views");
  const openView = useOpenView();
  return groupViews(views).map((e, i) => {
    if (e.kind === "view") return <Fragment key={e.view.id}>{row(e.view, false)}</Fragment>;
    return (
      <ViewSectionGroup
        key={`section:${e.key}`}
        name={e.name}
        icon={e.icon}
        views={e.views}
        rail={rail}
        folded={folded.has(e.key)}
        onToggle={() => toggle(e.key)}
        divider={i > 0}
        openView={openView}
        row={(v) => row(v, !rail)}
        count={count}
        waiting={waiting}
        menu={(header) => (
          <RowMenu enabled prefs={prefs} pin={{ kind: "view_section", id: e.key }} rail={rail} label={e.name}>
            {header}
          </RowMenu>
        )}
      />
    );
  });
}

const NONE: ReadonlySet<string> = new Set();

/** One built-in section of the open workspace: the sidebar's own rows, live counts and menus. */
function BuiltinSection({ id, first, rail, drawer }: { id: SidebarSectionId; first: boolean; rail: boolean; drawer?: boolean }) {
  const { t: tNav } = useTranslation("navigation");
  const { t: tc } = useTranslation("collab");
  const rowEdit = useRowEdit();
  // The row clicked lights up alone among rows of the same target, like a tab (sidebarParts "The row that opened the page").
  const who = useOpener();
  const products = useProducts();
  const { data: counts } = useQuery({ ...q.counts(), enabled: products.tickets });
  const { data: views } = useQuery(q.views());
  const role = useRole();
  const { t } = useTranslation("shell");
  const me = useUser();
  const { data: teamList } = useQuery(q.teams());
  // Edit in a view's menu: for the views the member may change (the view editor's rule).
  const rights = viewRights(atLeast(role, "admin"), teamList ?? [], me.id);
  // The member's hidden rows, numbers, favorites and menus apply with or without Collab;
  // Collab adds the Mail section (contracts/collab.md SidebarPrefs).
  const collab = useCollab();
  const prefs = useSidebarPrefs();
  // What shows follows the Space showing this section, when one arranges it (components/spaces/arranged.ts); menus change the member's own.
  const shownPrefs = useShownPrefs(prefs, id);
  const hidden: ReadonlySet<string> = new Set(shownPrefs.hidden);
  const rp: RowPrefs = { prefs };
  const shown = (key: string, section: SidebarSectionId, nums: BadgeNumbers) => pickCount(badgeFor(prefs, key, section, "ticket"), nums);
  const waitingFor = useWaitingFor();
  const folders = useTicketFolders();
  // Tickets off: its folders, teams and views are not there; Mail and the rest stay.
  if (!products.tickets && (id === "inbox" || id === "teams" || id === "views")) return null;
  switch (id) {
    case "inbox":
      return (
        <Section id="inbox" label={collab.enabled ? t("nav.tickets") : t("nav.inbox")} rail={rail} first={first} action={rail ? undefined : <AddInboxButton />}>
          <InboxOffer rail={rail} />
          {applyRowOrder(
            [
              ...(isHidden(shownPrefs, hid.waitingChats) ? [] : [{ key: hid.waitingChats, f: null }]),
              ...folders.filter((f) => !hidden.has(hid.ticketFolder(f.id))).map((f) => ({ key: hid.ticketFolder(f.id), f })),
            ],
            (r) => r.key,
            shownPrefs.row_order.inbox,
          ).map(({ key, f }) => {
            if (!f)
              return (
                <SidebarRow key={key} id={`inbox|${key}`} source={{ kind: "row", from: "inbox", key }} label={tc("customize.waitingChats")} rail={rail}>
                  <WaitingChats rail={rail} />
                </SidebarRow>
              );
            const folderName = nameOf(prefs, key, tNav(f.labelKey));
            const counted = f.id !== "solved" && f.id !== "spam";
            const nums = ticketRowNumbers(counts, key);
            const n = counted ? shown(key, "inbox", nums) : undefined;
            return (
            <SidebarRow
              key={f.id}
              id={`inbox|${key}`}
              source={{ kind: "row", from: "inbox", key, pin: { kind: "ticket_folder", id: f.id }, row: { kind: "ticket_folder", id: f.id } }}
              label={folderName}
              edit={rowEdit(key, tNav(f.labelKey))}
              rail={rail}
            >
            <NavTip rail={rail} label={folderName}>
              <RowMenu
                enabled
                prefs={prefs}
                badge={counted ? { key, kind: "ticket", sections: ["inbox"], numbers: nums } : undefined}
                pin={{ kind: "ticket_folder", id: f.id }}
                hideId={key}
                rail={rail}
                label={folderName}
                ownName={tNav(f.labelKey)}
              >
              <Link
                to="/inbox/$folder/{-$ticketId}"
                params={{ folder: f.id, ticketId: undefined }}
                search={{ mailbox: undefined }}
                activeOptions={{ explicitUndefined: true }}
                className={cn(rowBase, rowShape(rail), rowIdle)}
                {...litLink(who, `ticket_folder:${f.id}`, "inbox", <>
                {iconOf(prefs, key) ? <RowEmoji emoji={iconOf(prefs, key)!} /> : folderIcons[f.id]}
                <Label rail={rail}>{folderName}</Label>
                <WaitingBadge n={waitingFor({ kind: "ticket_folder", id: f.id })} rail={rail} />
                <Count n={n} rail={rail} />
                {rail && f.id === "unassigned" && (n ?? 0) > 0 && (
                  <span className="absolute right-1 top-1 size-1.5 rounded-full bg-fg ring-2 ring-chrome" />
                )}
              </>)}
                aria-label={rail ? folderName : undefined}
               />
              </RowMenu>
            </NavTip>
            </SidebarRow>
            );
          })}
        </Section>
      );
    case "teams":
      return <TeamsSection rail={rail} drawer={drawer} first={first} counts={counts} hidden={hidden} rp={rp} order={shownPrefs.row_order.teams} />;
    case "views":
      return (
        <Section
          id="views"
          label={t("nav.views")}
          rail={rail}
          first={first}
          action={
            atLeast(role, "agent") ? (
              <Tooltip content={t("nav.newView")}>
                <button
                  type="button"
                  aria-label={t("nav.newView")}
                  onClick={() => quickAdd.view({ kind: "new" })}
                  className="flex size-5 items-center justify-center rounded text-fg-4 opacity-0 transition-opacity hover:bg-chrome-hover hover:text-fg group-hover/section:opacity-100 focus-visible:opacity-100"
                >
                  <Plus className="size-3.5" />
                </button>
              </Tooltip>
            ) : undefined
          }
        >
          {views?.length ? (
            <ViewList
              views={views.filter((v) => !hidden.has(hid.view(v.id)))}
              rail={rail}
              count={(v) => shown(hid.view(v.id), "views", ticketRowNumbers(counts, hid.view(v.id)))}
              waiting={(v) => waitingFor({ kind: "view", id: v.id })}
              prefs={prefs}
              row={(v, nested) => {
                const vName = nameOf(prefs, hid.view(v.id), viewName(v));
                const nums = ticketRowNumbers(counts, hid.view(v.id));
                return (
                <SidebarRow
                  id={`views|${hid.view(v.id)}`}
                  source={{ kind: "row", from: "views", key: hid.view(v.id), pin: { kind: "view", id: v.id }, row: { kind: "view", id: v.id } }}
                  label={vName}
                  edit={rowEdit(hid.view(v.id), viewName(v))}
                  rail={rail}
                >
                <NavTip rail={rail} label={vName}>
                  <RowMenu
                    enabled
                    prefs={prefs}
                    badge={{ key: hid.view(v.id), kind: "ticket", sections: ["views"], numbers: nums }}
                    pin={{ kind: "view", id: v.id }}
                    hideId={hid.view(v.id)}
                    items={
                      atLeast(role, "agent")
                        ? [
                            ...(canWriteView(rights, v) ? [{ label: t("nav.editView"), icon: <Pencil />, onSelect: () => quickAdd.view({ kind: "edit", id: v.id }) }] : []),
                            { label: t("nav.duplicateView"), icon: <Copy />, onSelect: () => quickAdd.view({ kind: "duplicate", id: v.id }) },
                          ]
                        : undefined
                    }
                    rail={rail}
                    label={vName}
                    ownName={viewName(v)}
                  >
                  <Link
                    to="/views/$viewId/{-$ticketId}"
                    params={{ viewId: v.id, ticketId: undefined }}
                    className={cn(rowBase, rowShape(rail), rowIdle, nested && "pl-[22px]")}
                    {...litLink(who, `view:${v.id}`, "views", <>
                    {iconOf(prefs, hid.view(v.id)) ? <RowEmoji emoji={iconOf(prefs, hid.view(v.id))!} /> : <ViewIcon icon={v.icon} />}
                    <Label rail={rail}>{vName}</Label>
                    <WaitingBadge n={waitingFor({ kind: "view", id: v.id })} rail={rail} />
                    <Count n={shown(hid.view(v.id), "views", nums)} rail={rail} />
                  </>)}
                    aria-label={rail ? vName : undefined}
                   />
                  </RowMenu>
                </NavTip>
                </SidebarRow>
                );
              }}
            />
          ) : (
            <NavTip rail={rail} label={t("nav.createView")}>
              <button type="button" onClick={() => quickAdd.view({ kind: "new" })} className={cn(rowBase, rowShape(rail), rowIdle, "text-fg-3")}>
                <Plus />
                <Label rail={rail}>{t("nav.createView")}</Label>
              </button>
            </NavTip>
          )}
        </Section>
      );
    case "workspace": {
      // Each row hides from its menu and takes the member's place (contracts/collab.md "Row order").
      const pages: { id: string; label: string; el: ReactElement }[] = [
        {
          id: "contacts",
          label: t("nav.contacts"),
          el: (
            <Link to="/contacts/{-$contactId}" params={{ contactId: undefined }} className={cn(rowBase, rowShape(rail), rowIdle)} aria-label={rail ? t("nav.contacts") : undefined} {...litLink(who, "page:contacts", "workspace", <>
              {iconOf(prefs, hid.page("contacts")) ? <RowEmoji emoji={iconOf(prefs, hid.page("contacts"))!} /> : <Users />}
              <Label rail={rail}>{nameOf(prefs, hid.page("contacts"), t("nav.contacts"))}</Label>
            </>)} />
          ),
        },
        {
          id: "knowledge",
          label: t("nav.kb"),
          el: (
            <Link to="/kb" className={cn(rowBase, rowShape(rail), rowIdle)} aria-label={rail ? t("nav.kb") : undefined} {...litLink(who, "page:knowledge", "workspace", <>
              {iconOf(prefs, hid.page("knowledge")) ? <RowEmoji emoji={iconOf(prefs, hid.page("knowledge"))!} /> : <BookOpen />}
              <Label rail={rail}>{nameOf(prefs, hid.page("knowledge"), t("nav.kb"))}</Label>
            </>)} />
          ),
        },
        {
          id: "wiki",
          label: t("nav.wiki"),
          el: (
            // The wiki's home: a page is current in Pages, not here.
            <Link to="/wiki" activeOptions={{ exact: true }} className={cn(rowBase, rowShape(rail), rowIdle)} aria-label={rail ? t("nav.wiki") : undefined} {...litLink(who, "page:wiki", "workspace", <>
              {iconOf(prefs, hid.page("wiki")) ? <RowEmoji emoji={iconOf(prefs, hid.page("wiki"))!} /> : <NotebookText />}
              <Label rail={rail}>{nameOf(prefs, hid.page("wiki"), t("nav.wiki"))}</Label>
            </>)} />
          ),
        },
        {
          id: "reports",
          label: t("nav.reports"),
          el: (
            <Link to="/reports" className={cn(rowBase, rowShape(rail), rowIdle)} aria-label={rail ? t("nav.reports") : undefined} {...litLink(who, "page:reports", "workspace", <>
              {iconOf(prefs, hid.page("reports")) ? <RowEmoji emoji={iconOf(prefs, hid.page("reports"))!} /> : <BarChart3 />}
              <Label rail={rail}>{nameOf(prefs, hid.page("reports"), t("nav.reports"))}</Label>
            </>)} />
          ),
        },
      ];
      const rows = applyRowOrder(pages.filter((x) => !hidden.has(hid.page(x.id))), (x) => hid.page(x.id), shownPrefs.row_order.workspace);
      if (!rows.length) return null;
      return (
        <Section id="workspace" label={t("nav.workspace")} rail={rail} first={first}>
          {rows.map((x) => (
            <SidebarRow
              key={x.id}
              id={`workspace|${hid.page(x.id)}`}
              source={{ kind: "row", from: "workspace", key: hid.page(x.id), row: { kind: "page", id: x.id } }}
              label={nameOf(prefs, hid.page(x.id), x.label)}
              edit={rowEdit(hid.page(x.id), x.label)}
              rail={rail}
            >
            <NavTip rail={rail} label={nameOf(prefs, hid.page(x.id), x.label)}>
              <RowMenu enabled prefs={prefs} hideId={hid.page(x.id)} rail={rail} label={nameOf(prefs, hid.page(x.id), x.label)} ownName={x.label}>
                {x.el}
              </RowMenu>
            </NavTip>
            </SidebarRow>
          ))}
        </Section>
      );
    }
    case "favorites":
      // Without Collab, favorites are the ticket rows: inbox folders, teams and views.
      return (
        <FavoritesDrop>
          <Suspense fallback={null}>
            <LazyFavorites prefs={prefs} shown={shownPrefs} rail={rail} first={first} />
          </Suspense>
        </FavoritesDrop>
      );
    case "pages":
      return (
        <Suspense fallback={null}>
          <LazyPages prefs={prefs} shown={shownPrefs} rail={rail} first={first} />
        </Suspense>
      );
    case "mail":
      return collab.enabled ? (
        <Suspense fallback={null}>
          <LazyMail prefs={prefs} shown={shownPrefs} rail={rail} first={first} />
        </Suspense>
      ) : null;
  }
}

export function Sidebar({ drawer }: { drawer?: boolean }) {
  const collapsed = useNav((s) => s.collapsed);
  const rail = collapsed && !drawer;
  const { t } = useTranslation("shell");
  // The member's own order and hidden sections, with or without Collab; Mail only with it.
  const collab = useCollab();
  const prefs = useSidebarPrefs();
  // The built-in sections and the member's own, in their order.
  const order = visibleEntries(prefs, collab.enabled);
  // Spaces (contracts/spaces.md): a picked Space is the sidebar; otherwise the workspace's own.
  const uid = useSession((s) => s.user?.id ?? "");
  const wid = useSession((s) => s.workspaceId);
  const { spaces, fresh, isError } = useSpaces();
  const pickedId = usePickedSpaceId();
  const space = pickedSpace(spaces, pickedId);
  // A remembered Space that is gone (deleted elsewhere) quietly gives way to the workspace.
  useEffect(() => {
    if (fresh && pickedId && !space && uid) spaceUi.pick(uid, null);
  }, [fresh, pickedId, space, uid]);
  // Until the Spaces load, a remembered Space shows nothing rather than the workspace for a moment.
  const waiting = !!pickedId && !spaces && !isError;
  const render = (id: SidebarSectionId, first: boolean) => <BuiltinSection id={id} first={first} rail={rail} drawer={drawer} />;
  // Edit mode arranges the sidebar where it is (components/collab/SidebarEditor.tsx); in the
  // drawer it is the drawer's while the drawer is open, in the side column otherwise.
  const editing = useSidebarEdit((s) => s.editing) && !rail;
  // Outside it, rows and sections drag as themselves and sections have their own menu.
  const sectionEdit = useBuiltinSectionEdit(!space);
  const dragRoot = useRef<HTMLDivElement>(null);
  const { t: tc } = useTranslation("collab");

  return (
    <PillCtx.Provider value={drawer ? "nav-pill-drawer" : "nav-pill"}>
    <SectionEditCtx.Provider value={rail ? null : sectionEdit}>
    <nav aria-label={t("nav.main")} className="group/nav flex h-full w-full flex-col">
      <SidebarMenu enabled={!editing && !rail}>
        <div className="flex-1 overflow-y-auto overflow-x-hidden pb-3 pt-1">
          {waiting ? null : editing ? (
            <Suspense fallback={null}>
              <LazyEditor />
            </Suspense>
          ) : space && spaces ? (
            <Draggable rail={rail} root={dragRoot}>
              <SpaceView key={space.id} spaces={spaces} space={space} rail={rail} renderSection={render} />
            </Draggable>
          ) : (
            <>
              <Draggable rail={rail} root={dragRoot}>
                <SectionList
                  ids={order.map(entryKey)}
                  render={(key, first) => {
                    const e = order.find((x) => entryKey(x) === key);
                    if (!e) return null;
                    // A ticket inbox or team shown as a section of its own (components/tickets/inboxes).
                    if (e.kind === "inbox") return <InboxSectionAt id={key} first={first} rail={rail} />;
                    return e.kind === "builtin" ? render(e.id, first) : <OwnSection section={e.section} first={first} rail={rail} />;
                  }}
                />
              </Draggable>
              {!rail && <AddSectionButton />}
              {!rail && <NewSectionDrop />}
            </>
          )}
        </div>
      </SidebarMenu>
      {!editing && !rail && <EditHint />}
      <div className="flex shrink-0 flex-col gap-px py-1.5">
        {/* Per workspace: one finished elsewhere never celebrates on switching to it. */}
        <SetupChecklist key={wid} rail={rail} />
        {/* Always in sight: the way into arranging the sidebar. */}
        <Tooltip content={editing ? tc("edit.doneHint") : tc("edit.customizeHint")} side="right">
          <button
            type="button"
            aria-label={editing ? tc("edit.done") : tc("edit.customize")}
            aria-pressed={editing}
            onClick={() => sidebarEdit.toggle()}
            className={cn(rowBase, rowShape(rail), rowIdle, editing && "bg-chrome-active text-fg [&>svg]:text-fg")}
          >
            {editing ? <Check /> : <PencilRuler />}
            <Label rail={rail}>{editing ? tc("edit.doneEditing") : tc("edit.customize")}</Label>
          </button>
        </Tooltip>
        <NavTip rail={rail} label={t("nav.settings")}>
          <Link to="/settings" className={cn(rowBase, rowShape(rail), rowIdle)} activeProps={{ className: rowActive }} aria-label={rail ? t("nav.settings") : undefined}>{withPill(<>
            <Settings />
            <Label rail={rail}>{t("nav.settings")}</Label>
          </>)}</Link>
        </NavTip>
        {!drawer && (
          <Tooltip content={rail ? t("nav.expand") : t("nav.collapse")} shortcut="b" side="right">
            <button
              type="button"
              aria-label={rail ? t("nav.expand") : t("nav.collapse")}
              onClick={() => toggleNav()}
              className={cn(rowBase, rowShape(rail), rowIdle, "hidden md:flex")}
            >
              {rail ? <PanelLeftOpen /> : <PanelLeftClose />}
              <Label rail={rail}>{t("nav.collapse")}</Label>
            </button>
          </Tooltip>
        )}
      </div>

      <div className="shrink-0 border-t border-chrome-line">
        <UserMenu rail={rail} />
      </div>
    </nav>
    </SectionEditCtx.Provider>
    </PillCtx.Provider>
  );
}

/** The sidebar's sections, dragging as themselves; the rail only clicks. */
function Draggable({ rail, root, children }: { rail: boolean; root: React.RefObject<HTMLDivElement | null>; children: ReactNode }) {
  if (rail) return <>{children}</>;
  return <SidebarDragProvider rootRef={root}>{children}</SidebarDragProvider>;
}

/**
 * The workspace switcher. With more than one account signed in here, workspaces
 * are grouped under each account's email; any of them opens in one step, and
 * Mod+Alt+1..9 opens them in this order.
 */
export function WorkspaceSwitcher() {
  const ws = useWorkspace();
  const user = useSession((s) => s.user);
  const entries = useSwitcherEntries();
  const accounts = useSession((s) => s.accounts);
  const navigate = useNavigate();
  const { switchTo, addAccount } = useAccountActions();
  const { t } = useTranslation("shell");
  const { t: tw } = useTranslation("workspaces");
  const { spaces } = useSpaces();
  const pickedId = usePickedSpaceId();
  const space = pickedSpace(spaces, pickedId);
  const starters = useSwitcherStarters();
  useQuickSwitch();
  useSpaceKeys(spaces);
  if (!ws || !user) return null;
  // A remembered Space waits for the list before the trigger names anything.
  const waiting = !!pickedId && !spaces;
  const grouped = accounts.length > 1;
  // Accounts in switcher order, each with its workspaces and their quick switch numbers.
  // Quick switch numbers skip the workspaces the person hid; those fold away under their account.
  const numbered = new Map(quickEntries(entries).map((e, i) => [`${e.account.user.id}:${e.membership.workspace.id}`, i + 1]));
  const withN = entries.map((e) => ({ ...e, n: numbered.get(`${e.account.user.id}:${e.membership.workspace.id}`) ?? Infinity }));
  const groups = (grouped ? accounts : accounts.filter((a) => a.user.id === user.id)).map((a) => ({
    account: a,
    items: withN.filter((e) => e.account.user.id === a.user.id),
  }));
  if (!groups.length) groups.push({ account: { user, memberships: [] }, items: withN });
  return (
    <Menu
      onOpenChange={(open) => {
        starters.onOpen(open);
        if (open) void loadAccounts();
      }}
    >
      <MenuTrigger asChild>
        <button
          type="button"
          className="group flex h-8 min-w-0 max-w-[220px] items-center gap-2 rounded-md pl-1 pr-1.5 text-left outline-none transition-colors hover:bg-chrome-hover focus-visible:shadow-[0_0_0_2px_var(--focus)] data-[state=open]:bg-chrome-hover"
        >
          {waiting ? (
            <span aria-hidden className="skeleton size-6 shrink-0 rounded-md" />
          ) : space ? (
            <SpaceGlyph icon={space.icon} name={space.name} color={space.color} size="lg" className="size-6" />
          ) : (
            <WorkspaceBadge name={ws.name} logo={ws.avatar_url} size="lg" decorative />
          )}
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">{waiting ? <span className="skeleton block h-2.5 w-20" /> : space ? space.name : ws.name}</span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-fg-4 transition-colors group-hover:text-fg-2" />
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="max-h-[min(560px,calc(var(--radix-dropdown-menu-content-available-height)/var(--od-zoom,1)))] w-[264px] overflow-y-auto">
        {spaces && (
          <>
            <SwitcherSpaces spaces={spaces} picked={space?.id ?? null} starters={starters.list} />
            <MenuSeparator />
          </>
        )}
        <MenuLabel>{t("workspaces.title")}</MenuLabel>
        {groups.map(({ account, items }, gi) => (
          <M.Group key={account.user.id}>
            {grouped && (
              <M.Label className={cn("flex min-w-0 items-center gap-1.5 px-2 pb-1 text-[11.5px] text-fg-3", gi === 0 ? "pt-1.5" : "mt-1 border-t border-line pt-2")}>
                <Avatar name={account.user.name || account.user.email} src={account.user.avatar_url} size="xs" />
                <span className="truncate">{account.user.email}</span>
              </M.Label>
            )}
            {(() => {
              const entry = ({ membership: m, n }: (typeof items)[number]) => {
                const current = !space && account.user.id === user.id && m.workspace.id === ws.id;
                return (
                  <MenuItem
                    key={`${account.user.id}:${m.workspace.id}`}
                    icon={<WorkspaceBadge name={m.workspace.name} logo={m.workspace.avatar_url} size="sm" decorative />}
                    onSelect={() => void switchTo(account.user.id, m.workspace.id)}
                  >
                    <span className="flex items-center gap-2">
                      <span className={cn("min-w-0 flex-1 truncate", current && "font-medium")}>{m.workspace.name}</span>
                      {current && <Check aria-label={t("workspaces.current")} className="!size-3 !text-fg" />}
                      {n <= 9 && (
                        <Kbd className="opacity-0 transition-opacity duration-100 group-data-[highlighted]/item:opacity-100 motion-reduce:transition-none">
                          {quickSwitchKeys(n)}
                        </Kbd>
                      )}
                    </span>
                  </MenuItem>
                );
              };
              const hidden = items.filter((e) => e.hidden);
              return (
                <>
                  {items.filter((e) => !e.hidden).map(entry)}
                  {hidden.length > 0 && (
                    <MenuSub label={<span className="text-fg-3">{tw("switcher.hidden", { count: hidden.length })}</span>} icon={<EyeOff />}>
                      {hidden.map(entry)}
                    </MenuSub>
                  )}
                </>
              );
            })()}
            {!items.length && (
              <MenuItem icon={<Plus />} onSelect={() => void switchTo(account.user.id, null)}>
                <span className="text-fg-3">{t("workspaces.noneYet")}</span>
              </MenuItem>
            )}
          </M.Group>
        ))}
        <MenuSeparator />
        <MenuItem icon={<Plus />} onSelect={() => void navigate({ to: "/onboarding" })}>
          {t("workspaces.create")}
        </MenuItem>
        <MenuItem icon={<Settings />} onSelect={() => void navigate({ to: "/settings/workspace" })}>
          {t("workspaces.settings")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<UserPlus />} onSelect={addAccount}>
          {t("workspaces.addAccount")}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/** Light, dark, system: a three-way segmented switch, used in the account menu. */
export function ThemeSwitch() {
  const { pref, setTheme } = useTheme();
  const { t } = useTranslation("shell");
  const opts: { v: ThemePref; icon: ReactNode; label: string }[] = [
    { v: "light", icon: <Sun />, label: t("theme.light") },
    { v: "dark", icon: <Moon />, label: t("theme.dark") },
    { v: "system", icon: <Monitor />, label: t("theme.system") },
  ];
  return (
    <div role="radiogroup" aria-label={t("theme.title")} className="inline-flex items-center rounded-md bg-hover p-0.5">
      {opts.map((o) => (
        <Tooltip key={o.v} content={o.label}>
          <button
            type="button"
            role="radio"
            aria-checked={pref === o.v}
            aria-label={o.label}
            onClick={(e) => {
              e.preventDefault();
              setTheme(o.v);
            }}
            className={cn(
              "flex h-[22px] w-7 items-center justify-center rounded-sm text-fg-3 transition-[color,background-color,box-shadow] hover:text-fg [&_svg]:size-3.5",
              pref === o.v && "bg-surface text-fg shadow-[0_0_0_1px_var(--line),0_1px_2px_rgb(0_0_0/0.06)]",
            )}
          >
            {o.icon}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** How long "You're all set" stays after the last step before the entry folds away. */
const ALL_SET_MS = 3500;

/**
 * The onboarding checklist, above Settings while something is left that the viewer can do
 * and until it is dismissed. Finishing the last step shows "You're all set" for a moment,
 * then the entry folds away; once done, it is not shown again.
 */
function SetupChecklist({ rail }: { rail: boolean }) {
  const { t } = useTranslation("setup");
  const { data } = useQuery(q.onboarding());
  const dismiss = useDismissOnboarding();
  const ai = useAI();
  const isAdmin = atLeast(useRole(), "admin");
  const reduce = useReducedMotion();
  const unavailable = ai.enabled ? undefined : { try_ollie: t("checklist.needs_ai"), setup_ai_agent: t("checklist.needs_ai") };
  const left = data && !data.dismissed && data.steps.length ? stepsLeft(data, { isAdmin, unavailable }) : 0;
  // Seen open in this session: finishing it now earns the moment; a checklist done before is simply gone.
  const seenOpen = useRef(false);
  const [allSet, setAllSet] = useState(false);
  useEffect(() => {
    if (left > 0) {
      seenOpen.current = true;
      return;
    }
    if (!seenOpen.current || !data || data.dismissed) return;
    seenOpen.current = false;
    setAllSet(true);
    const id = window.setTimeout(() => setAllSet(false), ALL_SET_MS);
    return () => window.clearTimeout(id);
  }, [left, data]);

  const show = !!data && (left > 0 || allSet);
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          key="setup"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          transition={reduce ? { duration: 0 } : { duration: dur.slow, ease: ease.out }}
          className={cn("overflow-hidden", rail ? "mx-3" : "mx-2.5")}
        >
          {left > 0 ? (
            <ChecklistMini
              collapsed={rail}
              data={data}
              isAdmin={isAdmin}
              unavailable={unavailable}
              onDismiss={() => dismiss.mutateAsync()}
              triggerClassName={cn("h-7 hover:bg-chrome-hover data-[state=open]:bg-chrome-hover", rail && "h-8")}
            />
          ) : (
            <div role="status" aria-label={t("checklist.done_title")} className={cn("flex items-center gap-2 text-[12.5px] font-medium text-fg-2", rail ? "h-8 w-8 justify-center" : "h-7 px-2")}>
              <ProgressRing value={1} />
              {!rail && <span className="truncate">{t("checklist.done_title")}</span>}
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function UserMenu({ rail }: { rail: boolean }) {
  const user = useSession((s) => s.user);
  const accountCount = useSession((s) => s.accounts.length);
  const navigate = useNavigate();
  const { logOut } = useAccountActions();
  const { t } = useTranslation("shell");
  const { data: members } = useQuery(q.members());
  const setAvailability = useSetAvailability();
  const { t: tc } = useTranslation("collab");
  if (!user) return null;
  const name = user.name || user.email;
  const me = members?.find((m) => m.user.id === user.id);
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={t("account.menu")}
          className={cn(
            "my-2 flex items-center rounded-md text-left outline-none transition-[width,background-color] duration-200 hover:bg-chrome-hover focus-visible:shadow-[0_0_0_2px_var(--focus)] data-[state=open]:bg-chrome-hover",
            rail ? "mx-3 w-8 justify-center py-0.5" : "mx-2.5 w-[calc(100%-1.25rem)] gap-2.5 px-1.5 py-1",
          )}
        >
          <Avatar name={name} src={user.avatar_url} size="lg" presence={me?.presence} />
          {!rail && (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12.5px] font-medium text-fg">{name}</span>
              <span className="block truncate text-[11px] text-fg-3">{user.email}</span>
            </span>
          )}
        </button>
      </MenuTrigger>
      <MenuContent align="start" side="top" className="w-[244px]">
        <div className="px-2 pb-2 pt-1.5">
          <div className="truncate text-[12.5px] font-medium">{user.name}</div>
          <div className="mono truncate text-[11px] text-fg-3">{user.email}</div>
        </div>
        <MenuSeparator />
        <div className="flex h-8 items-center justify-between gap-3 pl-2 pr-0.5">
          <span className="text-[12.5px] text-fg">{t("theme.title")}</span>
          <ThemeSwitch />
        </div>
        <MenuSeparator />
        {me && (
          <>
            <AvailabilityMenuItems
              value={me.availability}
              onChange={(v) => setAvailability.mutate({ userId: "me", availability: v }, { onError: (e) => toast.error(e) })}
              openTickets={me.role === "viewer" ? undefined : me.open_tickets}
              maxOpenTickets={me.max_open_tickets}
            />
            <MenuSeparator />
          </>
        )}
        <MenuItem icon={<User />} onSelect={() => void navigate({ to: "/settings/profile" })}>
          {t("account.profile")}
        </MenuItem>
        <MenuItem icon={<Settings />} onSelect={() => void navigate({ to: "/settings" })}>
          {t("nav.settings")}
        </MenuItem>
        <MenuItem icon={<SlidersHorizontal />} onSelect={() => sidebarEdit.start()}>
          {tc("edit.title")}
        </MenuItem>
        <MenuItem icon={<Keyboard />} onSelect={() => shell.shortcuts()}>
          <span className="flex items-center justify-between">
            {t("account.shortcuts")} <Kbd>?</Kbd>
          </span>
        </MenuItem>
        {desktop && (
          <MenuItem icon={<Server />} onSelect={() => desktop?.switchServer()}>
            {t("desktop.switchServer")}
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem danger icon={<LogOut />} onSelect={() => void logOut()}>
          {t("account.logout")}
        </MenuItem>
        {accountCount > 1 && (
          <MenuItem danger icon={<LogOut />} onSelect={() => void logOut(true)}>
            {t("account.logoutAll")}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}
