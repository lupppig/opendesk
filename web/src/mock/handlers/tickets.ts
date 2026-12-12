// Tickets, messages, activities, attachments, search and reports.

import type { Attachment, Channel, Message, Priority, ReportsAgents, ReportsOverview, Severity, SuggestionField, Thread, Ticket, TicketPatch, TicketStatus } from "@/lib/api/types";
import { chatReachable, contactRef, db, me, userRef, type WsData } from "../db";
import { publish } from "../gateway";
import { rawMessage, sourceFile } from "../mailSource";
import { HttpError, del, forbidden, get, invalid, notFound, paginate, patch, post, required, respond, s, strArr, type Ctx } from "../router";
import { searchWiki } from "./wiki";
import { canCreateLabels, checkRequiredOnSolve, mergeFields } from "../labels";
import { canSeeTicket, defaultBrand, isAdmin, teamRole } from "../teams";
import { addActivity, addMessage, addressHit, addressMatch, addressQuery, contactAddresses, applyPatch, buildMessage, canSendFrom, counts, fieldFiltersFromQuery, findTicket, matches, newTicket, notify, publishTicketUpdated, refreshLastNote, resolveFilters, sortTickets, ticketSummary, type ListFilters } from "../tickets";
import { DAY, escapeHtml, isRecord, nowIso, parseUUID, uuid } from "../util";
import { clearDraft, clearOwnDraft } from "./drafts";
import { renderSentReply } from "./templates";
import { cannotSend, sendingOf } from "./mailhost";
import { checkWhatsAppReply, simulateWhatsAppDelivery } from "./whatsapp";

const STATUSES: TicketStatus[] = ["open", "pending", "on_hold", "solved", "closed"];
const CHANNELS: Channel[] = ["email", "chat", "api", "portal", "phone"];
const PRIORITIES: Priority[] = ["low", "normal", "high", "urgent"];
const SEVERITIES: Severity[] = ["sev1", "sev2", "sev3", "sev4"];
const SUGGESTION_FIELDS: SuggestionField[] = ["priority", "severity", "labels", "team", "spam"];

function csv<T extends string>(v: string | null, allowed: T[]): T[] | undefined {
  if (!v) return undefined;
  const out = v.split(",").map((x) => x.trim()).filter((x): x is T => (allowed as string[]).includes(x));
  return out.length ? out : undefined;
}

function filtersFrom(ctx: Ctx): ListFilters {
  const q = ctx.query;
  return {
    status: csv(q.get("status"), STATUSES),
    priority: csv(q.get("priority"), PRIORITIES),
    severity: csv(q.get("severity"), [...SEVERITIES, "none" as const]),
    assignee: q.get("assignee") ?? undefined,
    team_id: q.get("team_id") ?? undefined,
    team_not: q.get("team_not") ?? undefined,
    team_members: q.get("team_members") === "true" || undefined,
    mailbox_id: q.get("mailbox_id") ?? undefined,
    mailbox_not: q.get("mailbox_not") ?? undefined,
    received_at: q.get("received_at")?.trim().toLowerCase() || undefined,
    brand_id: q.get("brand_id") ?? undefined,
    widget_id: q.get("widget_id") ?? undefined,
    tag: q.get("tag") ?? undefined,
    tag_not: q.get("tag_not") ?? undefined,
    untagged: q.get("untagged") === "true" || undefined,
    channel: (q.get("channel") as Channel | null) ?? undefined,
    channel_not: csv(q.get("channel_not"), CHANNELS),
    contact_id: q.get("contact_id") ?? undefined,
    contact_not: q.get("contact_not") ?? undefined,
    company_not: q.get("company_not") ?? undefined,
    view_id: q.get("view_id") ?? undefined,
    q: q.get("q") ?? undefined,
    spam: q.get("spam") === "true",
    merged: q.get("merged") === "true" ? true : q.get("merged") === "false" ? false : undefined,
    fieldFilters: fieldFiltersFromQuery(ctx.ws, "ticket", q),
  };
}

/** How a person's write treats labels and required fields. */
function personOpts(ws: WsData) {
  return { requireFields: true, createLabels: canCreateLabels(ws) };
}

function ticket(ctx: Ctx): Ticket {
  const t = findTicket(ctx.ws, ctx.params.id);
  // A private team's ticket doesn't exist for anyone outside it (contracts/teams.md "Visibility").
  if (!t || !canSeeTicket(ctx.ws, t)) throw notFound("Ticket");
  return t;
}

/** The status a person's patch moves the ticket to: snoozing without a status puts it on hold, as the API does. */
function statusAfter(t: Ticket, p: TicketPatch): TicketStatus | undefined {
  const to = p.status ?? (p.snoozed_until ? "on_hold" : undefined);
  return to && to !== t.status ? to : undefined;
}

/** A change of status the workspace wants explained must come with a note (settings.note_required_statuses). */
function checkNote(ws: WsData, t: Ticket, p: TicketPatch) {
  const to = statusAfter(t, p);
  if (to && !p.note && (ws.workspace.settings.note_required_statuses ?? []).some((x) => x === to)) {
    throw new HttpError(422, "note_required", `Say why in a note: this workspace asks for one when a ticket is set to ${to.replace("_", " ")}.`);
  }
}

/** The note that explains a status change, added once the change is made. */
function addStatusNote(ws: WsData, t: Ticket, p: TicketPatch, changes: string[]) {
  if (!p.note || !changes.includes("status")) return;
  const html = p.note
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("");
  addMessage(ws, t, { kind: "note", direction: "outbound", html, user: userRef(db.meId) }, { actor: userRef(db.meId) });
}

/** Team, brand and reply address checks for a patch (contracts/teams.md). */
function checkPatch(ws: WsData, t: Ticket, p: TicketPatch) {
  if (p.alias && ws.tickets.some((x) => x.id !== t.id && x.alias?.toLowerCase() === p.alias?.toLowerCase())) {
    throw new HttpError(409, "ticket_alias_taken", "That ticket reference is already in use.");
  }
  if (p.contact_id && !ws.contacts.some((x) => x.id === p.contact_id)) throw invalid("Unknown contact");
  if (p.contact_id && p.contact_id !== t.contact?.id && t.channel === "chat") throw invalid("A live chat stays with the visitor who started it");
  if (p.team_id && !ws.teams.some((x) => x.id === p.team_id)) throw invalid("Unknown team");
  if (p.brand_id !== undefined && !ws.brands.some((b) => b.id === p.brand_id)) throw invalid("Unknown brand");
  if (p.mailbox_id) {
    const m = ws.mailboxes.find((x) => x.id === p.mailbox_id);
    if (!m) throw invalid("Unknown address");
    if (m.brand_id !== (p.brand_id ?? t.brand_id)) throw invalid("That address belongs to another brand");
    if (m.status === "disabled" || !canSendFrom(ws, m, db.meId)) throw invalid("You can't send from that address");
  }
  const teamId = p.team_id !== undefined ? p.team_id : t.team_id;
  const team = teamId ? ws.teams.find((x) => x.id === teamId) : undefined;
  if (team?.private && p.assignee_id && !teamRole(team, p.assignee_id)) throw new HttpError(422, "not_on_team", "Only members of this team can be assigned its tickets");
}

/** Moving a ticket into a private team tells everyone else to drop it. */
function hideIfPrivate(ws: WsData, t: Ticket, fromTeam: string | null) {
  if (t.team_id === fromTeam || !t.team_id) return;
  if (ws.teams.find((x) => x.id === t.team_id)?.private) publish(ws, "ticket.hidden", { ticket_id: t.id, team_id: t.team_id });
}

function readPatch(body: Record<string, unknown>): TicketPatch {
  const p: TicketPatch = {};
  if ("contact_id" in body) {
    if (typeof body.contact_id !== "string" || !body.contact_id.trim()) throw invalid("contact_id must be a contact id");
    p.contact_id = body.contact_id;
  }
  if (typeof body.subject === "string") {
    if (!body.subject.trim()) throw invalid("Subject can't be empty");
    p.subject = body.subject.trim().slice(0, 250);
  }
  if ("alias" in body) {
    if (body.alias !== null && typeof body.alias !== "string") throw invalid("alias must be a string or null");
    const value = typeof body.alias === "string" ? body.alias.trim().toUpperCase() : "";
    if (value && (!/^[A-Z0-9][A-Z0-9-]{1,39}$/.test(value) || !/[A-Z]/.test(value))) {
      throw invalid("alias must be 2 to 40 letters, numbers or hyphens, and include a letter");
    }
    if (value && parseUUID(value)) throw invalid("alias must be distinct from a UUID ticket reference");
    p.alias = value || null;
  }
  if (typeof body.status === "string") {
    if (!STATUSES.includes(body.status as TicketStatus)) throw invalid("Unknown status");
    p.status = body.status as TicketStatus;
  }
  if (typeof body.priority === "string") {
    if (!PRIORITIES.includes(body.priority as Priority)) throw invalid("Unknown priority");
    p.priority = body.priority as Priority;
  }
  if ("severity" in body) {
    const v = body.severity;
    if (v !== null && !SEVERITIES.includes(v as Severity)) throw invalid("severity must be one of sev1, sev2, sev3, sev4, or null");
    p.severity = (v as Severity | null) ?? null;
  }
  if ("assignee_id" in body) {
    const v = body.assignee_id;
    if (v !== null && typeof v !== "string") throw invalid("assignee_id must be a user id or null");
    if (v && !db.users.some((u) => u.id === v)) throw invalid("Unknown assignee");
    p.assignee_id = v;
  }
  if ("team_id" in body) p.team_id = typeof body.team_id === "string" ? body.team_id : null;
  if (typeof body.mailbox_id === "string") p.mailbox_id = body.mailbox_id;
  if (typeof body.brand_id === "string") p.brand_id = body.brand_id;
  if ("snoozed_until" in body) p.snoozed_until = typeof body.snoozed_until === "string" ? body.snoozed_until : null;
  if (typeof body.note === "string") p.note = body.note.trim();
  if (typeof body.spam === "boolean") p.spam = body.spam;
  const tags = strArr(body.tags);
  if (tags) p.tags = tags;
  const add = strArr(body.add_tags);
  if (add) p.add_tags = add;
  const remove = strArr(body.remove_tags);
  if (remove) p.remove_tags = remove;
  if (isRecord(body.custom)) p.custom = body.custom;
  if (isRecord(body.fields)) p.fields = body.fields as TicketPatch["fields"];
  return p;
}

function attachmentsFor(ids: string[] | undefined): Attachment[] {
  return (ids ?? []).map((id) => db.attachments.find((a) => a.id === id)).filter((a): a is Attachment => !!a);
}

/** Outbound email: pending, then sent (or failed for addresses containing "bounce"). */
function simulateDelivery(ws: WsData, t: Ticket, msgId: string) {
  setTimeout(() => {
    const m = ws.messages.find((x) => x.id === msgId);
    if (!m || m.delivery_status !== "pending") return;
    const fail = (t.contact?.email ?? "").includes("bounce");
    m.delivery_status = fail ? "failed" : "sent";
    m.delivery_error = fail ? "550 5.1.1 Recipient address rejected" : "";
    // A ticket reply from a team address keeps the email as it went out.
    if (!fail && m.kind === "reply" && !m.from_account) {
      ws.originals[m.id] = renderSentReply(ws, t.id, m.body_html, m.mailbox_id ?? t.mailbox_id ?? null);
      m.has_quoted = true;
    }
    publish(ws, "message.updated", { ticket_id: t.id, message: m });
  }, 1500);
}

/** A message of a third-party thread: a note emailed to the thread's recipients (contracts/api.md "Threads"). */
function threadMessage(ws: WsData, t: Ticket, th: Thread, html: string, attachmentIds: string[]): Message {
  const me = userRef(db.meId);
  const mb = ws.mailboxes.find((m) => m.id === th.mailbox_id);
  const msg: Message = {
    ...buildMessage(ws, t, { kind: "note", direction: "outbound", html, user: me, attachments: attachmentsFor(attachmentIds), delivery: "pending" }),
    thread_id: th.id,
    delivery_status: "pending",
    subject: th.subject,
    to: th.to,
    cc: th.cc,
    mailbox_id: mb?.id ?? null,
    from_email: mb?.email ?? "",
  };
  ws.messages.push(msg);
  th.status = "open";
  th.message_count += 1;
  th.last_message_at = th.updated_at = msg.created_at;
  publish(ws, "message.created", { ticket_id: t.id, message: msg });
  publish(ws, "thread.updated", { ticket_id: t.id, thread: th });
  simulateDelivery(ws, t, msg.id);
  return msg;
}

function threadOf(ctx: Ctx, t: Ticket): Thread {
  const th = ctx.ws.threads.find((x) => x.id === ctx.params.threadId && x.ticket_id === t.id);
  if (!th) throw notFound("Thread");
  return th;
}

export function registerTickets() {
  get("/v1/tickets/:id/threads", (ctx) => {
    const t = ticket(ctx);
    return { data: ctx.ws.threads.filter((x) => x.ticket_id === t.id) };
  });
  post("/v1/tickets/:id/threads", (ctx) => {
    const t = ticket(ctx);
    const to = strArr(ctx.body.to) ?? [];
    if (!to.length) throw invalid("a thread needs at least one recipient");
    const subject = required(ctx, "subject").trim();
    // One email of the conversation forwarded in full, in place of the quoted conversation.
    const forwardId = s(ctx, "forward_message_id");
    if (forwardId && ctx.body.include_history === true) throw invalid("forward one email or quote the conversation, not both");
    const forwarded = forwardId
      ? ctx.ws.messages.find(
          (m) =>
            m.id === forwardId &&
            m.ticket_id === t.id &&
            m.kind === "reply" &&
            !m.thread_id &&
            !m.deleted_at &&
            (m.direction === "inbound" ? !m.auth_failed : m.delivery_status === "sent" || m.delivery_status === "none"),
        )
      : undefined;
    if (forwardId && !forwarded) throw invalid("forward_message_id must be an email of this ticket's conversation with the customer");
    const html = forwarded ? (s(ctx, "body_html") ?? "") : required(ctx, "body_html");
    const mailbox = ctx.ws.mailboxes.find((m) => m.id === (s(ctx, "mailbox_id") ?? t.mailbox_id)) ?? ctx.ws.mailboxes.find((m) => m.brand_id === t.brand_id);
    const now = nowIso();
    const th: Thread = {
      id: uuid(),
      ticket_id: t.id,
      subject,
      to,
      cc: strArr(ctx.body.cc) ?? [],
      mailbox_id: mailbox?.id ?? null,
      status: "open",
      include_history: ctx.body.include_history === true,
      forward_message_id: forwarded?.id ?? null,
      created_by: userRef(db.meId),
      message_count: 0,
      last_message_at: now,
      created_at: now,
      updated_at: now,
    };
    ctx.ws.threads.push(th);
    publish(ctx.ws, "thread.created", { ticket_id: t.id, thread: th });
    addActivity(ctx.ws, t, "thread_started", { thread_id: th.id, subject, to }, userRef(db.meId));
    // Files of the customer's conversation go along as copies (contracts/api.md "Threads").
    const forward = strArr(ctx.body.forward_attachment_ids) ?? [];
    const copies = forward.map((id) => {
      // Not the files of mail that failed its sender checks.
      const src = ctx.ws.messages
        .find((m) => m.ticket_id === t.id && m.kind === "reply" && !(m.direction === "inbound" && m.auth_failed) && m.attachments.some((a) => a.id === id))
        ?.attachments.find((a) => a.id === id);
      if (!src) throw invalid("forward_attachment_ids must be attachments of this ticket's conversation with the customer");
      const copy = { ...src, id: uuid(), inline: false };
      db.attachments.push(copy);
      return copy.id;
    });
    // The forwarded email's inline images go along as inline copies, in their places.
    const inline = (forwarded?.attachments ?? [])
      .filter((a) => a.inline)
      .map((a) => {
        const copy = { ...a, id: uuid() };
        db.attachments.push(copy);
        return copy.id;
      });
    const message = threadMessage(ctx.ws, t, th, html, [...(strArr(ctx.body.attachment_ids) ?? []), ...copies, ...inline]);
    if (forwarded) {
      // What went out, for the team to open: the message, then the email whole.
      const when = new Date(forwarded.created_at).toUTCString();
      const lines = [
        `From: ${forwarded.from_name ? `${forwarded.from_name} <${forwarded.from_email}>` : forwarded.from_email}`,
        `Date: ${when}`,
        `Subject: ${forwarded.subject || t.subject}`,
        `To: ${forwarded.to.join(", ")}`,
      ];
      ctx.ws.originals[message.id] =
        `${html}<div style="margin-top:24px"><div style="margin:0 0 16px;font-size:12px;color:#737373">---------- Forwarded message ---------<br>${lines.map(escapeHtml).join("<br>")}</div>` +
        `${ctx.ws.originals[forwarded.id] ?? forwarded.body_html}</div>`;
      message.has_quoted = true;
    }
    return respond(201, { thread: th, message });
  });
  post("/v1/tickets/:id/threads/:threadId/messages", (ctx) => {
    const t = ticket(ctx);
    const th = threadOf(ctx, t);
    return respond(201, threadMessage(ctx.ws, t, th, required(ctx, "body_html"), strArr(ctx.body.attachment_ids) ?? []));
  });
  patch("/v1/tickets/:id/threads/:threadId", (ctx) => {
    const t = ticket(ctx);
    const th = threadOf(ctx, t);
    const status = s(ctx, "status");
    if (status !== "open" && status !== "closed") throw invalid("status is open or closed");
    if (th.status !== status) {
      th.status = status;
      th.updated_at = nowIso();
      addActivity(ctx.ws, t, status === "closed" ? "thread_closed" : "thread_reopened", { thread_id: th.id, subject: th.subject }, userRef(db.meId));
      publish(ctx.ws, "thread.updated", { ticket_id: t.id, thread: th });
    }
    return th;
  });

  get("/v1/tickets", (ctx) => {
    const f = filtersFrom(ctx);
    const list = ctx.ws.tickets.filter((t) => matches(ctx.ws, t, f, db.meId));
    return paginate(ctx, sortTickets(list, ctx.query.get("sort") ?? "last_message_at", ctx.query.get("order"), ctx.ws));
  });
  get("/v1/tickets/counts", (ctx) => counts(ctx.ws, db.meId));
  get("/v1/tickets/summary", (ctx) => {
    const f = filtersFrom(ctx);
    return ticketSummary(ctx.ws.tickets.filter((t) => matches(ctx.ws, t, f, db.meId)), resolveFilters(ctx.ws, f));
  });

  const moreToOf = (v: unknown): { contact_id?: string; email?: string }[] =>
    Array.isArray(v) ? v.filter(isRecord).map((r) => ({ contact_id: typeof r.contact_id === "string" ? r.contact_id : undefined, email: typeof r.email === "string" ? r.email : undefined })) : [];
  post("/v1/tickets", (ctx) => {
    const ws = ctx.ws;
    const channel = (s(ctx, "channel") as Channel | undefined) ?? "email";
    if (channel === "chat") return startChat(ctx);
    const subject = required(ctx, "subject").slice(0, 250);
    let contact = s(ctx, "contact_id") ? ws.contacts.find((c) => c.id === s(ctx, "contact_id")) : undefined;
    if (s(ctx, "contact_id") && !contact) throw invalid("Unknown contact");
    if (!contact && isRecord(ctx.body.contact)) {
      const email = typeof ctx.body.contact.email === "string" ? ctx.body.contact.email.trim().toLowerCase() : "";
      const name = typeof ctx.body.contact.name === "string" ? ctx.body.contact.name.trim() : "";
      if (!email) throw invalid("Contact email is required");
      contact = ws.contacts.find((c) => c.email === email);
      if (!contact) {
        contact = { id: uuid(), email, emails: [], name: name || email.split("@")[0], phone: "", avatar_url: null, avatar_source: null, company: null, external_id: null, notes: "", custom: {}, tags: [], fields: {}, blocked: false, ticket_count: 0, created_at: nowIso(), updated_at: nowIso() };
        ws.contacts.unshift(contact);
        publish(ws, "contact.created", { contact });
      }
    }
    const p = readPatch(ctx.body);
    const fields = p.fields ? mergeFields(ws, "ticket", {}, p.fields).next : {};
    // A message to many customers (contactMessages.ts) asks for none of an agent's fields.
    if ((p.status === "solved" || p.status === "closed") && ctx.body.notice !== true) checkRequiredOnSolve(ws, fields);
    const teamId = s(ctx, "team_id") ?? null;
    if (teamId && !ws.teams.some((x) => x.id === teamId)) throw invalid("Unknown team");
    // From: the given address, else the default brand's address for the team, else its default.
    const brand = defaultBrand(ws);
    const fallback =
      ws.mailboxes.find((m) => m.brand_id === brand?.id && !!teamId && m.team_id === teamId && m.status !== "disabled" && canSendFrom(ws, m, db.meId)) ??
      ws.mailboxes.find((m) => m.brand_id === brand?.id && m.status !== "disabled" && canSendFrom(ws, m, db.meId));
    const mailboxId = s(ctx, "mailbox_id") ?? fallback?.id ?? null;
    const box = mailboxId ? ws.mailboxes.find((m) => m.id === mailboxId) : undefined;
    if (mailboxId && (!box || !canSendFrom(ws, box, db.meId))) throw invalid("You can't send from that address");
    // Inbound: the first message is the contact's own words, sent to no one.
    const inbound = s(ctx, "direction") === "inbound";
    if (inbound && s(ctx, "kind") === "note") throw invalid("an inbound message is a reply, not a note");
    if (inbound && !contact) throw invalid("an inbound message needs a contact to speak for");
    if (inbound && (moreToOf(ctx.body.to).length || strArr(ctx.body.cc)?.length || strArr(ctx.body.bcc)?.length)) throw invalid("to, cc and bcc are for messages sent");
    // More people the first email goes to, after the contact: this workspace's contacts or addresses.
    const moreTo = moreToOf(ctx.body.to);
    if (moreTo.length && (channel !== "email" || s(ctx, "kind") === "note")) throw invalid("to applies to an email ticket's first reply");
    if (moreTo.length > 19) throw invalid("to takes at most 19 more addresses");
    const seen = new Set([contact?.email?.toLowerCase()]);
    const extraTo: string[] = [];
    for (const r of moreTo) {
      if (r.contact_id && r.email) throw invalid("each of to is a contact_id or an email, not both");
      const email = r.contact_id ? ws.contacts.find((c) => c.id === r.contact_id)?.email : r.email?.trim().toLowerCase();
      if (r.contact_id && !ws.contacts.some((c) => c.id === r.contact_id)) throw invalid("contact not found in this workspace");
      if (!email) throw invalid(r.contact_id ? "a contact in to has no email address" : "each of to is a contact_id or an email");
      if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) throw invalid(`"${email}" is not a valid email address`);
      if (!seen.has(email.toLowerCase())) {
        seen.add(email.toLowerCase());
        extraTo.push(email.toLowerCase());
      }
    }
    if (box && !inbound && (s(ctx, "kind") ?? "reply") === "reply" && sendingOf(box) === "system_off") throw cannotSend();
    const t = newTicket(ws, {
      subject,
      contact: contact ? contactRef(contact) : null,
      channel,
      priority: p.priority,
      severity: p.severity ?? null,
      mailbox_id: mailboxId,
      assignee: userRef(s(ctx, "assignee_id")),
      team_id: teamId,
      brand_id: box?.brand_id,
      // Started by an agent: it wasn't received anywhere.
      received_at: "",
      fields,
    });
    t.origin_mailbox_id = null;
    if (p.tags || p.add_tags) applyPatch(ws, t, { tags: p.tags, add_tags: p.add_tags }, userRef(db.meId), false, personOpts(ws));
    if (contact) contact.ticket_count++;
    publish(ws, "ticket.created", { ticket: t });
    const body = s(ctx, "body_html");
    if (body && inbound) {
      addMessage(ws, t, { kind: "reply", direction: "inbound", html: body, attachments: attachmentsFor(strArr(ctx.body.attachment_ids)) }, { status: p.status, actor: userRef(db.meId) });
    } else if (body) {
      const kind = s(ctx, "kind") === "note" ? "note" : "reply";
      // Copies go with an emailed reply only, like the API's.
      const copies = kind === "reply" && channel === "email" ? { cc: strArr(ctx.body.cc), bcc: strArr(ctx.body.bcc), ...(extraTo.length && contact?.email ? { to: [contact.email, ...extraTo] } : {}) } : {};
      const attachments = attachmentsFor(strArr(ctx.body.attachment_ids));
      const msg = addMessage(ws, t, { kind, direction: "outbound", html: body, user: userRef(db.meId), ...copies, attachments, delivery: "pending" }, { status: p.status, actor: userRef(db.meId) });
      if (msg.delivery_status === "pending") simulateDelivery(ws, t, msg.id);
    } else if (p.status && p.status !== t.status) {
      applyPatch(ws, t, { status: p.status }, userRef(db.meId));
    }
    return respond(201, t);
  });

  get("/v1/tickets/:id", (ctx) => ticket(ctx));
  patch("/v1/tickets/:id", (ctx) => {
    const t = ticket(ctx);
    const p = readPatch(ctx.body);
    checkPatch(ctx.ws, t, p);
    checkNote(ctx.ws, t, p);
    const from = t.team_id;
    const { changes } = applyPatch(ctx.ws, t, p, userRef(db.meId), true, personOpts(ctx.ws));
    addStatusNote(ctx.ws, t, p, changes);
    hideIfPrivate(ctx.ws, t, from);
    return t;
  });
  del("/v1/tickets/:id/ai/suggestions/:field", (ctx) => {
    const t = ticket(ctx);
    const field = ctx.params.field as SuggestionField;
    if (!SUGGESTION_FIELDS.includes(field)) throw notFound("Suggestion");
    const sugg = t.custom.ai_suggestions as Record<string, unknown> | undefined;
    if (sugg && field in sugg) {
      t.custom = { ...t.custom, ai_suggestions: Object.fromEntries(Object.entries(sugg).filter(([k]) => k !== field)) };
      publishTicketUpdated(ctx.ws, t, ["custom"]);
    }
    return respond(204);
  });
  del("/v1/tickets/:id", (ctx) => {
    const t = ticket(ctx);
    ctx.ws.deletedTickets.add(t.id);
    ctx.ws.deletedTicketInfo.set(t.id, { at: nowIso(), by: db.meId });
    publish(ctx.ws, "ticket.deleted", { ticket_id: t.id });
    return respond(204);
  });
  // The trash (contracts/api.md "Trash"): newest deletion first, admins only.
  get("/v1/tickets/deleted", (ctx) => {
    if (!isAdmin(ctx.ws, db.meId)) throw forbidden();
    const q = (ctx.query.get("q") ?? "").trim().replace(/^#/, "").toLowerCase();
    const data = ctx.ws.tickets
      .filter((t) => ctx.ws.deletedTickets.has(t.id) && canSeeTicket(ctx.ws, t))
      .filter((t) => !q || String(t.number) === q || t.subject.toLowerCase().includes(q))
      .map((t) => {
        const info = ctx.ws.deletedTicketInfo.get(t.id);
        const by = userRef(info?.by);
        const into = ctx.ws.mergedInto.get(t.id);
        return {
          id: t.id,
          number: t.number,
          subject: t.subject,
          status: t.status,
          channel: t.channel,
          contact: t.contact ? { id: t.contact.id, name: t.contact.name ?? "", email: t.contact.email ?? undefined } : null,
          message_count: t.message_count,
          deleted_at: info?.at ?? t.updated_at,
          deleted_by: by ? { id: by.id, name: by.name, email: by.email } : null,
          deleted_by_api_key: null,
          merged_into_number: into ? (findTicket(ctx.ws, into)?.number ?? null) : null,
        };
      })
      .sort((a, b) => b.deleted_at.localeCompare(a.deleted_at));
    return { data };
  });
  post("/v1/tickets/:id/restore", (ctx) => {
    if (!isAdmin(ctx.ws, db.meId)) throw forbidden();
    const t = findTicket(ctx.ws, ctx.params.id);
    if (!t || !ctx.ws.deletedTickets.has(t.id) || !canSeeTicket(ctx.ws, t)) throw notFound("Deleted ticket");
    if (ctx.ws.mergedInto.has(t.id)) throw new HttpError(409, "conflict", "This ticket was merged into another: its conversation lives there.");
    ctx.ws.deletedTickets.delete(t.id);
    ctx.ws.deletedTicketInfo.delete(t.id);
    publishTicketUpdated(ctx.ws, t, ["deleted_at"]);
    return t;
  });
  post("/v1/tickets/bulk", (ctx) => {
    const ids = strArr(ctx.body.ids) ?? [];
    const rawQuery = isRecord(ctx.body.query) ? ctx.body.query : null;
    const query = rawQuery ? ({ ...rawQuery, spam: rawQuery.spam === "true" ? true : rawQuery.spam === "false" ? false : undefined } as ListFilters) : null;
    if ((ids.length === 0) === (query === null)) throw invalid("Send either ids or query");
    if (ids.length > 100) throw invalid("At most 100 tickets at a time");
    const doDelete = ctx.body.delete === true;
    const p = isRecord(ctx.body.patch) ? readPatch(ctx.body.patch) : null;
    if (!doDelete && !p) throw invalid("patch or delete is required");
    const tickets = query
      ? ctx.ws.tickets.filter((t) => matches(ctx.ws, t, query, db.meId))
      : ids.map((id) => findTicket(ctx.ws, id)).filter((t): t is Ticket => !!t && canSeeTicket(ctx.ws, t));
    let updated = 0;
    let deleted = 0;
    for (const t of tickets) {
      if (doDelete) {
        ctx.ws.deletedTickets.add(t.id);
        ctx.ws.deletedTicketInfo.set(t.id, { at: nowIso(), by: db.meId });
        publish(ctx.ws, "ticket.deleted", { ticket_id: t.id });
        deleted++;
      } else if (p) {
        checkPatch(ctx.ws, t, p);
        checkNote(ctx.ws, t, p);
        const from = t.team_id;
        const { changes } = applyPatch(ctx.ws, t, p, userRef(db.meId), true, personOpts(ctx.ws));
        addStatusNote(ctx.ws, t, p, changes);
        hideIfPrivate(ctx.ws, t, from);
        updated++;
      }
    }
    return respond(200, { data: query ? [] : tickets, updated, deleted });
  });
  post("/v1/tickets/:id/merge", (ctx) => {
    const src = ticket(ctx);
    let into = findTicket(ctx.ws, required(ctx, "into_id"));
    if (!into || !canSeeTicket(ctx.ws, into)) throw notFound("Target ticket");
    if (ctx.ws.mergedInto.has(src.id)) throw new HttpError(409, "conflict", "this ticket was already merged");
    // A target that was itself merged stands for the ticket it went into.
    for (let i = 0; i < 20 && into && ctx.ws.mergedInto.has(into.id); i++) {
      const next = ctx.ws.mergedInto.get(into.id)!;
      if (next === src.id) throw new HttpError(409, "conflict", "the target ticket was merged into this one");
      into = findTicket(ctx.ws, next);
      if (!into || !canSeeTicket(ctx.ws, into)) throw invalid("the target ticket was merged into a ticket you cannot see");
    }
    if (!into) throw notFound("Target ticket");
    if (into.id === src.id) throw invalid("A ticket can't be merged into itself");
    const reopen = !["solved", "closed"].includes(src.status) && ["solved", "closed"].includes(into.status);
    for (const m of ctx.ws.messages.filter((x) => x.ticket_id === src.id)) {
      ctx.ws.messages.push({ ...m, id: uuid(), ticket_id: into.id });
      into.message_count++;
    }
    if (Date.parse(src.last_message_at) > Date.parse(into.last_message_at)) {
      into.last_message_at = src.last_message_at;
      into.last_message_preview = src.last_message_preview;
    }
    addActivity(ctx.ws, src, "merged", { into: { id: into.id, number: into.number, subject: into.subject } }, userRef(db.meId));
    addActivity(ctx.ws, into, "merged", { from: { id: src.id, number: src.number, subject: src.subject } }, userRef(db.meId));
    applyPatch(ctx.ws, src, { status: "closed" }, userRef(db.meId));
    ctx.ws.mergedInto.set(src.id, into.id);
    if (reopen) applyPatch(ctx.ws, into, { status: "open" }, userRef(db.meId));
    refreshLastNote(ctx.ws, into);
    publishTicketUpdated(ctx.ws, into, ["message_count", "last_note"]);
    return into;
  });

  // The visitor's widget is not simulated: the mock only answers like the API does.
  post("/v1/tickets/:id/typing", (ctx) => {
    ticket(ctx);
    if ((ctx.ws.members.find((m) => m.user_id === db.meId)?.role ?? "viewer") === "viewer") throw forbidden("Viewers can't change tickets");
    return respond(204);
  });

  // The visitor's widget is not simulated: an open chat that moved in the last two hours has its
  // visitor on the page; any other left when the conversation last moved.
  get("/v1/tickets/:id/visitor-presence", (ctx) => {
    const t = ticket(ctx);
    if (t.channel !== "chat" || !t.contact) return { chat: false, present: false, last_seen_at: null, away_after_seconds: 120, email_follow_up: false };
    const present = t.status === "open" && Date.now() - Date.parse(t.updated_at) < 2 * 3600_000;
    return {
      chat: true,
      present,
      last_seen_at: present ? nowIso() : t.updated_at,
      away_after_seconds: 120,
      email_follow_up: !!t.contact.email,
    };
  });

  // Show original: only an email that arrived at a mailbox has a source.
  const sourceOf = (ctx: Ctx) => {
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    if (role === "viewer") throw forbidden("Viewers can't read a message's source.");
    const m = ctx.ws.messages.find((x) => x.id === ctx.params.id && x.direction === "inbound" && x.kind === "reply" && x.mailbox_id && !x.deleted_at);
    const t = m && ctx.ws.tickets.find((x) => x.id === m.ticket_id);
    if (!m || !t) throw notFound("Message source");
    const raw = rawMessage({ from: m.from_email || "customer@example.com", to: ctx.ws.mailboxes.find((b) => b.id === m.mailbox_id)?.email ?? "support@margin.app", subject: m.subject || t.subject, date: m.created_at, messageId: `${m.id}@mail.example.net`, text: m.body_text || new DOMParser().parseFromString(m.body_html, "text/html").body.textContent || "" });
    return { m, t, raw };
  };
  get("/v1/messages/:id/source", (ctx) => {
    const { raw } = sourceOf(ctx);
    return { source: raw, size_bytes: raw.length, truncated: false };
  });
  get("/v1/messages/:id/source.eml", (ctx) => {
    const { m, t, raw } = sourceOf(ctx);
    return sourceFile(raw, m.subject || t.subject);
  });

  get("/v1/tickets/:id/messages", (ctx) => {
    const t = ticket(ctx);
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    const admin = role === "admin" || role === "owner";
    const list = ctx.ws.messages.filter((m) => m.ticket_id === t.id).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    return { data: admin ? list : list.map(tombstone), next_cursor: null };
  });
  post("/v1/tickets/:id/messages", (ctx) => {
    const t = ticket(ctx);
    const kind = s(ctx, "kind") === "note" ? "note" : "reply";
    const html = required(ctx, "body_html");
    const status = s(ctx, "status") as TicketStatus | undefined;
    if (status && !STATUSES.includes(status)) throw invalid("Unknown status");
    if ((status === "solved" || status === "closed") && t.status !== "solved" && t.status !== "closed") checkRequiredOnSolve(ctx.ws, t.fields);
    const myRef = userRef(db.meId);
    // A reply written from the agent's own note: the note stays as a marker pointing at it.
    const fromNote = kind === "reply" ? s(ctx, "from_note_id") : undefined;
    const noteIndex = fromNote ? ctx.ws.messages.findIndex((m) => m.id === fromNote && m.ticket_id === t.id && m.kind === "note" && !m.deleted_at && !m.sent_as_reply_id) : -1;
    if (fromNote && noteIndex < 0) throw notFound("Message");
    if (fromNote && ctx.ws.messages[noteIndex].author.user?.id !== db.meId) throw forbidden();
    // A reply from another address makes it the ticket's reply address.
    const from = kind === "reply" ? s(ctx, "mailbox_id") : undefined;
    const sendsFrom = kind === "reply" && (t.channel === "email" || ((t.channel === "api" || t.channel === "phone") && from)) ? ctx.ws.mailboxes.find((m) => m.id === (from ?? t.mailbox_id)) : undefined;
    if (sendsFrom && sendingOf(sendsFrom) === "system_off") throw cannotSend();
    if (from && from !== t.mailbox_id) {
      checkPatch(ctx.ws, t, { mailbox_id: from });
      applyPatch(ctx.ws, t, { mailbox_id: from }, myRef);
    }
    const attachments = attachmentsFor(strArr(ctx.body.attachment_ids));
    if (kind === "reply" && t.channel === "whatsapp") checkWhatsAppReply(ctx.ws, t, attachments.length);
    const msg = addMessage(
      ctx.ws,
      t,
      { kind, byEmail: !!sendsFrom && t.channel !== "email", direction: "outbound", html, user: myRef, to: kind === "reply" && t.channel === "email" && strArr(ctx.body.to)?.length ? strArr(ctx.body.to) : undefined, cc: strArr(ctx.body.cc), bcc: strArr(ctx.body.bcc), attachments, delivery: "pending" },
      { status, actor: myRef },
    );
    if (kind === "reply" && t.channel === "whatsapp") simulateWhatsAppDelivery(ctx.ws, t, msg);
    else if (msg.delivery_status === "pending") simulateDelivery(ctx.ws, t, msg.id);
    if (fromNote) {
      const note = ctx.ws.messages[noteIndex];
      // Its words are kept, hidden like a deleted message's: only admins read them.
      Object.assign(note, { sent_as_reply_id: msg.id, deleted_at: nowIso(), deleted_by: myRef });
      addActivity(ctx.ws, t, "note_sent_as_reply", { message_id: fromNote, reply_id: msg.id }, myRef);
      publish(ctx.ws, "message.updated", { ticket_id: t.id, message: tombstone(note) });
      refreshLastNote(ctx.ws, t);
      publishTicketUpdated(ctx.ws, t, ["last_note"]);
    }
    // A reply going out ends the ticket's shared draft, whoever sends it.
    if (kind === "reply") {
      clearDraft(ctx.ws, t);
      clearOwnDraft(ctx.ws, t);
    }
    return respond(201, msg);
  });
  patch("/v1/tickets/:id/messages/:messageId", (ctx) => {
    const t = ticket(ctx);
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    if (!role || role === "viewer") throw forbidden();
    const message = ctx.ws.messages.find((m) => m.id === ctx.params.messageId && m.ticket_id === t.id);
    if (!message) throw notFound("Message");
    if (message.kind !== "note" || message.thread_id) throw invalid("Only internal notes can be edited");
    if (message.author.user?.id !== db.meId) throw forbidden();
    const html = typeof ctx.body.body_html === "string" ? ctx.body.body_html : null;
    if (html === null) throw invalid("body_html is required");
    message.body_html = html;
    message.body_text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    message.edited_at = nowIso();
    addActivity(ctx.ws, t, "note_edited", { message_id: message.id }, userRef(db.meId));
    publish(ctx.ws, "message.updated", { ticket_id: t.id, message });
    refreshLastNote(ctx.ws, t);
    publishTicketUpdated(ctx.ws, t, ["last_note"]);
    return message;
  });
  // A deleted message stays as a marker; only admins read it (contracts/api.md).
  del("/v1/tickets/:id/messages/:messageId", (ctx) => {
    const t = ticket(ctx);
    const message = ctx.ws.messages.find((m) => m.id === ctx.params.messageId && m.ticket_id === t.id);
    if (!message) throw notFound("Message");
    if (message.sent_as_reply_id) throw invalid("this note was sent as a reply; delete the reply instead");
    if (message.deleted_at) return undefined;
    if (message.thread_id) throw invalid("a side conversation's messages can't be deleted");
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    const admin = role === "admin" || role === "owner";
    const rule = ctx.ws.members.find((m) => m.user_id === db.meId)?.message_delete ?? ctx.ws.workspace.settings.message_delete ?? "own";
    const agentMsg = message.author.type === "user";
    // "own": an agent's own internal notes; "all": any agent's notes and replies.
    const allowed = admin || (agentMsg && (rule === "all" || (rule === "own" && message.kind === "note" && message.author.user?.id === db.meId)));
    if (!allowed) throw forbidden();
    message.deleted_at = nowIso();
    message.deleted_by = userRef(db.meId);
    // Not gone out yet: it is not sent.
    if (message.delivery_status === "pending") Object.assign(message, { delivery_status: "failed", delivery_error: "Deleted before it was sent." });
    addActivity(ctx.ws, t, message.kind === "note" ? "note_deleted" : "message_deleted", { message_id: message.id }, userRef(db.meId));
    publish(ctx.ws, "message.updated", { ticket_id: t.id, message: tombstone(message) });
    if (message.kind === "reply") {
      refreshPreview(ctx.ws.messages, t);
      publish(ctx.ws, "ticket.updated", { ticket: t, changes: ["last_message_preview"] });
    } else {
      refreshLastNote(ctx.ws, t);
      publishTicketUpdated(ctx.ws, t, ["last_note"]);
    }
    return undefined;
  });
  post("/v1/tickets/:id/messages/:messageId/purge", (ctx) => {
    const t = ticket(ctx);
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    if (role !== "admin" && role !== "owner") throw forbidden();
    const message = ctx.ws.messages.find((m) => m.id === ctx.params.messageId && m.ticket_id === t.id);
    if (!message) throw notFound("Message");
    if (!message.deleted_at) throw invalid("delete the message before removing it for good");
    if (!message.purged_at) {
      Object.assign(message, { body_html: "", body_text: "", has_quoted: false, subject: "", attachments: [], ai_action: null, purged_at: nowIso() });
      delete ctx.ws.originals[message.id];
      addActivity(ctx.ws, t, "message_purged", { message_id: message.id }, userRef(db.meId));
      publish(ctx.ws, "message.updated", { ticket_id: t.id, message: tombstone(message) });
    }
    return message;
  });
  post("/v1/tickets/:id/messages/:messageId/restore", (ctx) => {
    const t = ticket(ctx);
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    if (role !== "admin" && role !== "owner") throw forbidden();
    const message = ctx.ws.messages.find((m) => m.id === ctx.params.messageId && m.ticket_id === t.id);
    if (!message) throw notFound("Message");
    if (message.sent_as_reply_id) throw invalid("this note was sent as a reply; it can't be restored");
    if (!message.deleted_at) throw invalid("this message is not deleted");
    if (message.purged_at) throw invalid("this message's content was removed for good");
    message.deleted_at = null;
    message.deleted_by = null;
    if (message.kind === "reply") {
      refreshPreview(ctx.ws.messages, t);
      publish(ctx.ws, "ticket.updated", { ticket: t, changes: ["last_message_preview"] });
    } else {
      refreshLastNote(ctx.ws, t);
      publishTicketUpdated(ctx.ws, t, ["last_note"]);
    }
    addActivity(ctx.ws, t, "message_restored", { message_id: message.id }, userRef(db.meId));
    publish(ctx.ws, "message.updated", { ticket_id: t.id, message });
    return message;
  });
  post("/v1/tickets/:id/messages/:messageId/retract", (ctx) => {
    const t = ticket(ctx);
    const message = ctx.ws.messages.find((m) => m.id === ctx.params.messageId && m.ticket_id === t.id);
    if (!message) throw notFound("Message");
    if (message.kind !== "reply" || message.direction !== "outbound" || message.author.type !== "user") throw invalid("only an agent's reply can be taken back");
    if (t.channel !== "chat") throw invalid("only a chat reply can be taken back; email is delivered when it is sent");
    if (message.delivery_status !== "none") throw invalid("this reply was also sent by email; it can't be taken back");
    const role = ctx.ws.members.find((m) => m.user_id === db.meId)?.role;
    if (message.author.user?.id !== db.meId && role !== "admin" && role !== "owner") throw forbidden();
    message.kind = "note";
    refreshPreview(ctx.ws.messages, t);
    refreshLastNote(ctx.ws, t);
    addActivity(ctx.ws, t, "reply_retracted", { message_id: message.id }, userRef(db.meId));
    publish(ctx.ws, "ticket.updated", { ticket: t, changes: ["last_message_preview", "last_note"] });
    publish(ctx.ws, "message.updated", { ticket_id: t.id, message });
    return message;
  });
  get("/v1/tickets/:id/activities", (ctx) => {
    const t = ticket(ctx);
    const list = ctx.ws.activities.filter((a) => a.ticket_id === t.id).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    return { data: list, next_cursor: null };
  });
  get("/v1/messages/:id/original", (ctx) => {
    const m = ctx.ws.messages.find((x) => x.id === ctx.params.id);
    const t = m && findTicket(ctx.ws, m.ticket_id);
    if (!m || !t || !canSeeTicket(ctx.ws, t)) throw notFound("Message");
    return { full_html: ctx.ws.originals[m.id] ?? m.body_html };
  });

  post("/v1/attachments", (ctx) => {
    const file = ctx.form?.get("file");
    if (!(file instanceof File)) throw invalid("file is required");
    if (file.size > 25 * 1024 * 1024) throw new HttpError(413, "too_large", "Files can be up to 25 MB");
    const a: Attachment = { id: uuid(), filename: file.name, content_type: file.type || "application/octet-stream", size_bytes: file.size, inline: false, url: URL.createObjectURL(file) };
    db.attachments.push(a);
    return respond(201, a);
  });
  get("/v1/attachments/:id", (ctx) => {
    const a = db.attachments.find((x) => x.id === ctx.params.id);
    if (!a) throw notFound("Attachment");
    return respond(302, undefined, { location: a.url });
  });

  get("/v1/search", (ctx) => {
    const q = (ctx.query.get("q") ?? "").trim().toLowerCase();
    if (!q) return { tickets: [], contacts: [], articles: [], wiki_pages: [] };
    const ws = ctx.ws;
    // The address's own tickets first (contracts/api.md "Search"), then the rest; 8 in all.
    const found = sortTickets(ws.tickets.filter((t) => matches(ws, t, { q }, db.meId)), "last_message_at", "desc");
    const tickets = [...found.filter((t) => addressMatch(ws, t, q)), ...found.filter((t) => !addressMatch(ws, t, q))].slice(0, 8);
    const contacts = ws.contacts
      .filter((c) => [c.name, c.email ?? "", ...(c.emails ?? []), c.company?.name ?? ""].join(" ").toLowerCase().includes(q) || (!!addressQuery(q) && contactAddresses(ws, c.id).some((a) => addressHit(a, q))))
      .slice(0, 5);
    const articles = ws.articles.filter((a) => (a.title + " " + a.excerpt).toLowerCase().includes(q)).slice(0, 5);
    return { tickets, contacts, articles, wiki_pages: searchWiki(ws, q, 5) };
  });

  get("/v1/reports/overview", (ctx) => reports(ctx));
  get("/v1/reports/agents", (ctx) => agentReports(ctx));
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

/** A group's stable share of the workspace's volume: weights normalised to 1. */
function shares<K extends string | null>(keys: K[], weight: (k: K) => number): Map<K, number> {
  const w = keys.map((k) => Math.max(0.05, weight(k)));
  const sum = w.reduce((a, b) => a + b, 0) || 1;
  return new Map(keys.map((k, i) => [k, w[i] / sum]));
}

function reports(ctx: Ctx): ReportsOverview {
  const ws = ctx.ws;
  const toRaw = ctx.query.get("to");
  const fromRaw = ctx.query.get("from");
  const to = toRaw ? new Date(toRaw) : new Date();
  const from = fromRaw ? new Date(fromRaw) : new Date(to.getTime() - 29 * DAY);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime()) || from > to) throw invalid("from must be before to");
  // team_id (a team, or "none") and brand_id narrow every figure. Private teams count too.
  const teamF = (ctx.query.get("team_id") ?? "").trim();
  const brandF = (ctx.query.get("brand_id") ?? "").trim();
  if (teamF && teamF !== "none" && !ws.teams.some((t) => t.id === teamF)) throw invalid("team_id must be a team of the workspace or none");
  if (brandF && !ws.brands.some((b) => b.id === brandF)) throw invalid("brand_id must be a brand of the workspace");
  // assignee_id: one member's tickets. A member who is not an admin may only name themselves.
  const personF = (ctx.query.get("assignee_id") ?? "").trim();
  if (personF && !ws.members.some((m) => m.user_id === personF)) throw invalid("assignee_id must be a member of the workspace");
  if (personF && personF !== db.meId && !isAdmin(ws, db.meId)) throw forbidden();
  const agentShares = [0.27, 0.22, 0.21, 0.18, 0.12];
  const personShare = personF ? (agentShares[db.users.findIndex((u) => u.id === personF)] ?? 0.05) : 1;
  // mailbox_id (a mailbox, or "none") narrows every figure to the tickets that reply from it.
  const mailboxF = (ctx.query.get("mailbox_id") ?? "").trim();
  if (mailboxF && mailboxF !== "none" && !ws.mailboxes.some((m) => m.id === mailboxF)) throw invalid("mailbox_id must be a mailbox of the workspace or none");
  const mailboxShare = shares([...ws.mailboxes.map((m) => m.id), "none"], (k) => (k === "none" ? 0.3 : 0.4 + hash(k)));
  const teamKeys: (string | null)[] = [...ws.teams.map((t) => t.id), null];
  const teamShare = shares(teamKeys, (k) => (k === null ? 0.55 : 0.35 + hash(k)));
  const brandShare = shares(
    ws.brands.map((b) => b.id),
    (id) => (ws.brands.find((b) => b.id === id)?.is_default ? 3 : 0.4 + hash(id) * 0.4),
  );
  const factor =
    (teamF ? (teamShare.get(teamF === "none" ? null : teamF) ?? 0) : 1) *
    (brandF ? (brandShare.get(brandF) ?? 0) : 1) *
    (mailboxF ? (mailboxShare.get(mailboxF) ?? 0) : 1) *
    personShare;
  const live = ws.tickets.filter((t) => !t.spam && !ws.deletedTickets.has(t.id) && OPENISH_REPORT.includes(t.status));
  const openOf = (team: string | null | undefined, brand: string | undefined) =>
    live.filter(
      (t) =>
        (team === undefined || (t.team_id ?? null) === team) &&
        (brand === undefined || t.brand_id === brand) &&
        (!mailboxF || (mailboxF === "none" ? !t.mailbox_id : t.mailbox_id === mailboxF)) &&
        (!personF || t.assignee?.id === personF),
    ).length;
  const teamArg = teamF ? (teamF === "none" ? null : teamF) : undefined;
  const brandArg = brandF || undefined;

  const by_day: ReportsOverview["by_day"] = [];
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  for (let d = start; d <= end && by_day.length < 400; d += DAY) {
    const date = new Date(d).toISOString().slice(0, 10);
    const dow = new Date(d).getUTCDay();
    const weekend = dow === 0 || dow === 6;
    const trend = 1 + ((d - start) / DAY) * 0.004;
    const base = (weekend ? 9 : 34) * trend;
    const created = Math.round(base * (0.75 + hash(date) * 0.5) * factor);
    const solved = Math.max(0, Math.round(created * (0.8 + hash(date + "s") * 0.3)));
    by_day.push({ date, created, solved });
  }
  const created = by_day.reduce((a, b) => a + b.created, 0);
  const solved = by_day.reduce((a, b) => a + b.solved, 0);
  const key = `${by_day[0]?.date}-${by_day.length}-${teamF}-${brandF}-${mailboxF}-${personF}`;
  const frp = (k: string) => Math.round(22 + hash(key + k) * 50);
  const group = (share: number, k: string, open: number) => ({
    created: Math.round(created * share),
    solved: Math.round(solved * share),
    open_now: open,
    first_response_p50_minutes: created * share >= 1 ? frp(k) : null,
  });
  const teamRows = teamKeys
    .filter((k) => teamArg === undefined || k === teamArg)
    .map((k) => {
      const share = teamArg === undefined ? (teamShare.get(k) ?? 0) : 1;
      return { team_id: k, ...group(share, `team${k}`, openOf(k, brandArg)) };
    })
    .filter((r) => r.created || r.solved || r.open_now)
    .sort((a, b) => b.created - a.created || b.open_now - a.open_now);
  const brandRows = ws.brands
    .filter((b) => brandArg === undefined || b.id === brandArg)
    .map((b) => {
      const share = brandArg === undefined ? (brandShare.get(b.id) ?? 0) : 1;
      return { brand_id: b.id, ...group(share, `brand${b.id}`, openOf(teamArg, b.id)) };
    })
    .filter((r) => r.created || r.solved || r.open_now)
    .sort((a, b) => b.created - a.created || b.open_now - a.open_now);
  return {
    created,
    solved,
    open_now: openOf(teamArg, brandArg),
    first_response_p50_minutes: created ? Math.round(38 + hash(key) * 30) : null,
    resolution_p50_minutes: solved ? Math.round(6 * 60 + hash(key + "r") * 240) : null,
    csat_avg: solved ? Math.round((4.3 + hash(key + "c") * 0.5) * 100) / 100 : null,
    csat_count: Math.round(solved * 0.31),
    sla_breached: Math.round(created * (0.03 + hash(key + "b") * 0.03)),
    by_day,
    by_channel: {
      email: Math.round(created * 0.68),
      chat: Math.round(created * 0.22),
      api: Math.round(created * 0.06),
      portal: created - Math.round(created * 0.68) - Math.round(created * 0.22) - Math.round(created * 0.06),
    },
    by_severity: {
      sev1: Math.round(created * 0.02),
      sev2: Math.round(created * 0.07),
      sev3: Math.round(created * 0.16),
      sev4: Math.round(created * 0.21),
      none: created - Math.round(created * 0.02) - Math.round(created * 0.07) - Math.round(created * 0.16) - Math.round(created * 0.21),
    },
    by_agent: solved
      ? agentShares
          .map((share, i) => {
            const u = db.users[i];
            return {
              user: { id: u.id, name: u.name, email: u.email, avatar_url: u.avatar_url },
              solved: personF ? solved : Math.round(solved * share),
              first_response_p50_minutes: frp(u.id),
            };
          })
          .filter((a) => !personF || a.user.id === personF)
          // Personal, as the agents report: a member who is not an admin gets their own row alone.
          .filter((a) => isAdmin(ws, db.meId) || a.user.id === db.meId)
      : [],
    by_team: teamRows,
    by_brand: brandRows,
  };
}

const OPENISH_REPORT: TicketStatus[] = ["open", "pending", "on_hold"];

/**
 * GET /v1/reports/agents: owners, admins and agents (with a team, its leads and members),
 * sharing the overview's volume. Online time is the member's own, whatever the filter. Only
 * admins see everyone's rows; other members get their own. A workspace with online time off
 * (settings.agent_online_time false) gets none.
 */
function agentReports(ctx: Ctx): ReportsAgents {
  // assignee_id picks the row, not the tickets: the member's figures stay as unfiltered.
  const person = (ctx.query.get("assignee_id") ?? "").trim();
  if (person && !ctx.ws.members.some((m) => m.user_id === person)) throw invalid("assignee_id must be a member of the workspace");
  if (person && person !== db.meId && !isAdmin(ctx.ws, db.meId)) throw forbidden();
  const ws = ctx.ws;
  const teamF = (ctx.query.get("team_id") ?? "").trim();
  const team = teamF && teamF !== "none" ? ws.teams.find((t) => t.id === teamF) : undefined;
  // settings.reports_team_members: a team names whose rows, each with the figures it has without it.
  const byPeople = !!team && ws.workspace.settings.reports_team_members === true;
  const query = new URLSearchParams(ctx.query);
  query.delete("assignee_id");
  if (byPeople) query.delete("team_id");
  const o = reports({ ...ctx, query });
  const staff = ws.members.filter((m) => m.role !== "viewer");
  const roster = staff.filter((m) => !team || team.members.some((x) => x.user_id === m.user_id && x.role !== "observer"));
  const weight = shares(
    (byPeople ? staff : roster).map((m) => m.user_id),
    (id) => 0.3 + hash(id),
  );
  const days = o.by_day.length;
  const key = `${o.by_day[0]?.date}-${days}-${byPeople ? "" : teamF}-${ctx.query.get("brand_id") ?? ""}`;
  const all = isAdmin(ws, db.meId);
  const off = ws.workspace.settings.agent_online_time === false;
  const data = roster.flatMap((m) => {
    const user = userRef(m.user_id);
    if (!user || (!all && m.user_id !== db.meId) || (person && m.user_id !== person)) return [];
    const h = (k: string) => hash(key + m.user_id + k);
    const share = weight.get(m.user_id) ?? 0;
    const solved = Math.round(o.solved * share);
    const assigned = Math.round(o.created * share * (0.95 + h("a") * 0.2));
    const perSolved = Math.round((1.4 + h("p") * 1.6) * 10) / 10;
    const replies = Math.round(solved * perSolved + assigned * 0.2);
    // About 2 to 7 hours online a weekday.
    const online = Math.round(days * (5 / 7) * 60 * (2 + hash(m.user_id + o.by_day[0]?.date + days) * 5));
    return [
      {
        user,
        assigned,
        solved,
        replies,
        notes: Math.round(replies * (0.15 + h("n") * 0.25)),
        replies_per_solved: solved ? perSolved : null,
        first_response_p50_minutes: assigned ? Math.round(18 + h("f") * 50) : null,
        handle_p50_minutes: solved ? Math.round(90 + h("h") * 420) : null,
        online_minutes: off ? null : online,
      },
    ];
  });
  data.sort((a, b) => b.solved - a.solved || b.replies - a.replies || a.user.name.localeCompare(b.user.name));
  return { data, online_time: off ? "off" : all ? "all" : "self" };
}

/** Used by the live simulator. */
export function customerReply(ws: WsData, t: Ticket, html: string) {
  addMessage(ws, t, { kind: "reply", direction: "inbound", html });
  if (t.assignee?.id === db.meId) notify(ws, "customer_replied", t, { contact: { name: t.contact?.name ?? "" } });
}

export function meRef() {
  return userRef(me().id);
}

/** A deleted message (or a note sent as a reply) as agents see it: who deleted it, not what it said. */
function tombstone(m: Message): Message {
  return m.deleted_at ? { ...m, body_html: "", body_text: "", has_quoted: false, attachments: [], ai_action: null } : m;
}

/** The ticket's preview, from the latest reply it still shows. */
function refreshPreview(messages: Message[], t: Ticket) {
  const last = messages
    .filter((m) => m.ticket_id === t.id && m.kind === "reply" && !m.deleted_at)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  t.last_message_preview = last ? last.body_text.slice(0, 200) : "";
}

/**
 * POST /v1/tickets with channel "chat": the team opens a chat with a contact the widget
 * knows (contracts/api.md "Tickets"), in the given widget, else the brand's first.
 */
function startChat(ctx: Ctx) {
  const ws = ctx.ws;
  const contact = ws.contacts.find((c) => c.id === s(ctx, "contact_id"));
  if (!contact) throw invalid("a chat needs contact_id, a contact who used the chat");
  if ((s(ctx, "kind") ?? "reply") !== "reply") throw invalid("a chat starts with a reply, not a note");
  if (s(ctx, "mailbox_id") || strArr(ctx.body.cc)?.length || strArr(ctx.body.bcc)?.length) throw invalid("mailbox_id, cc and bcc are for email");
  if (contact.blocked) throw invalid("this contact is blocked");
  if (!chatReachable(ws, contact)) throw new HttpError(422, "chat_unreachable", "The chat can't reach this contact. Send an email instead.");
  const body = s(ctx, "body_html") ?? "";
  const text = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!text) throw invalid("a chat starts with a message or a file");
  const brandId = s(ctx, "brand_id") ?? defaultBrand(ws)?.id;
  const widget = s(ctx, "widget_id") ? ws.widgets.find((w) => w.id === s(ctx, "widget_id")) : ws.widgets.find((w) => w.brand_id === brandId && w.settings.enabled !== false);
  if (!widget) throw invalid(s(ctx, "widget_id") ? "widget not found in this workspace" : "the brand has no chat widget turned on");
  if (widget.settings.enabled === false) throw invalid("this widget is turned off");
  // The subject is the first message's words when left empty, so it is not a patch field here.
  const p = readPatch({ ...ctx.body, subject: undefined });
  const teamId = s(ctx, "team_id") ?? null;
  const subject = (s(ctx, "subject") ?? "").trim() || (text.length > 80 ? `${text.slice(0, 79)}…` : text);
  const t = newTicket(ws, {
    subject,
    contact: contactRef(contact),
    channel: "chat",
    priority: p.priority,
    severity: p.severity ?? null,
    mailbox_id: null,
    assignee: userRef(s(ctx, "assignee_id")),
    team_id: teamId,
    brand_id: widget.brand_id,
    widget_id: widget.id,
    received_at: "",
    fields: p.fields ? mergeFields(ws, "ticket", {}, p.fields).next : {},
  });
  t.origin_mailbox_id = null;
  t.visitor_read_at = null;
  if (p.tags) applyPatch(ws, t, { tags: p.tags }, userRef(db.meId), false, personOpts(ws));
  contact.ticket_count++;
  publish(ws, "ticket.created", { ticket: t });
  addMessage(ws, t, { kind: "reply", direction: "outbound", html: body, user: userRef(db.meId), attachments: attachmentsFor(strArr(ctx.body.attachment_ids)) }, { status: p.status, actor: userRef(db.meId) });
  return respond(201, t);
}
