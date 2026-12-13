import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState, type NavigateOptions } from "@tanstack/react-router";
import { Command, defaultFilter } from "cmdk";
import { Dialog as D } from "radix-ui";
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  Building2,
  CircleDashed,
  FilePlus2,
  FileText,
  Inbox,
  Keyboard,
  Layers,
  List,
  Mail,
  Moon,
  Newspaper,
  NotebookText,
  Search,
  Server,
  Settings,
  SquarePen,
  MessageCircle,
  Sun,
  User,
  UserPlus,
  Users,
} from "lucide-react";
import { useDeferredValue, useEffect, useRef, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { useStartChat } from "@/components/tickets/useNewTicket";
import { EmptyState } from "@/components/ui/empty";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { StatusIcon } from "@/components/tickets/bits";
import { FollowUpHint } from "@/components/tickets/followUp";
import { Requester } from "@/components/tickets/requester";
import { allFolder, useTicketFolders } from "@/lib/folders";
import { relShort } from "@/lib/format";
import { q } from "@/lib/queries";
import { quickAdd } from "@/app/quickAdd";
import { inArea, pageTo } from "@/lib/wiki/area";
import { atLeast, useRole, useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme";
import { desktop } from "@/lib/desktop";
import { NEW_TICKET_PATH, shell, usePageCommands, useShell } from "./shellStore";
import { ShortcutKeys } from "@/components/ui/shortcut-keys";
import { ShortcutCommands } from "./ShortcutCommands";
import { useAccountActions, useSwitcherEntries } from "./useAccounts";
import { useTranslation } from "react-i18next";
import { AiIcon } from "@/components/ai/bits";
import { WorkingBar } from "@/components/ai/ui/Thinking";
import { cn } from "@/lib/cn";
import { AI_TONE, tone } from "@/lib/tones";
import { useDebounced } from "@/components/contacts/hooks";
import { useAI } from "@/lib/ai";
import { sortTeams, TeamDot, useTeamsCtx } from "@/components/tickets/teams";
import { ViewIcon, viewName } from "@/components/tickets/ViewIcon";
import { useCollab, useMailAccounts } from "@/lib/collab/hooks";
import { settingsProductAvailable, useProducts } from "@/lib/products";
import { compose } from "@/lib/collab/compose";
import { accountView } from "@/lib/collab/accountView";
import { AccountDot } from "@/components/collab/bits";
import { WorkspaceBadge } from "@/components/workspaces/WorkspaceBadge";
import { useWorkspaces } from "@/lib/workspaces";
import { cleanSection } from "@/lib/viewSections";
import { useHref } from "@/lib/links";
import { openSelectedInNewTab } from "./paletteLink";
import { AiResults } from "./PaletteAiResults";
import { groupCls, HitItem, Item } from "./paletteItems";
import { MAIL_HIT, MailResults, SEE_ALL_MAIL } from "./PaletteMail";
import { usePaletteHighlight } from "./paletteHighlight";
import { asSource, useAppSearch, type AppHit } from "@/lib/appSearch";
import { useOpenHit } from "@/lib/appSearch/open";
import { useSettingsAccess } from "@/lib/settingsAccess";
import { api } from "@/lib/api/endpoints";
import { uiLanguage } from "@/i18n";

/** See all tickets: scored 0 so cmdk, which sorts a group's items by score, keeps it under the tickets it lists. */
const SEE_ALL = "see all tickets";
/**
 * cmdk's score, which orders the items in a group and the groups by their best item. The
 * conversations a search finds rank first on a mail page or with Tickets off, and below the
 * tickets elsewhere (GH#735).
 */
const scorer = (mailFirst: boolean) => (value: string, search: string, keywords?: string[]) => {
  if (value === SEE_ALL || value === SEE_ALL_MAIL) return 0;
  const s = defaultFilter(value, search, keywords);
  if (!value.startsWith(MAIL_HIT) || !s) return s;
  return mailFirst ? 1 : s * MAIL_BELOW;
};
/** Under a ticket that matches as well, still above what scores lower: hits in a word, not at its start. */
const MAIL_BELOW = 0.98;

/** Settings pages Go to lists by name. */
const GO_SETTINGS_PAGES = [
  ["/settings/profile", "titles.profile"],
  ["/settings/security", "titles.security"],
  ["/settings/notifications", "titles.notifications"],
  ["/settings/workspace", "command.workspaceSettings"],
  ["/settings/members", "titles.members"],
  ["/settings/teams", "titles.teams"],
  ["/settings/mailboxes", "titles.mailboxes"],
  ["/settings/mail-accounts", "titles.mailAccounts"],
  ["/settings/email-design", "titles.emailDesign"],
  ["/settings/tags", "titles.labels"],
  ["/settings/saved-replies", "titles.savedReplies"],
  ["/settings/views", "titles.views"],
  ["/settings/sla", "titles.slaPolicies"],
  ["/settings/automations", "titles.automations"],
  ["/settings/ai", "command.aiSettings"],
  ["/settings/ai/agent", "command.aiOverview"],
  ["/settings/ai/bots", "command.aiBots"],
  ["/settings/ai/behaviour", "command.aiBehaviour"],
  ["/settings/ai/knowledge", "command.aiKnowledge"],
  ["/settings/ai/tools", "command.aiTools"],
  ["/settings/ai/playground", "command.aiPlayground"],
  ["/settings/widget", "titles.chatWidget"],
  ["/settings/api-keys", "titles.apiKeys"],
  ["/settings/webhooks", "titles.webhooks"],
  ["/settings/audit-log", "titles.auditLog"],
  ["/settings/trash", "titles.trash"],
  ["/settings/import", "command.importHistory"],
] as const;
const GO_SETTINGS: ReadonlySet<string> = new Set(GO_SETTINGS_PAGES.map(([to]) => to));

export function CommandPalette() {
  const { t: tNav } = useTranslation("navigation");
  const open = useShell((s) => s.paletteOpen);
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query.trim());
  const navigate = useNavigate();
  // On the new ticket page, New ticket is what is already open.
  const onNewTicket = useRouterState({ select: (s) => s.location.pathname === NEW_TICKET_PATH });
  const { data: views } = useQuery(q.views());
  const teams = useTeamsCtx();
  const visibleTeams = sortTeams(teams.teams.filter(teams.canSeeTeam), teams.myTeams);
  const search = useQuery({ ...q.search(deferred), enabled: open && deferred.length > 1 });
  const pageCommands = usePageCommands((s) => s.commands);
  const workspaceId = useSession((s) => s.workspaceId);
  const meId = useSession((s) => s.user?.id);
  const entries = useSwitcherEntries();
  const { switchTo, addAccount } = useAccountActions();
  const { dark, setTheme } = useTheme();
  const ai = useAI();
  const { t } = useTranslation("ai");
  const { t: tKb } = useTranslation("kb");
  const { t: tShell } = useTranslation("shell");
  const [aiMode, setAiMode] = useState(false);
  const collab = useCollab();
  const { tickets: ticketsOn } = useProducts();
  const folders = useTicketFolders();
  const startChat = useStartChat();
  const { data: mailAccounts } = useMailAccounts();
  const { t: tCollab } = useTranslation("collab");
  // Mail the caller sees, searched as All mail searches (GH#735): with Collab on and an account to search.
  const mailOn = collab.enabled && !!mailAccounts?.length;
  const mailSearch = useQuery({ ...q.mailSearch(deferred), enabled: open && mailOn && deferred.length > 1 });
  const onMail = useRouterState({ select: (s) => s.location.pathname.startsWith("/mail") });
  const { t: tw } = useTranslation("workspaces");
  const several = useWorkspaces().several;
  const aiQuery = useDebounced(query.trim(), 300);
  const aiSearch = useQuery({ ...q.aiSearch(aiQuery), enabled: open && aiMode && ai.enabled && aiQuery.length > 1 });
  // The app's own search: settings and places like the sidebar, and the docs for Ask AI.
  const access = useSettingsAccess({ cloud: open });
  const assistant = ai.config?.assistant_name ?? "Ollie";
  const app = useAppSearch(aiMode ? aiQuery : deferred, {
    access,
    settings: open,
    // The docs index is the larger one: loaded for Ask AI's questions only.
    docs: open && aiMode,
    mode: aiMode ? "most" : "all",
    limit: aiMode ? 4 : 6,
    assistant,
  });
  const openHit = useOpenHit();
  const hitLink = (h: AppHit) => openHit(h, () => shell.palette(false));
  // Ollie's short answer from what the app's own search found (POST /v1/ai/app-help).
  const appHelp = useMutation({ mutationFn: api.ai.appHelp });
  const { reset: resetHelp } = appHelp;
  const root = useRef<HTMLDivElement>(null);
  // The highlighted item. Results arrive after the words that asked for them, when cmdk has
  // already picked its first item: a search's tickets after the settings hits, Ask AI's results.
  // The first item is highlighted again so Enter acts on it, until the arrow keys move it; in Ask
  // AI, only once none is highlighted.
  const [active, setActive] = useState("");
  const highlight = usePaletteHighlight(root, setActive);
  const helpStatus = appHelp.status;
  useEffect(() => {
    highlight.pickFirst(aiMode);
  }, [highlight, aiMode, aiQuery, aiSearch.data, deferred, search.data, mailSearch.data, ticketsOn, app.settings, app.docs, helpStatus]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setAiMode(false);
      resetHelp();
    }
  }, [open, resetHelp]);

  const { t: tWiki } = useTranslation("wiki");
  // The new page popup: in the wiki while the wiki is open, else in Pages (contracts/pages.md).
  const inWiki = useRouterState({ select: (st) => st.location.pathname.startsWith("/wiki") });
  const newPage = () => quickAdd.page(undefined, inWiki ? "wiki" : undefined);

  const go = (fn: () => void) => {
    shell.palette(false);
    fn();
  };
  // A page as a link: its href for the browser, and the navigation in place.
  const toHref = useHref();
  const link = (to: NavigateOptions) => ({ href: toHref(to), onSelect: () => go(() => void navigate(to)) });

  // The server leaves tickets out while Tickets is off; a result cached before that is not shown either.
  const results = search.data && !ticketsOn ? { ...search.data, tickets: [] } : search.data;
  const hits = results?.wiki_pages ?? [];
  // Pages' pages and the wiki's are two groups (contracts/pages.md).
  const pagesHits = hits.filter(inArea("pages"));
  const wikiPages = hits.filter(inArea("wiki"));
  const hasResults = !!results && (results.tickets.length + results.contacts.length + results.articles.length + hits.length > 0);
  // A search cached before Mail was turned off, or its last account left, is not shown.
  const mailHits = mailOn && deferred.length > 1 ? (mailSearch.data ?? []) : [];
  const mailFirst = onMail || !ticketsOn;
  const mailGroup = mailHits.length > 0 && <MailResults threads={mailHits} query={deferred} accounts={mailAccounts ?? []} link={link} />;
  // The placeholder names what the search finds.
  const placeholder = tNav(mailOn ? (ticketsOn ? "command.searchMail" : "command.searchMailNoTickets") : ticketsOn ? "command.search" : "command.searchNoTickets");
  const role = useRole();
  // Go to lists these pages already; the Settings group adds their sections and fields.
  const settingsHits = app.settings.filter((h) => !(h.kind === "setting" && h.entry.k === "p" && GO_SETTINGS.has(h.route)));
  const appResults = settingsHits.length > 0;

  return (
    <D.Root open={open} onOpenChange={(o) => shell.palette(o)}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-scrim/70 data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out" />
        <D.Content
          aria-modal="true"
          aria-describedby={undefined}
          className="fixed left-1/2 top-[14vh] z-50 w-[calc(100vw-32px)] max-w-[620px] -translate-x-1/2 overflow-hidden rounded-xl border border-line bg-raised shadow-float origin-top outline-none data-[state=open]:animate-palette-in data-[state=closed]:animate-palette-out motion-reduce:animate-none"
        >
          <D.Title className="sr-only">{tNav("command.menu")}</D.Title>
          <Command ref={root} loop shouldFilter={!aiMode} filter={scorer(mailFirst)} value={active} onValueChange={setActive} className="flex flex-col">
            <div className="relative flex h-12 items-center gap-2.5 border-b border-line px-4">
              {aiMode ? (
                <button
                  type="button"
                  onClick={() => setAiMode(false)}
                  aria-label={t("palette.exit")}
                  className={cn("inline-flex h-6 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-[12px] font-medium transition-opacity hover:opacity-80 animate-pop-in", tone[AI_TONE].chip)}
                >
                  <AiIcon className="size-3 text-current" />
                  {t("palette.mode")}
                </button>
              ) : (
                <Search className="size-4 shrink-0 text-fg-3" />
              )}
              <Command.Input
                autoFocus
                value={query}
                onValueChange={(v) => {
                  highlight.reset();
                  setQuery(v);
                }}
                onKeyDown={(e) => {
                  highlight.onKeyDown(e);
                  if (e.key === "Tab" && !e.shiftKey && ai.enabled) {
                    e.preventDefault();
                    setAiMode((m) => !m);
                  } else if (e.key === "Backspace" && aiMode && !query) {
                    e.preventDefault();
                    setAiMode(false);
                  } else {
                    // Ctrl/Cmd+Enter: the selected link in a new tab.
                    openSelectedInNewTab(e, root.current);
                  }
                }}
                placeholder={aiMode ? t("palette.placeholder") : placeholder}
                className="h-full flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-fg-4 focus-visible:shadow-none"
              />
              {!aiMode && (search.isFetching || mailSearch.isFetching) && <Spinner className="size-3.5 text-fg-4" />}
              {aiMode && aiSearch.isFetching && <WorkingBar className="top-auto -bottom-px" />}
              <Kbd>esc</Kbd>
            </div>
            <Command.List className="max-h-[min(420px,60vh)] overflow-y-auto p-1.5">
              {aiMode ? (
                <AiResults
                  query={aiQuery}
                  pending={query.trim() !== aiQuery || aiSearch.isFetching}
                  data={aiSearch.data}
                  error={!!aiSearch.error}
                  onExample={setQuery}
                  places={app.settings}
                  docs={app.docs}
                  hitLink={hitLink}
                  assistant={assistant}
                  answer={
                    appHelp.variables?.question === aiQuery
                      ? { pending: appHelp.isPending, text: appHelp.data?.answer, error: appHelp.isError }
                      : null
                  }
                  onAnswer={() =>
                    appHelp.mutate({ question: aiQuery, language: uiLanguage(), sources: [...app.settings.slice(0, 4), ...app.docs.slice(0, 4)].map(asSource) })
                  }
                  ticket={(id) => link({ to: "/inbox/$folder/{-$ticketId}", params: { folder: "open", ticketId: id } })}
                  contact={(id) => link({ to: "/contacts/{-$contactId}", params: { contactId: id } })}
                  article={(id) => link({ to: "/kb/articles/$articleId", params: { articleId: id }, search: { collection: undefined } })}
                />
              ) : (
              <>
              {!hasResults && !mailHits.length && !appResults && !(ai.enabled && query.trim().length > 2) && (
                <Command.Empty>
                  {deferred.length > 1 && (search.isFetching || mailSearch.isFetching) ? (
                    <p className="py-10 text-center text-[13px] text-fg-3">{tNav("command.searching")}</p>
                  ) : (
                    <EmptyState compact lit={2} title={tNav("command.noResults")} description={tNav("command.noResultsHelp")} />
                  )}
                </Command.Empty>
              )}

              {mailFirst && mailGroup}
              {hasResults && results.tickets.length > 0 && (
                <Command.Group heading={tNav("command.tickets")} forceMount className={groupCls}>
                  {results.tickets.map((t) => (
                    <Item
                      forceMount
                      key={t.id}
                      value={`ticket ${t.number} ${t.subject} ${t.contact?.name ?? ""} ${t.id}`}
                      icon={<StatusIcon status={t.status} />}
                      hint={<span className="mono inline-block text-right sm:min-w-[12ch]">{relShort(t.last_message_at)}</span>}
                      {...link({ to: "/inbox/$folder/{-$ticketId}", params: { folder: "open", ticketId: t.id } })}
                    >
                      <span className="mono shrink-0 text-xs text-fg-3">#{t.number}</span>
                      <span className="truncate" data-ph-mask>
                        {t.subject}
                      </span>
                      <FollowUpHint ticket={t} />
                      <Requester contact={t.contact} className="ml-auto" />
                    </Item>
                  ))}
                  {/* Every ticket the search finds, whatever its status, in a list that pages. */}
                  <Item
                    forceMount
                    value={SEE_ALL}
                    icon={<List />}
                    {...link({ to: "/inbox/$folder/{-$ticketId}", params: { folder: "all", ticketId: undefined }, search: { q: deferred } })}
                  >
                    <span className="truncate text-fg-2">{tNav("command.seeAll", { query: deferred })}</span>
                  </Item>
                </Command.Group>
              )}
              {!mailFirst && mailGroup}
              {hasResults && results.contacts.length > 0 && (
                <Command.Group heading={tNav("titles.contacts")} forceMount className={groupCls}>
                  {results.contacts.map((c) => (
                    <Item
                      forceMount
                      key={c.id}
                      value={`contact ${c.name} ${c.email ?? ""} ${c.id}`}
                      icon={<Avatar name={c.name || c.email || "?"} src={c.avatar_url} size="sm" />}
                      hint={c.company?.name}
                      {...link({ to: "/contacts/{-$contactId}", params: { contactId: c.id } })}
                    >
                      <span className="truncate" data-ph-mask>
                        {c.name}
                      </span>
                      <span className="truncate text-xs text-fg-3" data-ph-mask>
                        {c.email}
                      </span>
                    </Item>
                  ))}
                </Command.Group>
              )}
              {hasResults && results.articles.length > 0 && (
                <Command.Group heading={tNav("command.articles")} forceMount className={groupCls}>
                  {results.articles.map((a) => (
                    <Item
                      forceMount
                      key={a.id}
                      value={`article ${a.title} ${a.id}`}
                      icon={<FileText />}
                      hint={a.status === "draft" ? tKb("status.draft") : undefined}
                      {...link({ to: "/kb/articles/$articleId", params: { articleId: a.id }, search: { collection: undefined } })}
                    >
                      {a.title}
                    </Item>
                  ))}
                </Command.Group>
              )}

              {hasResults && pagesHits.length > 0 && (
                <Command.Group heading={tNav("command.pages")} forceMount className={groupCls}>
                  {pagesHits.map((p) => (
                    <Item
                      forceMount
                      key={p.id}
                      value={`page ${p.title} ${p.id}`}
                      icon={p.icon ? <span className="flex size-4 shrink-0 items-center justify-center text-[13px] leading-none">{p.icon}</span> : <NotebookText />}
                      hint={p.path.length ? p.path.map((x) => x.title || tWiki("untitled")).join(" / ") : undefined}
                      {...link(pageTo(p))}
                    >
                      {p.title || tWiki("untitled")}
                    </Item>
                  ))}
                </Command.Group>
              )}

              {hasResults && wikiPages.length > 0 && (
                <Command.Group heading={tNav("command.wikiPages")} forceMount className={groupCls}>
                  {wikiPages.map((p) => (
                    <Item
                      forceMount
                      key={p.id}
                      value={`wiki page ${p.title} ${p.id}`}
                      icon={p.icon ? <span className="flex size-4 shrink-0 items-center justify-center text-[13px] leading-none">{p.icon}</span> : <NotebookText />}
                      hint={p.path.length ? p.path.map((x) => x.title || tWiki("untitled")).join(" / ") : undefined}
                      {...link(pageTo(p))}
                    >
                      {p.title || tWiki("untitled")}
                    </Item>
                  ))}
                </Command.Group>
              )}

              {settingsHits.length > 0 && (
                <Command.Group heading={tNav("titles.settings")} forceMount className={groupCls}>
                  {settingsHits.map((h) => (
                    <HitItem key={h.id} hit={h} query={deferred} {...hitLink(h)} />
                  ))}
                </Command.Group>
              )}

              {/* After what the search found, so Enter opens the top result; Tab asks at any time. */}
              {ai.enabled && query.trim().length > 2 && (
                <Command.Group forceMount className={groupCls}>
                  <Item forceMount value={`ask ai ${query}`} icon={<AiIcon className="text-fg-3" />} hint={<Kbd>tab</Kbd>} onSelect={() => setAiMode(true)}>
                    <span className="truncate">{t("palette.ask_item", { query: query.trim() })}</span>
                  </Item>
                </Command.Group>
              )}

              {pageCommands.length > 0 && (
                <Command.Group heading={tNav("command.thisTicket")} className={groupCls}>
                  {pageCommands.map((c) => (
                    <Item key={c.id} value={`${c.label} ${c.id}`} keywords={c.keywords} icon={c.icon} hint={c.shortcut && <Kbd>{c.shortcut}</Kbd>} onSelect={() => go(c.run)}>
                      {c.label}
                    </Item>
                  ))}
                </Command.Group>
              )}

              <Command.Group heading={tNav("command.goTo")} className={groupCls}>
                {ticketsOn && [...folders, allFolder].map((f) => (
                  <Item
                    key={f.id}
                    value={`go inbox ${f.id}`}
                    keywords={[tNav(f.labelKey)]}
                    icon={f.id === "unassigned" ? <CircleDashed /> : f.id === "mine" ? <User /> : f.id === "all" ? <Layers /> : <Inbox />}
                    {...link({ to: "/inbox/$folder/{-$ticketId}", params: { folder: f.id, ticketId: undefined } })}
                  >
                    {tNav(f.labelKey)}
                  </Item>
                ))}
                {collab.enabled && (
                  <Item
                    value="go mail inbox email" keywords={[tCollab("palette.goMail")]}
                    icon={<Mail />}
                    {...link({ to: "/mail/$box/{-$threadId}", params: { box: "inbox", threadId: undefined }, search: {} })}
                  >
                    {tCollab("palette.goMail")}
                  </Item>
                )}
                {collab.enabled &&
                  mailAccounts?.map((a) => (
                    <Item
                      key={`mail-${a.id}`}
                      value={`go mail account ${a.name} ${a.email}`}
                      icon={<span className="flex size-4 shrink-0 items-center justify-center"><AccountDot color={a.color} /></span>}
                      hint={tCollab("palette.account")}
                      // Inbox or Unread, whichever was used last for the account (GH#523).
                      {...link({ to: "/mail/$box/{-$threadId}", params: { box: accountView(a.id), threadId: undefined }, search: { account: a.id } })}
                    >
                      {a.name || a.email}
                    </Item>
                  ))}
                {teams.myTeams.size > 1 && (
                  <Item
                    value="go team my teams" keywords={[tShell("nav.myTeams")]}
                    icon={<Users />}
                    hint={tShell("nav.teamHint")}
                    {...link({ to: "/teams/$teamId/{-$ticketId}", params: { teamId: "mine", ticketId: undefined } })}
                  >
                    {tShell("nav.myTeams")}
                  </Item>
                )}
                {visibleTeams.map((x) => (
                  <Item
                    key={`team-${x.id}`}
                    value={`go team ${x.name} ${x.id}`}
                    icon={<span className="flex size-4 shrink-0 items-center justify-center"><TeamDot team={x} /></span>}
                    hint={tShell("nav.teamHint")}
                    {...link({ to: "/teams/$teamId/{-$ticketId}", params: { teamId: x.id, ticketId: undefined } })}
                  >
                    {x.name}
                  </Item>
                ))}
                {views?.map((v) => (
                  <Item
                    key={v.id}
                    // Its section finds it too, and reads beside it.
                    value={`go view ${v.name} ${cleanSection(v.section)}`}
                    icon={<ViewIcon icon={v.icon} size={16} />}
                    hint={cleanSection(v.section) || tNav("titles.view")}
                    {...link({ to: "/views/$viewId/{-$ticketId}", params: { viewId: v.id, ticketId: undefined } })}
                  >
                    {viewName(v)}
                  </Item>
                ))}
                <Item value="go contacts" keywords={[tNav("titles.contacts")]} icon={<Users />} {...link({ to: "/contacts/{-$contactId}", params: { contactId: undefined } })}>
                  {tNav("titles.contacts")}
                </Item>
                <Item value="go companies" keywords={[tNav("titles.companies")]} icon={<Building2 />} {...link({ to: "/companies/{-$companyId}", params: { companyId: undefined } })}>
                  {tNav("titles.companies")}
                </Item>
                <Item value="go knowledge base kb articles" keywords={[tNav("titles.knowledgeBase")]} icon={<BookOpen />} {...link({ to: "/kb" })}>
                  {tNav("titles.knowledgeBase")}
                </Item>
                <Item value="go changelog product updates release notes" keywords={[tNav("titles.changelog")]} icon={<Newspaper />} {...link({ to: "/kb/changelog" })}>
                  {tNav("titles.changelog")}
                </Item>
                <Item value="go wiki internal docs runbooks policies" keywords={[tNav("titles.wiki")]} icon={<NotebookText />} hint={<ShortcutKeys id="go.wiki" />} {...link({ to: "/wiki" })}>
                  {tNav("titles.wiki")}
                </Item>
                {ticketsOn && <Item value="go reports analytics" keywords={[tNav("titles.reports")]} icon={<BarChart3 />} {...link({ to: "/reports" })}>
                  {tNav("titles.reports")}
                </Item>}
                {GO_SETTINGS_PAGES.filter(([to]) => settingsProductAvailable(to, { tickets: ticketsOn, mail: collab.enabled }) && (collab.enabled || to !== "/settings/mail-accounts")).map(([to, labelKey]) => (
                  <Item key={to} value={`settings ${to}`} keywords={[tNav(labelKey)]} icon={<Settings />} hint={tNav("titles.settings")} {...link({ to })}>
                    {tNav(labelKey)}
                  </Item>
                ))}
              </Command.Group>

              <Command.Group heading={tNav("command.actions")} className={groupCls}>
                {ticketsOn && !onNewTicket && (
                  <Item value="new ticket compose create" keywords={[tNav("command.newTicket")]} icon={<SquarePen />} hint={<ShortcutKeys id="global.new" />} onSelect={() => go(() => shell.newTicket())}>
                    {tNav("command.newTicket")}
                  </Item>
                )}
                {ticketsOn && !onNewTicket && atLeast(role, "agent") && (
                  <Item value="new ticket full page compose create" keywords={[tNav("command.newTicketPage")]} icon={<SquarePen />} {...link({ to: NEW_TICKET_PATH })}>
                    {tNav("command.newTicketPage")}
                  </Item>
                )}
                {ticketsOn && !onNewTicket && atLeast(role, "agent") && (
                  <Item value="start chat message visitor widget" keywords={[tNav("command.startChat")]} icon={<MessageCircle />} onSelect={() => go(() => startChat())}>
                    {tNav("command.startChat")}
                  </Item>
                )}
                {atLeast(role, "agent") && (
                  <Item value="new page doc database canvas create write wiki" keywords={[tNav("command.newPage")]} icon={<FilePlus2 />} onSelect={() => go(newPage)}>
                    {tNav("command.newPage")}
                  </Item>
                )}
                {collab.enabled && !!mailAccounts?.length && (
                  <Item value="compose email new mail message write" keywords={[tCollab("palette.compose")]} icon={<Mail />} onSelect={() => go(() => compose.open())}>
                    {tCollab("palette.compose")}
                  </Item>
                )}
                <Item value="toggle theme dark light mode" keywords={[tNav(dark ? "command.switchLight" : "command.switchDark")]} icon={dark ? <Sun /> : <Moon />} onSelect={() => go(() => setTheme(dark ? "light" : "dark"))}>
                  {tNav(dark ? "command.switchLight" : "command.switchDark")}
                </Item>
                <Item value="keyboard shortcuts help" keywords={[tNav("command.shortcuts")]} icon={<Keyboard />} hint={<ShortcutKeys id="global.help" />} onSelect={() => go(() => shell.shortcuts())}>
                  {tNav("command.shortcuts")}
                </Item>
                {desktop && (
                  <Item value="switch server instance cloud self-hosted" keywords={[tShell("desktop.switchServer")]} icon={<Server />} onSelect={() => go(() => desktop?.switchServer())}>
                    {tShell("desktop.switchServer")}
                  </Item>
                )}
                {entries
                  .filter(({ account, membership: m }) => account.user.id !== meId || m.workspace.id !== workspaceId)
                  .map(({ account, membership: m }) => {
                    const other = account.user.id !== meId;
                    return (
                      <Item
                        key={`${account.user.id}:${m.workspace.id}`}
                        value={`switch workspace ${m.workspace.name}${other ? ` account ${account.user.email}` : ""}`}
                        icon={other ? <ArrowRight /> : <WorkspaceBadge name={m.workspace.name} logo={m.workspace.avatar_url} size="sm" decorative />}
                        onSelect={() => go(() => void switchTo(account.user.id, m.workspace.id))}
                      >
                        {other ? tShell("accounts.paletteSwitch", { workspace: m.workspace.name, email: account.user.email }) : tNav("command.switchWorkspace", { workspace: m.workspace.name })}
                      </Item>
                    );
                  })}
                {several && (
                  <>
                    <Item value="everywhere assigned to me all workspaces" icon={<User />} {...link({ to: "/everywhere/$list", params: { list: "mine" } })}>
                      {tw("everywhere.mineTitle")}
                    </Item>
                    <Item value="everywhere all mail all workspaces" icon={<Mail />} {...link({ to: "/everywhere/$list", params: { list: "mail" } })}>
                      {tw("everywhere.mailTitle")}
                    </Item>
                    <Item value="arrange workspaces order hide switcher" icon={<Layers />} {...link({ to: "/settings/workspaces" })}>
                      {tw("customize.arrange")}
                    </Item>
                  </>
                )}
                                <Item value="add account sign in another switch account" keywords={[tShell("accounts.paletteAdd")]} icon={<UserPlus />} onSelect={() => go(addAccount)}>
                  {tShell("accounts.paletteAdd")}
                </Item>
              </Command.Group>
              <ShortcutCommands item={Item} groupCls={groupCls} go={go} />
              {ai.enabled && (
                <Command.Group heading={t("palette.ask")} className={groupCls}>
                  <Item value="ask ai semantic search meaning" keywords={[t("palette.ask_hint")]} icon={<AiIcon />} hint={<Kbd>tab</Kbd>} onSelect={() => setAiMode(true)}>
                    {t("palette.ask_hint")}
                  </Item>
                </Command.Group>
              )}
              </>
              )}
            </Command.List>
            <div className="flex h-9 items-center gap-4 border-t border-line px-4 text-[11.5px] text-fg-4">
              <span className="flex items-center gap-1.5">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> {tNav("command.move")}
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>enter</Kbd> {tNav("command.open")}
              </span>
              <span className="hidden items-center gap-1.5 sm:flex">
                <Kbd>mod enter</Kbd> {tNav("command.newTab")}
              </span>
              {ai.enabled && (
                <span className="ml-auto flex items-center gap-1.5">
                  <Kbd>tab</Kbd> {aiMode ? t("palette.exit") : t("palette.ask")}
                </span>
              )}
            </div>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
