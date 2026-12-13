// The ticket's shared draft on the mock (contracts/api.md "Drafts"): one pending reply per
// ticket with its files, staged by a teammate (Save as shared draft) or by an AI client over MCP
// (`draft_reply`), shown in every teammate's composer. Each save moves its version on; a save
// from an older one is refused (409 draft_changed). A reply going out clears it (handlers/tickets.ts).

import type { Attachment, ReplyDraft, Ticket, TicketDraft } from "@/lib/api/types";
import { db, userRef, type WsData } from "../db";
import { publish } from "../gateway";
import { del, dispatch, forbidden, get, HttpError, invalid, notFound, post, put, respond, strArr, type Ctx } from "../router";
import { canSeeAccount } from "./collab";
import { findTicket } from "../tickets";
import { nowIso, textToHtml, uuid } from "../util";

const store = new WeakMap<WsData, Map<string, TicketDraft>>();
const drafts = (ws: WsData) => {
  let m = store.get(ws);
  if (!m) store.set(ws, (m = new Map()));
  return m;
};

// My own unsent reply per ticket (contracts/api.md "Reply drafts"): private, kept for the session.
const own = new WeakMap<WsData, Map<string, ReplyDraft>>();
const ownDrafts = (ws: WsData) => {
  let m = own.get(ws);
  if (!m) own.set(ws, (m = new Map()));
  return m;
};

const emailRe = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
/** A draft's To, Cc or Bcc as the API checks them: at most 20 valid addresses, lowercased. */
function addresses(v: unknown, field: string): string[] {
  const list = (strArr(v) ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (list.length > 20) throw invalid(`${field} takes at most 20 addresses`);
  const bad = list.find((x) => !emailRe.test(x));
  if (bad) throw invalid(`"${bad}" is not a valid email address`);
  return list;
}

/** Who a draft goes to and the address it goes from, checked as the API does. */
function draftRecipients(ws: WsData, body: Record<string, unknown>): Pick<ReplyDraft, "to" | "cc" | "bcc" | "mailbox_id" | "from_account"> {
  const to = addresses(body.to, "to");
  const mailbox = typeof body.mailbox_id === "string" && body.mailbox_id ? body.mailbox_id : null;
  const from = body.from_account && typeof body.from_account === "object" ? (body.from_account as Record<string, unknown>) : null;
  if (mailbox && from) throw invalid("send from mailbox_id or from_account, not both");
  if (mailbox && !ws.mailboxes.some((m) => m.id === mailbox)) throw invalid("mailbox not found in this workspace");
  if (from && (typeof from.account_id !== "string" || !canSeeAccount(ws, from.account_id))) throw invalid("from_account: account not found");
  return {
    to: to.length ? to : null,
    cc: addresses(body.cc, "cc"),
    bcc: addresses(body.bcc, "bcc"),
    mailbox_id: mailbox,
    from_account: from ? { account_id: from.account_id as string, email: typeof from.email === "string" ? from.email.toLowerCase() : "", reply_to: typeof from.reply_to === "string" ? from.reply_to : "" } : null,
  };
}

/** A saved draft as it is read: an address turned off or gone, or an account I no longer see, is left out. */
function readDraft(ws: WsData, d: ReplyDraft | undefined): ReplyDraft | null {
  if (!d) return null;
  const box = d.mailbox_id ? ws.mailboxes.find((m) => m.id === d.mailbox_id && m.status !== "disabled") : undefined;
  const from = d.from_account && canSeeAccount(ws, d.from_account.account_id) ? d.from_account : null;
  return { ...d, mailbox_id: box ? box.id : null, from_account: from };
}

/** My reply going out ends my own saved copy of it. */
export function clearOwnDraft(ws: WsData, t: Ticket) {
  if (!ownDrafts(ws).get(t.id)?.schedule) ownDrafts(ws).delete(t.id);
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

function ticketOf(ctx: Ctx): Ticket {
  const t = findTicket(ctx.ws, ctx.params.id);
  if (!t) throw notFound("Ticket");
  return t;
}

/** Stages (or replaces) the ticket's draft and tells every open tab. `by` names an AI client; absent, the current user staged it. */
export function stageDraft(ws: WsData, t: Ticket, html: string, by?: string, opts: { publish?: boolean; at?: string; attachments?: Attachment[] } = {}): TicketDraft {
  const user = by ? null : userRef(db.meId);
  const d: TicketDraft = {
    ticket_id: t.id,
    body_html: html,
    body_text: text(html),
    attachments: opts.attachments ?? [],
    by: user ? { type: "user", name: user.name, user } : { type: "api", name: by ?? "API" },
    updated_at: opts.at ?? nowIso(),
    version: (drafts(ws).get(t.id)?.version ?? 0) + 1,
  };
  drafts(ws).set(t.id, d);
  if (opts.publish ?? true) publish(ws, "ticket_draft.updated", { ticket_id: t.id, draft: d });
  return d;
}

/** Removes the ticket's draft, if any, and tells every open tab it is gone. */
export function clearDraft(ws: WsData, t: Ticket) {
  if (!drafts(ws).delete(t.id)) return;
  publish(ws, "ticket_draft.updated", { ticket_id: t.id, draft: null });
}

/** An AI agent drafted a reply on Maya's SSO ticket for her to review. */
function seedDrafts(ws: WsData) {
  const t = ws.tickets.find((x) => x.number === 1072);
  if (!t) return;
  const html = textToHtml(
    [
      "Hi Dana,",
      "Thanks for tracking that down. I've added the new certificate fingerprint (4F:1A:9C:22:E0:7B:51:D3) to your SSO connection, so sign-in should go straight through again. No rollback needed on your side.",
      "Could you ask one or two people to sign out and back in to confirm? If anyone still loops back to the sign-in page, send me their email address and the time it happened and I'll check the logs.",
    ].join("\n\n"),
  );
  const file: Attachment = {
    id: uuid(),
    filename: "sso-certificate.txt",
    content_type: "text/plain",
    size_bytes: 412,
    inline: false,
    url: `data:text/plain;charset=utf-8,${encodeURIComponent("SHA-256 fingerprint: 4F:1A:9C:22:E0:7B:51:D3\nValid until 2027-12-01\n")}`,
  };
  db.attachments.push(file);
  stageDraft(ws, t, html, "Claude", { publish: false, at: ws.messages.filter((m) => m.ticket_id === t.id).at(-1)?.created_at, attachments: [file] });
}

export function registerDrafts() {
  for (const ws of db.workspaces) seedDrafts(ws);

  get("/v1/tickets/:id/draft", (ctx) => ({ draft: drafts(ctx.ws).get(ticketOf(ctx).id) ?? null }));

  put("/v1/tickets/:id/draft", (ctx) => {
    if ((ctx.ws.members.find((m) => m.user_id === db.meId)?.role ?? "viewer") === "viewer") throw forbidden("Viewers can't change tickets");
    const html = typeof ctx.body.body_html === "string" ? ctx.body.body_html : "";
    if (!text(html) && !html.includes("<img")) throw invalid("the draft is empty");
    const t = ticketOf(ctx);
    const current = drafts(ctx.ws).get(t.id);
    const ids = strArr(ctx.body.attachment_ids) ?? [];
    if (ids.length > 20) throw invalid("at most 20 attachments per message");
    const attachments = ids.map((id) => db.attachments.find((a) => a.id === id));
    if (attachments.some((a) => !a)) throw invalid("attachment_ids must be your uploads that are not attached to a message yet");
    const version = ctx.body.version;
    if (typeof version === "number" && version !== (current?.version ?? 0))
      throw new HttpError(409, "draft_changed", "Someone else saved this draft since you opened it. Load their version, or save yours again to replace it.");
    return stageDraft(ctx.ws, t, html, undefined, { attachments: attachments as Attachment[] });
  });

  get("/v1/tickets/:id/reply-draft", (ctx) => ({ draft: readDraft(ctx.ws, ownDrafts(ctx.ws).get(ticketOf(ctx).id)) }));

  put("/v1/tickets/:id/reply-draft", (ctx) => {
    if ((ctx.ws.members.find((m) => m.user_id === db.meId)?.role ?? "viewer") === "viewer") throw forbidden("Viewers can't change tickets");
    const t = ticketOf(ctx);
    if (ownDrafts(ctx.ws).get(t.id)?.schedule) throw invalid("Cancel the schedule to edit this reply");
    const html = typeof ctx.body.body_html === "string" ? ctx.body.body_html : "";
    const ids = Array.isArray(ctx.body.attachment_ids) ? (ctx.body.attachment_ids as string[]) : [];
    if (!text(html) && !html.includes("<img") && ids.length === 0) {
      ownDrafts(ctx.ws).delete(t.id);
      return { draft: null };
    }
    const attachments: Attachment[] = ids.map((id) => ({ id, filename: "file", content_type: "application/octet-stream", size_bytes: 0, inline: false, url: "" }));
    const d: ReplyDraft = { ticket_id: t.id, body_html: html, attachments, updated_at: nowIso(), ...draftRecipients(ctx.ws, ctx.body) };
    ownDrafts(ctx.ws).set(t.id, d);
    return { draft: readDraft(ctx.ws, d) };
  });

  const requests = new WeakMap<ReplyDraft, Record<string, unknown>>();
  const send = async (ctx: Ctx) => {
    const ticket = ticketOf(ctx);
    const draft = ownDrafts(ctx.ws).get(ticket.id);
    if (!draft?.schedule) throw notFound("Scheduled reply");
    if ((ctx.ws.members.find((m) => m.user_id === db.meId)?.role ?? "viewer") === "viewer") throw forbidden();
    const result = await dispatch(`http://mock/v1/tickets/${ticket.id}/messages`, { method: "POST", headers: ctx.headers, body: JSON.stringify(requests.get(draft)) });
    if (result.ok) {
      ownDrafts(ctx.ws).delete(ticket.id);
      publish(ctx.ws, "reply_draft.updated", { ticket_id: ticket.id, draft: null }, { topics: [`user:${db.meId}`] });
    }
    return result;
  };
  post("/v1/tickets/:id/reply-draft/send", send);
  post("/v1/tickets/:id/reply-draft/schedule", (ctx) => {
    if ((ctx.ws.members.find((m) => m.user_id === db.meId)?.role ?? "viewer") === "viewer") throw forbidden();
    const ticket = ticketOf(ctx);
    const at = typeof ctx.body.send_at === "string" ? Date.parse(ctx.body.send_at) : NaN;
    if (!Number.isFinite(at) || at < Date.now() + 60000 || at > Date.now() + 365 * 86400000) throw invalid("send_at must be between a minute and a year from now");
    const previous = ownDrafts(ctx.ws).get(ticket.id);
    const given = ctx.body.reply;
    const reply = given && typeof given === "object" && !Array.isArray(given) ? given as Record<string, unknown> : previous && requests.get(previous);
    if (!reply || reply.kind !== "reply" || reply.from_note_id || typeof reply.body_html !== "string" || !text(reply.body_html)) throw invalid("A reply is required");
    const draft: ReplyDraft = { ticket_id: ticket.id, body_html: reply.body_html, attachments: previous?.attachments ?? [], updated_at: nowIso(), send_error: "", ...draftRecipients(ctx.ws, reply), schedule: { send_at: new Date(at).toISOString(), cc: Array.isArray(reply.cc) ? reply.cc : [], bcc: Array.isArray(reply.bcc) ? reply.bcc : [], status: (reply.status ?? null) as Ticket["status"] | null, mailbox_id: typeof reply.mailbox_id === "string" ? reply.mailbox_id : "" } };
    requests.set(draft, reply);
    ownDrafts(ctx.ws).set(ticket.id, draft);
    const due = () => {
      if (ownDrafts(ctx.ws).get(ticket.id) !== draft || !draft.schedule) return;
      if (at > Date.now()) { setTimeout(due, Math.min(at - Date.now(), 2147483647)); return; }
      void send(ctx).then((r) => {
        if (r.ok) return;
        draft.schedule = null;
        draft.send_error = "failed";
        publish(ctx.ws, "reply_draft.updated", { ticket_id: ticket.id, draft }, { topics: [`user:${db.meId}`] });
      });
    };
    setTimeout(due, Math.min(at - Date.now(), 2147483647));
    return respond(200, { draft });
  });
  del("/v1/tickets/:id/reply-draft/schedule", (ctx) => {
    const draft = ownDrafts(ctx.ws).get(ticketOf(ctx).id);
    if (draft) { draft.schedule = null; draft.send_error = ""; }
    return { draft: readDraft(ctx.ws, draft) };
  });

  del("/v1/tickets/:id/reply-draft", (ctx) => {
    clearOwnDraft(ctx.ws, ticketOf(ctx));
    return respond(204);
  });

  del("/v1/tickets/:id/draft", (ctx) => {
    if ((ctx.ws.members.find((m) => m.user_id === db.meId)?.role ?? "viewer") === "viewer") throw forbidden("Viewers can't change tickets");
    clearDraft(ctx.ws, ticketOf(ctx));
    return respond(204);
  });
}
