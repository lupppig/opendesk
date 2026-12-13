// Everything the widget does that isn't drawing: the session, conversations,
// sending (optimistic, with retry), the agent's live replies, actions,
// ratings, and applying realtime events.

import { WidgetApi, WidgetError, type Fetcher } from "./api";
import { isAiAnswer, keyBot } from "./ai";
import { pageUrl, readBotRef, resolveConfig } from "./config";
import { current, t } from "./i18n";
import { dropLive, liveMessage, reduceLive } from "./live";
import { plainText } from "./markdown";
import { Live, type SocketFactory } from "./realtime";
import { chime } from "./sound";
import { load, save } from "./storage";
import { Store } from "./store";
import type { AIAction, Attachment, Envelope, LiveEvent, Message, Rating, SessionIdentity, TicketFields, UiMessage, WidgetConfig } from "./types";

export type Env = {
  base: string;
  key: string;
  fetcher: Fetcher;
  socketFactory: SocketFactory;
  /** Keep the visitor token across reloads (off for the dashboard preview). */
  persist?: boolean;
  store?: Store;
};
/** What `opendesk("on", name, callback)` hands its callback, by event. */
export type EventPayloads = {
  /** A reply from the team or the bot. */
  message: { conversation_id: string; body: string; from: string };
  open: void;
  close: void;
  /** A chat the visitor started. */
  conversation: { conversation_id: string };
};
export type EventName = keyof EventPayloads;
type Listener = (payload?: unknown) => void;

export const NEW = "__new";
const TYPING_MS = 5000;
/** A reply still writing with no event for this long lost its end (a dropped connection). */
const LIVE_IDLE_MS = 30_000;
/** An ended reply waits this long for its message before the thread is fetched again. */
const LIVE_DONE_MS = 10_000;
const FADE_MS = 200;

let localSeq = 0;

export class Controller {
  readonly api: WidgetApi;
  readonly store: Store;
  private live: Live | null = null;
  private identity: SessionIdentity = {};
  /** The email form took an address before the session had a contact: verify it once the first message made one. */
  private verifyWhenContact = false;
  /** The host page's ticket fields (`opendesk("ticket")`), sent with each chat the visitor starts and each message they send. */
  private ticketFields: TicketFields = {};
  private listeners: Record<EventName, Set<Listener>> = { message: new Set(), open: new Set(), close: new Set(), conversation: new Set() };
  private typingTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private storageKey: string;
  /** The preview the visitor closed, by message id: it does not come back. */
  private teaserKey: string;
  private persist: boolean;
  /** Called with screen-reader text: once per completed reply, never per streamed chunk. */
  announce: (text: string) => void = () => {};

  constructor(private env: Env) {
    this.api = new WidgetApi(env.base, env.key, env.fetcher);
    this.store = env.store ?? new Store();
    this.persist = env.persist !== false;
    this.storageKey = `od_widget_${env.key}`;
    this.teaserKey = `od_teaser_${env.key}`;
    this.api.visitorToken = this.persist ? load(this.storageKey) : null;
  }

  private get s() {
    return this.store.get();
  }
  private set(patch: Parameters<Store["set"]>[0]) {
    this.store.set(patch);
  }
  private remember(token: string | null) {
    if (this.persist) save(this.storageKey, token);
  }

  on(name: EventName, cb: Listener) {
    this.listeners[name]?.add(cb);
  }

  private emit<N extends EventName>(name: N, payload?: EventPayloads[N]) {
    this.listeners[name].forEach((cb) => {
      try {
        cb(payload);
      } catch {
        /* a host callback must not break the widget */
      }
    });
  }

  /** Load the config (or use the given one) and start a session. */
  async boot(config?: WidgetConfig) {
    try {
      this.setConfig(config ?? (await this.api.config()));
      await this.startSession();
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : t("unavailable") });
    } finally {
      this.set({ booting: false });
    }
  }

  setConfig(raw: Partial<WidgetConfig>) {
    this.set({ config: resolveConfig(raw) });
  }

  private async session() {
    try {
      return await this.api.session(this.identity);
    } catch (e) {
      // A stale or revoked visitor token: start over as a new visitor.
      if (e instanceof WidgetError && (e.status === 401 || e.status === 403 || e.status === 404) && this.api.visitorToken) {
        this.api.visitorToken = null;
        this.remember(null);
        return this.api.session(this.identity);
      }
      throw e;
    }
  }

  async startSession() {
    const s = await this.session();
    this.remember(s.visitor_token);
    this.set({ session: s, error: null });
    // Replies that came while the visitor was away: a count on the launcher and the newest one previewed.
    if (!this.s.open && !this.s.preview) {
      const latest = s.unread_latest ?? null;
      this.set({ unread: s.unread ?? 0, teaser: latest && (!this.persist || load(this.teaserKey) !== latest.id) ? latest : null });
    }
    this.live?.stop();
    // No contact yet (the visitor has not written), so no socket, whose topic is the
    // contact's, and no conversations.
    const contact = s.contact;
    if (!contact) {
      this.live = null;
      this.set({ conversations: [] });
      return;
    }
    this.live = new Live(
      this.env.socketFactory,
      // Already the widget endpoint (…/socket/widget); used exactly as returned.
      s.gateway_url,
      s.ws_token,
      contact.id,
      async () => {
        const fresh = await this.session();
        this.set({ session: fresh });
        return fresh.ws_token;
      },
      {
        onEvent: (e) => this.onEvent(e),
        onTyping: (p) => this.onTyping(p.ticket_id, p.user?.name ?? t("support")),
        onLive: (e) => this.onLive(e),
        onReconnect: () => void this.catchUp(),
        sendTyping: (id) => this.api.typing(id),
      },
    );
    this.live.start();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweep(), 4000);
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisible);
    }
    await this.loadConversations();
  }

  async identify(identity: SessionIdentity) {
    this.identity = { ...this.identity, ...identity };
    if (this.s.booting) return; // boot picks it up
    try {
      await this.startSession();
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : t("unavailable") });
    }
  }

  /**
   * `opendesk("ticket", { fields })`: the page's context for the visitor's chats, merged with
   * what it set before (null clears a field). A chat the visitor starts carries it from the
   * start, and each message they send brings their ticket up to date, so the ticket shows the
   * page as it was when they last wrote. Only keys starting with `widget_` are set; the console
   * says what is skipped here, and the server skips a field the workspace does not have.
   */
  ticket(arg: unknown) {
    const fields = arg && typeof arg === "object" ? (arg as { fields?: unknown }).fields : undefined;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      warn(`opendesk("ticket") takes { fields: { widget_order: "A-123" } }`);
      return;
    }
    const next = { ...this.ticketFields };
    for (const [k, v] of Object.entries(fields)) {
      if (!k.startsWith(FIELD_PREFIX)) warn(`ticket field "${k}" is skipped: only fields whose key starts with ${FIELD_PREFIX} are set from the page`);
      else if (!isFieldValue(v)) warn(`ticket field "${k}" is skipped: a value is a string, number, boolean, list of strings or null`);
      else if (!(k in next) && Object.keys(next).length >= MAX_FIELDS) warn(`ticket field "${k}" is skipped: a chat takes at most ${MAX_FIELDS} fields`);
      else next[k] = v;
    }
    this.ticketFields = next;
  }

  private pageFields(): TicketFields | undefined {
    return this.s.preview || !Object.keys(this.ticketFields).length ? undefined : this.ticketFields;
  }

  /** After a dropped connection, fetch what arrived while we were away. */
  private async catchUp() {
    await this.loadConversations();
    const id = this.s.active;
    if (id) await this.refresh(id);
  }

  async loadConversations() {
    try {
      const list = await this.api.conversations();
      list.sort((a, b) => Date.parse(b.last_message_at) - Date.parse(a.last_message_at));
      this.set({ conversations: list });
    } catch {
      this.set((s) => ({ conversations: s.conversations ?? [] }));
    }
  }

  open() {
    if (this.s.open) return;
    this.set({ open: true, unread: 0, teaser: null });
    this.emit("open");
    if (this.s.view === "thread" && this.s.active) this.markSeen(this.s.active);
  }
  close() {
    if (!this.s.open) return;
    this.set({ open: false });
    this.emit("close");
  }
  toggle() {
    if (this.s.open) this.close();
    else this.open();
  }

  /** The preview above the launcher: open its conversation. */
  openTeaser() {
    const m = this.s.teaser;
    if (!m) return;
    this.open();
    void this.openConversation(m.ticket_id);
  }

  /** Close the preview; that message is not previewed again. */
  dismissTeaser() {
    const m = this.s.teaser;
    if (!m) return;
    if (this.persist) save(this.teaserKey, m.id);
    this.set({ teaser: null });
  }

  /** Who a reply is from, as the visitor sees it. */
  senderName(m: Message) {
    const s = this.s;
    const ai = isAiAnswer(m);
    return m.author.user?.name ?? (ai ? readBotRef(m.author.bot)?.name || s.config?.bot?.name || t("ai") : keyBot(m)?.name || s.config?.workspace_name || t("support"));
  }

  home() {
    this.set({ view: "home", active: null });
    void this.loadConversations();
  }

  /** A new conversation; with `topic`, already about one of config.topics (the home screen's topic list). */
  newConversation(topic: string | null = null) {
    this.set((s) => ({ view: "thread", active: null, topic, queued: null, messages: { ...s.messages, [NEW]: s.messages[NEW] ?? [] } }));
  }

  /** A suggestion chip: start a conversation with that text, once the email and topic steps are done. */
  async startWith(text: string) {
    this.newConversation();
    this.set({ queued: text });
    await this.flushQueued();
  }

  /** The widget has topics and the new conversation has none yet: ask before the first message. */
  needsTopic(): boolean {
    const { config, active, topic } = this.s;
    return !active && !topic && !!config?.topics?.length;
  }

  /** Pick the new conversation's topic (null asks again); a waiting suggestion goes out with it. */
  async pickTopic(id: string | null) {
    if (this.s.active) return;
    this.set({ topic: id });
    await this.flushQueued();
  }

  private async flushQueued() {
    const text = this.s.queued;
    if (!text || this.needsEmail() || this.needsTopic()) return;
    this.set({ queued: null });
    await this.send(text, []);
  }

  async openConversation(id: string) {
    this.set({ view: "thread", active: id });
    await this.refresh(id);
  }

  private async refresh(id: string) {
    try {
      const msgs = await this.api.messages(id);
      this.applyMessages(id, msgs, true);
    } catch {
      this.set((s) => ({ messages: { ...s.messages, [id]: s.messages[id] ?? [] } }));
      return;
    }
    this.markSeen(id);
  }

  /**
   * The visitor has the conversation in front of them: the widget is open on it and the page
   * is showing. Only then is it marked seen, so the API neither emails its replies nor counts
   * them unread. A fetch alone never reads it: the widget fetches while closed too.
   */
  private markSeen(id: string) {
    const s = this.s;
    if (!s.open || s.view !== "thread" || s.active !== id || s.preview) return;
    if (typeof document === "undefined" || document.hidden) return;
    if (s.conversations?.some((c) => c.id === id && c.unread)) {
      this.set((st) => ({ conversations: st.conversations?.map((c) => (c.id === id ? { ...c, unread: 0 } : c)) ?? null }));
    }
    void this.api.seen(id).catch(() => {});
  }

  /** The page came back into view with a conversation open: the visitor sees it now. */
  private onVisible = () => {
    if (typeof document !== "undefined" && !document.hidden && this.s.active) this.markSeen(this.s.active);
  };

  /** Merge server messages into a thread and let them replace any live preview. */
  private applyMessages(tid: string, msgs: Message[], create: boolean) {
    this.set((s) => {
      let live = s.live;
      let swapped = s.swapped;
      for (const m of msgs) {
        const r = liveMessage(live, m);
        live = r.state;
        if (r.replaced) swapped = { ...swapped, [m.id]: true };
      }
      const patch: Partial<typeof s> = { live, swapped };
      if (s.messages[tid] || create) patch.messages = { ...s.messages, [tid]: mergeServer(s.messages[tid] ?? [], msgs) };
      // The server caught up with optimistic ratings and action decisions.
      let ratings = s.ratings;
      let actions = s.actions;
      for (const m of msgs) {
        if (m.id in ratings && (m.ai_rating ?? null) === ratings[m.id]) {
          ratings = { ...ratings };
          delete ratings[m.id];
        }
        const a = m.ai_action;
        if (a && a.status !== "pending" && actions[a.id]) {
          actions = { ...actions };
          delete actions[a.id];
        }
      }
      patch.ratings = ratings;
      patch.actions = actions;
      return patch;
    });
  }

  /** "Talk to a person": hand the conversation from the AI agent to the team. */
  async handoff(id: string) {
    if (this.s.handoff[id] === "pending" || this.s.handoff[id] === "done") return;
    this.set((s) => ({ handoff: { ...s.handoff, [id]: "pending" } }));
    try {
      await this.api.handoff(id);
      this.markHandedOff(id);
      this.announce(t("handoffDone"));
    } catch {
      this.set((s) => ({ handoff: { ...s.handoff, [id]: "failed" } }));
    }
  }

  private markHandedOff(id: string) {
    this.set((s) => {
      const awaiting = { ...s.awaiting };
      delete awaiting[id];
      return {
        handoff: { ...s.handoff, [id]: "done" },
        awaiting,
        conversations: (s.conversations ?? []).map((c) => (c.id === id ? { ...c, ai_handoff: true } : c)),
      };
    });
  }

  /** Confirm or decline an action card. Optimistic; `message.updated` brings the final status. */
  async decide(convId: string, action: AIAction, decision: "confirm" | "decline") {
    const cur = this.s.actions[action.id];
    if (cur?.busy || cur?.status) return;
    this.set((s) => ({ actions: { ...s.actions, [action.id]: { busy: decision } } }));
    try {
      await this.api.decide(convId, action.id, decision);
      this.set((s) => ({
        actions: { ...s.actions, [action.id]: { status: decision === "confirm" ? "confirmed" : "declined" } },
        // The agent continues with a new reply either way.
        awaiting: { ...s.awaiting, [convId]: Date.now() },
      }));
    } catch (e) {
      if (e instanceof WidgetError && e.status === 409) {
        // No longer pending (expired, or decided elsewhere): show what the server says.
        this.set((s) => {
          const actions = { ...s.actions };
          delete actions[action.id];
          return { actions };
        });
        void this.refresh(convId);
      } else this.set((s) => ({ actions: { ...s.actions, [action.id]: { error: true } } }));
    }
  }

  /** Rate an agent reply; the same rating again clears it. */
  async rate(convId: string, m: Message, rating: Rating) {
    const was = m.id in this.s.ratings ? this.s.ratings[m.id] : (m.ai_rating ?? null);
    const next = was === rating ? null : rating;
    this.set((s) => ({ ratings: { ...s.ratings, [m.id]: next } }));
    try {
      await this.api.rate(convId, m.id, next);
    } catch {
      this.set((s) => {
        if (s.ratings[m.id] !== next) return {};
        const ratings = { ...s.ratings };
        delete ratings[m.id];
        return { ratings };
      });
    }
  }

  async captureEmail(name: string, email: string) {
    this.identity = { ...this.identity, name: name || undefined, email };
    const s = await this.session();
    this.remember(s.visitor_token);
    this.set({ session: s });
    // The address the form took proves nothing yet: a link emailed to it verifies it. The chat
    // goes on meanwhile, so the queued message does not wait for the email. A session without a
    // contact has nothing to verify until the first message makes it (joinAsContact asks then).
    this.verifyWhenContact = !s.contact;
    if (s.contact) void this.requestVerification(false);
    await this.flushQueued();
  }

  /**
   * Email the visitor a link to verify their address (contracts/api.md "Contact verification").
   * The API sends one while none still works, so asking again never sends a duplicate;
   * `resend` asks for another, within its limits.
   */
  async requestVerification(resend: boolean) {
    const { session, verify, preview } = this.s;
    if (preview || verify.busy || session?.verification?.status !== "unverified") return;
    this.set((s) => ({ verify: { ...s.verify, busy: true, note: null } }));
    try {
      const v = await this.api.verification(resend, current());
      this.set((s) => ({
        session: s.session ? { ...s.session, verification: v } : s.session,
        verify: { ...s.verify, busy: false, note: resend && v.status === "unverified" ? "resent" : null },
      }));
      if (resend && v.status === "unverified") this.announce(t("verifyResent"));
    } catch (e) {
      const wait = e instanceof WidgetError && e.status === 429;
      this.set((s) => ({ verify: { ...s.verify, busy: false, note: wait ? "wait" : "failed" } }));
    }
  }

  /** The visitor closed the verification notice: it stays closed until the page reloads. */
  closeVerifyNotice() {
    this.set((s) => ({ verify: { ...s.verify, closed: true } }));
  }

  /**
   * contact.verified: the visitor opened their link, here or on another device. `merged`: the
   * address was another contact's, so their contact merged into that one and their session
   * ended with it (the browser that typed the address never reads that contact's conversations).
   * The widget starts over as a new visitor and says where the chat went.
   */
  private async onVerified(contactId: unknown, status: unknown, merged: boolean) {
    const s = this.s.session;
    if (!s?.contact || contactId !== s.contact.id || status !== "verified") return;
    if (merged) {
      const email = s.verification?.email ?? s.contact.email ?? "";
      this.identity = { ...this.identity, email: undefined, name: undefined };
      this.api.visitorToken = null;
      this.remember(null);
      this.set((st) => ({
        view: "home",
        active: null,
        topic: null,
        queued: null,
        conversations: [],
        messages: {},
        verify: { ...st.verify, busy: false, note: null, verifiedNow: false, closed: false, merged: email },
      }));
      this.announce(`${t("verifiedNow")}. ${t("verifiedMerged", { email })}`);
      try {
        await this.startSession();
      } catch (e) {
        this.set({ error: e instanceof Error ? e.message : t("unavailable") });
      }
      return;
    }
    const was = s.verification?.status;
    this.set((st) => ({
      session: st.session ? { ...st.session, verification: { status: "verified", email: null, sent_at: null, resend_at: null } } : st.session,
      verify: { ...st.verify, busy: false, note: null, verifiedNow: was === "unverified" || st.verify.verifiedNow },
    }));
    if (was === "unverified") this.announce(t("verifiedNow"));
  }

  needsEmail(): boolean {
    const { config, session } = this.s;
    return !!config?.require_email && !!session && !(session.email_collected ?? !!session.contact?.email);
  }

  typing() {
    const { active } = this.s;
    if (active) this.live?.typing(active);
  }

  async send(text: string, files: File[]) {
    const body = text.trim();
    if (!body && !files.length) return;
    const { active, session } = this.s;
    const key = active ?? NEW;
    const local: UiMessage = {
      id: `local-${++localSeq}`,
      ticket_id: key,
      kind: "reply",
      direction: "inbound",
      author: { type: "contact", user: null, contact: session?.contact ?? null },
      body_html: "",
      body_text: body,
      attachments: files.map((f, i) => ({
        id: `local-file-${localSeq}-${i}`,
        filename: f.name,
        content_type: f.type,
        size_bytes: f.size,
        inline: false,
        url: f.type.startsWith("image/") || f.type.startsWith("audio/") ? URL.createObjectURL(f) : "",
      })),
      created_at: new Date().toISOString(),
      local: "pending",
      localFiles: files,
    };
    this.set((s) => ({ messages: { ...s.messages, [key]: [...(s.messages[key] ?? []), local] } }));
    await this.deliver(key, local);
  }

  async retry(key: string, localId: string) {
    const m = this.s.messages[key]?.find((x) => x.id === localId);
    if (!m) return;
    this.patchLocal(key, localId, { local: "pending" });
    await this.deliver(key, m);
  }

  private patchLocal(key: string, id: string, patch: Partial<UiMessage>) {
    this.set((s) => ({ messages: { ...s.messages, [key]: (s.messages[key] ?? []).map((m) => (m.id === id ? { ...m, ...patch } : m)) } }));
  }

  private async deliver(key: string, local: UiMessage) {
    // A sent message ends the typing burst: the next keystroke signals again.
    this.live?.typingDone();
    const page = this.s.preview ? undefined : pageUrl();
    try {
      const uploaded: Attachment[] = [];
      for (const f of local.localFiles ?? []) uploaded.push(await this.api.upload(f));
      const ids = uploaded.map((a) => a.id);
      if (key === NEW) {
        const { conversation, message } = await this.api.start(local.body_text, ids.length ? ids : undefined, page, this.s.topic ?? undefined, this.pageFields());
        this.set((s) => {
          const rest = { ...s.messages };
          delete rest[NEW];
          const thread = message ? [message] : [];
          return {
            active: s.active === null && s.view === "thread" ? conversation.id : s.active,
            messages: { ...rest, [conversation.id]: mergeServer(s.messages[conversation.id] ?? [], thread) },
            conversations: [conversation, ...(s.conversations ?? []).filter((c) => c.id !== conversation.id)],
            awaiting: { ...s.awaiting, [conversation.id]: Date.now() },
          };
        });
        if (!message) void this.openConversation(conversation.id);
        this.emit("conversation", { conversation_id: conversation.id });
        // The first message made the contact; the session now names it, with the socket
        // the replies stream on.
        if (!this.s.session?.contact && !this.s.preview) await this.joinAsContact(conversation.id);
      } else {
        const msg = await this.api.send(key, local.body_text, ids.length ? ids : undefined, page, this.pageFields());
        this.set((s) => ({
          messages: { ...s.messages, [key]: upsert((s.messages[key] ?? []).filter((m) => m.id !== local.id), msg) },
          awaiting: { ...s.awaiting, [key]: Date.now() },
        }));
        this.touchConversation(key, msg);
      }
    } catch {
      this.patchLocal(key, local.id, { local: "failed" });
    }
  }

  /** The session again once it has a contact: its socket, then what was posted before it joined. */
  private async joinAsContact(conversationId: string) {
    try {
      await this.startSession();
      if (this.verifyWhenContact && this.s.session?.contact) {
        this.verifyWhenContact = false;
        void this.requestVerification(false);
      }
      await this.refresh(conversationId);
    } catch {
      /* the next page load or reconnect catches up */
    }
  }

  private touchConversation(id: string, m: Message) {
    this.set((s) => {
      const list = s.conversations ?? [];
      const c = list.find((x) => x.id === id);
      if (!c) return {};
      const next = { ...c, last_message_at: m.created_at, last_message_preview: m.body_text.slice(0, 140) };
      return { conversations: [next, ...list.filter((x) => x.id !== id)] };
    });
  }

  private onTyping(ticketId: string, name: string) {
    this.set((s) => ({ typing: { ...s.typing, [ticketId]: name } }));
    clearTimeout(this.typingTimers[ticketId]);
    this.typingTimers[ticketId] = setTimeout(() => this.clearTyping(ticketId), TYPING_MS);
  }

  private clearTyping(ticketId: string) {
    clearTimeout(this.typingTimers[ticketId]);
    this.set((s) => {
      if (!(ticketId in s.typing)) return {};
      const next = { ...s.typing };
      delete next[ticketId];
      return { typing: next };
    });
  }

  private clearAwaiting(tid: string) {
    this.set((s) => {
      if (!(tid in s.awaiting)) return {};
      const next = { ...s.awaiting };
      delete next[tid];
      return { awaiting: next };
    });
  }

  /** A `"live"` push: the agent's reply as it is generated. */
  onLive(e: LiveEvent) {
    const before = this.s.live;
    const tid = e.data?.ticket_id;
    this.set((s) => ({
      live: reduceLive(s.live, e, Date.now(), (mid) => Object.values(s.messages).some((list) => list.some((m) => m.id === mid))),
    }));
    if (e.type !== "ai.reply.ended" || this.s.live === before || typeof tid !== "string") return;
    this.clearAwaiting(tid);
    if (e.data.handoff) this.markHandedOff(tid);
    const r = this.s.live.replies[e.data.reply_id];
    if (r?.phase === "leaving") setTimeout(() => this.set((s) => ({ live: dropLive(s.live, { id: r.id }) })), FADE_MS);
  }

  /** Drop previews whose end or message was missed; fetch the thread when a message didn't arrive. */
  private sweep() {
    const now = Date.now();
    const { live, active } = this.s;
    const stale = Object.values(live.replies).filter((r) => (r.phase === "done" ? r.at < now - LIVE_DONE_MS : r.at < now - LIVE_IDLE_MS));
    if (!stale.length) return;
    this.set((s) => ({ live: dropLive(s.live, { idleBefore: now - LIVE_IDLE_MS, doneBefore: now - LIVE_DONE_MS }) }));
    if (active && stale.some((r) => r.ticket_id === active)) void this.refresh(active);
  }

  onEvent(e: Envelope) {
    if (e.type === "contact.verified") {
      const v = e.data.verification as { status?: string } | undefined;
      void this.onVerified(e.data.contact_id, v?.status, e.data.merged === true);
      return;
    }
    // A reply the team took back (deleted, or turned into a note) leaves the conversation.
    if (e.type === "message.withdrawn") {
      const tid = e.data.ticket_id as string | undefined;
      const mid = e.data.message_id as string | undefined;
      if (tid && mid && this.s.messages[tid]) this.set((s) => ({ messages: { ...s.messages, [tid]: s.messages[tid].filter((m) => m.id !== mid) } }));
      return;
    }
    if (e.type !== "message.created" && e.type !== "message.updated") return;
    const m = e.data.message as Message | undefined;
    const tid = (e.data.ticket_id as string | undefined) ?? m?.ticket_id;
    if (!m || !tid || m.kind === "note") return;
    const s = this.s;
    this.applyMessages(tid, [m], false);
    if (e.type === "message.updated") return;
    if (s.conversations && !s.conversations.some((c) => c.id === tid)) void this.loadConversations();
    else this.touchConversation(tid, m);
    if (m.direction !== "outbound") return;
    this.clearTyping(tid);
    this.clearAwaiting(tid);
    const viewing = s.open && s.view === "thread" && s.active === tid;
    if (!s.open) this.set((st) => ({ unread: st.unread + 1, teaser: st.preview ? null : m }));
    else if (!viewing) void this.loadConversations();
    // A reply read on screen: tell the API the visitor is here and has read it, so it is not
    // emailed too and does not show as unread on their next visit.
    if (viewing) this.markSeen(tid);
    if (s.config?.sound && !s.preview && typeof document !== "undefined" && document.hidden) chime();
    const who = this.senderName(m);
    const text = (m.body_text || plainText(m.body_html.replace(/<[^>]+>/g, " "))).slice(0, 200);
    this.announce(t("newMessage", { name: who, text }));
    this.emit("message", { conversation_id: tid, body: m.body_text, from: who });
  }

  shutdown() {
    this.stop();
    // The host page signed its user out: end the session on the server too, so the
    // token stops working even where a copy of it survives.
    void this.api.endSession().catch(() => {});
    this.remember(null);
    this.api.visitorToken = null;
    this.verifyWhenContact = false;
    this.ticketFields = {};
  }

  /** Stop the connection and timers (the preview's destroy). */
  stop() {
    this.live?.stop();
    this.live = null;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisible);
    Object.values(this.typingTimers).forEach(clearTimeout);
  }
}

/** The key prefix of a field the host page may set (the server's widget.FieldPrefix). */
const FIELD_PREFIX = "widget_";
/** The most fields a request takes; more would refuse the visitor's message. */
const MAX_FIELDS = 50;

function isFieldValue(v: unknown) {
  return v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ||
    (Array.isArray(v) && v.every((x) => typeof x === "string"));
}

/** A mistake in the host page's own call, for its developer. */
function warn(text: string) {
  if (typeof console !== "undefined") console.warn(`opendesk: ${text}`);
}

function upsert(list: UiMessage[], m: Message): UiMessage[] {
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) return list.map((x, j) => (j === i ? m : x));
  return [...list, m].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

/** Merge server messages in, dropping a pending local copy the echo replaces. */
function mergeServer(list: UiMessage[], incoming: Message[]): UiMessage[] {
  let out = list;
  for (const m of incoming) {
    if (m.direction === "inbound") {
      const dup = out.find((x) => x.local === "pending" && x.body_text === m.body_text);
      if (dup && !out.some((x) => x.id === m.id)) out = out.filter((x) => x !== dup);
    }
    out = upsert(out, m);
  }
  return out;
}
