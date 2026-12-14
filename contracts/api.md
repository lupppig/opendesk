# REST API (`api.opendesk.sh/v1`)

The web app uses exactly this public API. The Go server (huma v2) generates the
OpenAPI 3.1 spec at `GET /v1/openapi.json`; that spec is the source of truth once
it exists, and this file is the contract the parts are built against.

## Conventions

- JSON, `snake_case`, timestamps RFC 3339 UTC, ids are UUID strings.
- Disabled product operations answer `403 feature_disabled` with `product` (`"tickets"` or `"mail"`)
  and `reason` (`"instance_disabled"`, `"plan"`, or `"workspace_disabled"`). Mail checks instance
  configuration, Collab entitlement, then the workspace flag in that order. Mail status/sidebar
  remain accessible; `GET /v1/collab` reports `reason: "disabled" | "plan" | "workspace_disabled" | null`
  with the same precedence (contracts/collab.md). Stored data and connections are retained.
  While Tickets is off (`product: "tickets"`, `reason: "workspace_disabled"`) every route tagged Tickets or
  Reports, the customer portal's sign-in and request routes (its brand config stays readable) and the chat
  widget's conversation and upload routes answer `403 feature_disabled`, for members, API keys, customers and
  visitors alike, so no ticket of the workspace is read, created or changed. Public help center articles and
  the widget's session and config stay available. Stored tickets are retained and return when Tickets is on.
  Inbound email, phone events, WhatsApp deliveries and support channel commands are still accepted and stored (the
  `inbound_emails`, `phone_inbound_events`, `whatsapp_inbound_events` and `support_channel_inbound_events` rows,
  deduplicated as always) but change no ticket: their jobs snooze (no attempt used, ten minutes at a time) and the
  rows stay pending, visible to operations as scheduled jobs. Turning Tickets on wakes every held job, oldest first,
  so each becomes its ticket, reply or call entry exactly once. Linking a support channel identity is not ticket work
  and is not held. A suspended workspace's WhatsApp deliveries are acknowledged and dropped, as its phone events are.
- Errors: RFC 9457 problem+json `{ "status", "title", "detail", "code"?, "product"?, "reason"?, "errors"? }`.
  `code` is a stable machine string (`invalid_credentials`, `mfa_required`, `forbidden`,
  `not_found`, `conflict`, `rate_limited`, `validation_failed`). A suspended workspace answers
  `403 workspace_suspended` on every workspace route, and a suspended account `403 account_suspended`
  to every sign-in (contracts/admin.md). A workspace that requires two-factor authentication answers
  `403 two_factor_required` on every workspace route to a member whose account has neither TOTP nor a
  passkey ("Workspace security").
- Responses carry no `$schema` member, so a client can send an object it read back as a PATCH
  body; request bodies refuse unknown members (`422 validation_failed`).
- Lists: `?limit=` (default 50, max 100) and `?cursor=`; response
  `{ "data": [...], "next_cursor": "..." | null }`.
- Workspace-scoped routes need `OD-Workspace: <id>` (agents) or an API key. An `OD-Workspace` the caller is not a member of (or that no longer exists) is treated as absent: `400 workspace_required`, the same answer either way.
- PATCH bodies: an omitted or `null` member is left unchanged. Clear an optional reference with `""`
  (mailbox `team_id`, KB article `collection_id`) unless the route documents `null` (ticket PATCH, contact `company_id`).
  A relationship list is similarly preserved when omitted; routes that support clearing it document an
  explicit empty array (for example, routing-rule `skill_ids`).
- Idempotency: `Idempotency-Key` header (1..255 printable ASCII) on authenticated POST routes, kept 24h per
  workspace and principal. A retry with the same key, route and body replays the stored response with
  `Idempotent-Replayed: true`; a different body or route is `422 idempotency_key_reused`, a retry while the first
  is running `409 idempotency_in_progress`. `5xx`, `429`, streamed and >1 MiB responses are not stored. Not
  applied to `/v1/auth/*`, `/v1/me/password`, `/v1/me/passkeys/register/*`, `/v1/realtime/token`, inbound, Stripe, widget and public routes.
- Rate limits: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` headers.
- Roles: `owner` > `admin` > `agent` > `viewer`. Viewers read only. Settings routes
  (mailboxes, members, api keys, webhooks, automations, sla, business hours, assignment, triage, widget settings, labels, label groups, custom fields, workspace images) need `admin`.
- API key scopes: `tickets:read`, `tickets:write`, `contacts:read`, `contacts:write`,
  `kb:read`, `kb:write`, `changelog:read`, `changelog:write`, `wiki:read`, `wiki:write`, `settings:read`, `settings:write`, `realtime`, `collab:draft`. A key
  with `collab:draft` acts in Collab as the member who created it, while they are a member
  (contracts/collab.md "AI drafts").

## Resource shapes

```ts
// Pictures (see "Profile pictures and logos"). avatar_url is null when there is no picture: show initials.
type AvatarSource = "upload" | "oauth" | "gravatar" | "domain" | "widget";
type User = { id: string; email: string; name: string; avatar_url: string | null; avatar_source: AvatarSource | null; email_verified: boolean; totp_enabled: boolean;
  time_format: "auto" | "12h" | "24h" /* the clock times are shown in, in the app and in notification emails; "auto" (the default) follows the browser's language and region in the app and is 24-hour in emails */;
  inbox_layout: "split" | "list" /* the inbox on a wide screen: "split" (the default) puts the list beside a preview of the focused ticket, "list" shows the list alone and a click opens the ticket */; created_at: string };
type UserRef = { id: string; name: string; email: string; avatar_url: string | null };
type Workspace = { id: string; name: string; slug: string; widget_key: string /* the default brand's first widget */; settings: WorkspaceSettings; mail_available: boolean /* effective Mail availability after instance, plan, and workspace settings */; mail_disabled_reason?: "instance_disabled" | "plan" | "workspace_disabled"; avatar_url: string | null /* workspace logo */; avatar_source: "upload" | null;
  images: { help_center_logo: string | null; help_center_favicon: string | null /* the default brand's */; widget_avatar: string | null; widget_launcher: string | null /* the default brand's first widget's */; /* the AI agent's picture is its bot's (contracts/bots.md) */ };
  require_two_factor: boolean /* members reach the workspace only once their account has TOTP or a passkey ("Workspace security") */; created_at: string };
// settings.help_center_enabled, help_center_title, brand_color and locale are kept in step with the default brand
// (contracts/teams.md): a PATCH here updates it, and a PATCH of the default brand's help center updates them.
type WorkspaceSettings = { tickets_enabled?: boolean /* default true; controls ticketing for this workspace */; mail_enabled?: boolean /* default true; combined with instance and plan availability in Workspace.mail_available */; pages_enabled?: boolean /* default true; Pages (contracts/pages.md), the workspace's own flag */; brand_color?: string; timezone?: string; help_center_enabled?: boolean; help_center_title?: string; csat_enabled?: boolean;
  auto_assign?: AssignMode /* the workspace default; see "Assignment" */; new_ticket_notify?: NewTicketNotify /* read here, set through /v1/assignment; see "Assignment" */; chat_assign?: AssignMode; chat_assign_skill_id?: string | null /* read here, set through /v1/assignment as chat_mode and chat_skill_id; see "Assignment" */; locale?: string /* BCP 47 default for customer-facing pages (help center, CSAT, widget); "" = the visitor's browser */; locale_fixed?: boolean /* default false; true: those pages always use locale (a brand's own, else the workspace's), whatever the visitor's browser: the help center renders only it, without a language menu or ?lang= */;
  gravatar?: boolean /* default false: look up contact pictures on Gravatar (sends a hash of the contact's email to Gravatar) */;
  domain_logos?: boolean /* default true: fetch company logos from the company's website */;
  label_creation?: "anyone" | "admins" /* default "anyone": applying an unknown label name creates it; "admins": only admins (and keys with settings:write) may, others get 422 unknown_label */;
  message_delete?: "off" | "own" | "all" /* default "own": which messages agents may delete: "own" their own internal notes, "all" any agent's notes and replies, "off" none (admins any message), unless an agent has their own rule (Member.message_delete); see DELETE /v1/tickets/{id}/messages/{messageId} */;
  collab_ticket_replies?: boolean /* default true: with Collab, members may answer email tickets from their own mail accounts (contracts/collab.md "Answering tickets") */;
  collab_ticket_reply_to?: "address" | "mailbox" /* default "address": where answers to such a reply go when it names no Reply-To: the address's own reply-to (else the address), or the ticket's reply address */;
  undo_send_seconds?: 0 | 5 | 10 | 20 | 30 /* default 5: the app holds an agent's reply on an email (or any other non-chat) ticket this long before it POSTs it, with Undo (back into the composer) and Turn into internal note; nothing reaches the server until then, so the API itself never delays; 0 sends at once. The mail composer holds a send for the same window (contracts/collab.md "Drafts", Undo send) */;
  undo_send_chat_seconds?: 0 | 5 | 10 | 20 | 30 /* default 0: the same for replies on chat tickets, which go at once unless set */;
  note_required_statuses?: ("pending" | "on_hold" | "solved" | "closed")[] /* default none: a person or an API key sets a ticket to one of these only with a note saying why (`note` on PATCH and bulk, `422 note_required` without it); the note is saved as an internal note by the caller. A reply or note that carries `status` is its own explanation, and automations, merges and system jobs are not asked. Snoozing sets a ticket on hold, so it asks too */;
  send_and_finish_button?: boolean /* default false: the app's composer shows "Send and solve" (or "Send and close" when solved is labelled Closed; a custom finish label) as a segment before Send rather than only in its menu, in the same words as the ticket header's finish button; display only */;
  agent_online_time?: boolean /* default true: heartbeats count toward each member's online time and the agents report shows it ("Agents report"); false records none, deletes the online time recorded so far (agent_presence), and the report answers online_time "off" */;
  reports_team_members?: boolean /* default false: in the reports a team is its people. With a team id, the overview also counts the tickets assigned to the team's leads and members (not its observers) and lists only them in by_agent, and the agents report answers their rows alone with the figures they have without the filter ("Agents report"). team_id=none keeps its meaning */;
  ticket_number_in_subject?: boolean /* default true: emails sent to customers carry the ticket number in their subject as "[#n]" (replies, automatic answers, surveys). false sends subjects without it, and a customer's reply is matched to its ticket by the thread's headers ("Threading"). An email that follows no earlier email of the ticket (no In-Reply-To: the first on a ticket an agent opened, or an automatic answer or survey on a ticket with no email yet) keeps "[#n]" when the Message-ID it reaches the customer with is not one opendesk records, so the answer to it is never left without a way back: sent through Microsoft Graph (which stamps its own), through Amazon SES as the platform mailer (which replaces it), or through Gmail by a send-only grant (which cannot read the sent message back; for automatic answers and surveys, which are not stored, any Gmail grant). SMTP sends our Message-ID as written. The number stays in the app, the API and the ticket.number variable. A tag already in a subject an agent or template wrote is sent as written */;
  severity_enabled?: boolean /* default true: tickets have a severity beside their priority. false is for teams that rank tickets by priority alone: the app leaves severity out (ticket properties, list rows, filters and sort, views, bulk actions, automation conditions and actions, triage fields, the reports' severity card), and AI never sets or proposes one (triage, procedure runs, Ollie's tools, the MCP server's tools; contracts/ai.md). Tickets keep the severity they have; the API still reads, writes and filters it, and automations that use it keep running */;
  snooze_hides?: boolean /* default false. true: a snoozed ticket leaves the ticket lists and their counts until it wakes, as in Gmail. GET /v1/tickets leaves it out unless the request sets snoozed (true or any) or q; the counts leave it out of every folder, team and view and count it in snoozed; the app lists it in a Snoozed folder. false: a snoozed ticket stays in every list as on hold */;
  snooze_presets?: SnoozePreset[] /* at most 8: the times the app's snooze menu offers, in this order, beside a date and time picked by hand; absent or [] (a PATCH with [] restores them): in 1 hour, in 4 hours, tomorrow at 09:00, next week at 09:00. The app works each out on the agent's own clock when the menu opens; the API stores only the list */;
  status_labels?: Partial<Record<TicketStatus, DisplayOverride>>; priority_labels?: Partial<Record<Priority, DisplayOverride>> /* display only; the API values never change */ };
type SnoozePreset = { kind: "hours"; hours: number /* 1..168: the top of the hour at least this many hours away */ }
  | { kind: "days"; days: number /* 1..365 */; time: string /* "HH:mm", 24-hour: that many days from today at this time */ }
  | { kind: "week"; time: string /* "HH:mm": next Monday (a week on, on a Monday) at this time */ };
type DisplayOverride = { label?: string /* 1..40, no < > */; color?: LabelColor; hidden?: boolean /* status_labels only: left out of the menus agents pick a status from (a ticket in it keeps it; the API, automations and snooze still set it); never open or solved; finishing always sets solved, including when its display label is Closed */ };
type Membership = { workspace: Workspace; role: Role; suspended: boolean /* an instance admin suspended it: its routes answer 403 workspace_suspended (contracts/admin.md) */;
  two_factor_required: boolean /* the workspace requires two-factor authentication and this account has none yet: its routes answer 403 two_factor_required ("Workspace security") */ };
type Role = "owner" | "admin" | "agent" | "viewer";
type Member = { user: UserRef & { avatar_source: AvatarSource | null }; role: Role;
  availability: Availability /* what the member set */; presence: Availability /* availability, or "away" when auto-away applies */;
  max_open_tickets: number | null /* auto-assignment cap on open + pending tickets; null = no cap */; open_tickets: number;
  message_delete: "off" | "own" | "all" | null /* an agent's own delete rule over settings.message_delete (an admin may grant "all", replies included); null follows the workspace */;
  profile: MemberProfile /* title, phone, pronouns, personal signature (contracts/templates.md) */;
  last_seen_at: string | null; created_at: string;
  two_factor?: boolean /* the member's account has TOTP or a passkey. Only GET /v1/members for an admin or owner carries it; agents, viewers, API keys and member events leave it out */ };
type Availability = "online" | "away" | "offline";
type Invitation = { id: string; email: string; role: Role; expires_at: string; created_at: string; invited_by: UserRef | null };
type Team = { id: string; name: string; member_ids: string[]; created_at: string }; // full shape, brands, widgets, routing and private teams: contracts/teams.md

type Contact = { id: string; email: string | null; emails: string[] /* extra addresses, beside the primary email ("Contact emails") */; name: string; phone: string; avatar_url: string | null; avatar_source: AvatarSource | null; company: CompanyRef | null; external_id: string | null; notes: string; custom: Record<string, unknown>; tags: TagRef[]; fields: FieldValues; blocked: boolean; ticket_count: number; chat_reachable: boolean /* a chat the team starts reaches them in some brand's widget, by the rule of POST /v1/tickets "Starting a chat"; a chat of one brand needs it in that brand */; verification: ContactVerification /* whether they proved who they are ("Contact verification") */; created_at: string; updated_at: string };
type ContactRef = { id: string; email: string | null; name: string; avatar_url: string | null };
type Company = { id: string; name: string; domain: string; external_id: string | null /* the workspace's own id for the account in its product, unique per workspace; the widget's verified identify links a contact to the company by it, and creates the company with it under a valid company_hash */; avatar_url: string | null /* logo */; avatar_source: "upload" | "domain" | null; notes: string; custom: Record<string, unknown>; tags: TagRef[]; fields: FieldValues; contact_count: number; created_at: string; updated_at: string };
type CompanyRef = { id: string; name: string; domain: string; avatar_url: string | null };

type TicketStatus = "open" | "pending" | "on_hold" | "solved" | "closed";
type Priority = "low" | "normal" | "high" | "urgent";
type Severity = "sev1" | "sev2" | "sev3" | "sev4"; // business impact, sev1 the most severe; a ticket may have none
type Channel = "email" | "chat" | "api" | "portal" | "phone" | "whatsapp"; // phone: a ticket a call opened (contracts/phone.md); whatsapp: one a customer's WhatsApp message opened (contracts/whatsapp.md)
type TicketSkill = { id: string; name: string }; // a workspace skill required by this ticket's matched route
type Ticket = {
  id: string; number: number; alias: string | null /* optional, workspace-unique reference; not an authorization token */; subject: string; status: TicketStatus; priority: Priority; severity: Severity | null; channel: Channel;
  mailbox_id: string | null; contact: ContactRef | null; assignee: UserRef | null; team_id: string | null;
  tags: TagRef[]; required_skills: TicketSkill[] /* fixed when the ticket is created; automatic assignment requires every one, while manual assignment remains available */; fields: FieldValues; sla: { policy_id: string; first_response_due_at: string | null; resolution_due_at: string | null; breached: boolean; paused_at: string | null /* set while the clock is paused, see "SLA pause" */; paused_seconds: number /* time paused before the current pause; the due dates already moved by it */ } | null;
  first_responded_at: string | null; solved_at: string | null; snoozed_until: string | null;
  last_message_at: string; last_customer_message_at: string | null; waiting_since: string | null /* the customer's first unanswered public message; null once anyone (or the AI agent) replied */; unanswered_count: number /* the customer's public messages since the last outbound public reply; 0 once replied */; last_message_preview: string;
  last_note: { id: string; preview: string /* the note's text, whitespace collapsed, up to 200 characters */; author: { type: "user" | "api"; name: string; user: UserRef | null }; created_at: string; edited_at: string | null } | null /* the newest internal note a member or an API key wrote on the ticket itself: never a side conversation's message, an automation's or Ollie's note, a deleted note or one sent as a reply. Read from the messages each time, so an edit, a deletion or a merge shows at once; a change publishes ticket.updated with last_note in changes. The team's alone: the widget, the customer portal and every public route leave it out */; message_count: number;
  spam: boolean; csat: { score: number; comment: string } | null; custom: Record<string, unknown>;
  visitor_read_at: string | null /* chat: when the visitor last read it in the widget (the team's replies after it are their unread); null until they do */;
  ai_activity: AIActivity | null /* what a bot is doing on the ticket right now; null when nothing runs (contracts/agent.md "Working on a ticket") */;
  created_at: string; updated_at: string;
};
type AIActivity = { run_id: string; kind: "triage" | "reply" | "action" | "procedure" | "summary"; label: string /* the procedure's name or the action's title, else "" */; bot: { id: string; name: string; avatar_url: string; look: BotLook } | null /* the bot that runs (contracts/bots.md); null for Ollie */; started_at: string };
type Message = {
  id: string; ticket_id: string; kind: "reply" | "note"; direction: "inbound" | "outbound";
  author: { type: "contact" | "user" | "system" | "api"; user: UserRef | null; contact: ContactRef | null;
    bot: { id: string; name: string; avatar_url: string; look: BotLook } | null /* the bot an AI reply was sent as, or the bot the API key that wrote it speaks as (contracts/bots.md) */;
    api_key: { id: string; name: string } | null /* the API key that wrote it (type "api"); null otherwise, and in what customers receive */ };
  body_html: string; body_text: string; has_quoted: boolean /* an original to open: an inbound email's full text, or the copy of an email we sent as it went out */; subject: string;
  from_email: string; from_name: string; to: string[]; cc: string[]; bcc: string[];
  attachments: Attachment[]; delivery_status: "none" | "pending" | "sent" | "failed" | "bounced"; delivery_error: string;
  delivery_meta?: Record<string, unknown>; // what the provider reported (contracts/whatsapp.md "Delivery receipts and send outcomes"): a WhatsApp message carries provider_status ("sent" | "delivered" | "read" | "failed"), provider_error, provider_error_code (a number) and the approved template it went out with under whatsapp_template; delivery_status stays "sent" once delivered or read. Email, and every other channel, leaves this out
  ai: boolean; // a reply from the widget AI agent (contracts/agent.md)
  ai_action: AIAction | null; // an action the agent asks the visitor to confirm (contracts/agent.md "Visitor actions"); public
  ai_rating: "up" | "down" | null; // the visitor's rating of an agent reply (contracts/agent.md "Ratings")
  reply_to: string; // inbound email: the Reply-To it named when that differs from from_email, else ""
  reply_address: string; // inbound email: where replies to it go instead of from_email (its reply_to, at the same organisation as from_email, from a sender that passed authentication; "Inbound email"), else ""
  auth_failed: boolean; // inbound email: its From failed DMARC at a trusted receiving server ("Inbound email"); shown as unverified
  form_sender: string; // inbound email: the trusted contact form address it came through (from_email is then the visitor), else ""
  received_at: string; // inbound email: the address of ours it was written to (its mailbox's address or an alias, lowercased; contracts/teams.md "Routing"), else ""
  // reply_to, reply_address, auth_failed, form_sender and received_at are for agents: the widget and public events always carry "", "", false, "" and "".
  thread_id: string | null; // the third-party thread a note belongs to ("Threads"), else null; public views always carry null
  from_account: { account_id: string; email: string; reply_to: string } | null; // an email reply sent from a member's own Collab address (contracts/collab.md "Answering tickets"): the account, the address and the Reply-To it asked for ("address", "mailbox" or an address); else null; public views always carry null
  created_at: string; edited_at: string | null; // edited_at is set only when an internal note was edited
  deleted_at: string | null; deleted_by: UserRef | null; purged_at: string | null; // a marker: a deleted message, or a note sent as a reply (then when and by whom); only admins get its content, until it is purged
  sent_as_reply_id: string | null; // a note sent as a reply: a marker pointing at the reply; its own words are kept, hidden like a deleted message's
};
// Related tickets: a link between two tickets that stay separate. One row read from either side; `ticket_id` is the ticket the list is of, `related` the other ticket, null when it is in a private team the caller cannot see. A deleted ticket is left out and comes back on restore; a merge moves its links to the target and drops the one between the two.
type Relation = { id: string; ticket_id: string; related: { id: string; number: number; subject: string; status: TicketStatus; channel: Channel } | null; actor_type: "user" | "ai" | "api"; created_by: string | null; created_at: string };
type Attachment = { id: string; filename: string; content_type: string; size_bytes: number; inline: boolean; url: string };
type Activity = { id: string; ticket_id: string; actor: { type: string; user: UserRef | null; api_key: { id: string; name: string } | null /* type "api": the key that made the change (data.api_key_id); null for an older entry or a deleted key */ }; type: string; data: Record<string, unknown>; created_at: string };
// activity types: status_changed{from,to, reason?: "sender_unverified" | "thread_replied" | "reply_not_delivered", message_id?} (with "sender_unverified", from equals to: a reply that failed sender checks left the status where it was, actor "system"; "thread_replied": an answer in a third-party thread opened a pending or on-hold ticket, actor "system"; "reply_not_delivered": a reply that bounced or could not be sent opened a pending, on-hold or solved ticket, actor "system") priority_changed{from,to} severity_changed{from: Severity | null, to: Severity | null} alias_changed{from: string | null, to: string | null} assigned{from,to,via?: "round_robin"|"load_balanced"|"triage"|"previous_ticket"|"chat", previous_ticket_id?, previous_ticket_number? /* via "previous_ticket": the closed ticket a follow-up took its assignee from; both null when it is in another, private team */, mode?: AssignMode /* via "chat" */} (actor "system", or "ai" for via "triage") team_changed{from,to,via: "agent"|"automation"|"api"|"triage"|..., mailbox_from?, mailbox_to? /* the reply address switched with the team */} brand_changed{from,to} mailbox_changed{from,to} /* the reply address */ tagged{tag} untagged{tag} sla_breached{kind} merged{into, into_number /* null when the target is in another, private team */, via?: "import" /* actor "system": an import's sync followed the source's merge */} csat_received{score} linked{link_id,url,title,provider} unlinked{url,title,provider} linked_ticket{relation_id,ticket_id,number,subject} unlinked_ticket{relation_id,ticket_id,number,subject} /* on both tickets, each naming the other; the last three are null when the other is in another, private team, as a merge's into_number is */ contact_changed{from,to, reason?: "customer_answered"} /* each {id, name} (the name, else the email) or null; "customer_answered": actor "system", someone outside answered a ticket whose contact was a workspace address or the sender of a copy of mail written to them (Inbound email) */ follow_up_skipped{message_id, reason: "no_mailbox"} /* actor "system": a chat reply was not emailed to the away visitor, contracts/teams.md "Chat follow-up" */
// thread_started{thread_id, subject, to} thread_closed{thread_id, subject} thread_reopened{thread_id, subject} ("Threads"); note_edited{message_id} and note_deleted{message_id} record internal note changes without the note text; reply_retracted{message_id} records a chat reply taken back from the customer; message_deleted{message_id}, message_restored{message_id} and message_purged{message_id} record deletions of messages other than notes; note_sent_as_reply{message_id, reply_id} records a note sent as the reply written from it; deleted{} and restored{} record the ticket put in the trash and brought back (an automation's delete carries its automation_id and automation_name)
// field_changed{key, name, from, to} (one per custom field; from/to are FieldValue | null)
// call{CallData} (actor "system", contracts/phone.md "Timeline"): one per phone call, updated in place as the call moves on (activity.updated)
// AI (actor.type "ai", contracts/ai.md): ai_triaged{category,sentiment,language,priority,severity,via,model?,engine?}; AI changes carry {via, model?: "jev", confidence?: number} ai_answered{message_id,sources,tools,procedures} ai_procedure_ran{procedure_id,name,automation_id,automation_name,tools,writes,outcome,steps}; a procedure run's changes carry {via: "procedure", procedure_id, procedure_name, automation_id} ai_action{action_id,tool,status} ai_skipped{reason: "contact_limit" | "monthly_cap" | "no_balance", bot?, bot_id?} ai_handoff{bot?,bot_id?,rule?: "agent" | "visitor_request" | "reply_limit" | "needs_human",reason?} (actor "ai" or "contact")

// Labels ("tags" in the API). See "Labels and custom fields" below.
type LabelColor = "gray" | "red" | "orange" | "amber" | "yellow" | "lime" | "green" | "teal" | "cyan" | "blue" | "indigo" | "violet" | "purple" | "pink" | "rose";
type LabelScope = "tickets" | "contacts" | "companies";
type Tag = {
  id: string; name: string; color: LabelColor; description: string; group_id: string | null; position: number;
  archived: boolean; applies_to: LabelScope[]; usage: { tickets: number; contacts: number; companies: number };
  created_at: string; updated_at: string;
};
type TagRef = { id: string; name: string; color: LabelColor; group_id: string | null }; // embedded in tickets, contacts, companies
type TagGroup = { id: string; name: string; color: LabelColor | null; exclusive: boolean; position: number; tag_count: number; created_at: string; updated_at: string };

// Custom fields. Values live under `fields` on Ticket, Contact and Company, keyed by CustomField.key.
type FieldEntity = "ticket" | "contact" | "company";
type FieldType = "text" | "long_text" | "number" | "select" | "multi_select" | "date" | "checkbox" | "url" | "email" | "user";
type FieldOption = { id: string; label: string; color: LabelColor };
type CustomField = {
  id: string; entity: FieldEntity; key: string; name: string; type: FieldType; options: FieldOption[];
  required_on_solve: boolean; description: string; position: number; archived: boolean; created_at: string; updated_at: string;
};
type FieldValue = string | number | boolean | string[];
type FieldValues = Record<string, FieldValue>; // only keys with a value; a cleared field is absent
type FieldFilter = { key: string; op: FieldOp; value: string };
type FieldOp = "eq" | "ne" | "contains" | "not_contains" | "gt" | "gte" | "lt" | "lte" | "any" | "all" | "none" | "set" | "not_set";

type SavedReply = { id: string; title: string; shortcut: string; body_html: string; team_id: string | null /* offered only on that team's tickets */; created_at: string; updated_at: string };
type View = { id: string; name: string; shared: boolean; filters: TicketFilters; position: number; team_id: string | null /* shared with that team's members; shared is then false */; section: string | null /* the sidebar heading it shows under, with the other views that name it */; icon: ViewIcon | null /* what the sidebar shows beside the name; null: the default icon */; section_icon: ViewIcon | null /* its section's icon (PATCH /v1/view-sections), the same on every view that names the section; null: none */ };
type ViewIcon = { kind: "emoji" | "icon" | "text"; value: string /* emoji: one emoji; icon: a name of the list (internal/helpdesk/resources/view_icons.go, the web app's web/src/components/tickets/viewIcons.ts); text: one or two letters or digits */; color: LabelColor | null /* tints an icon or text; always null for an emoji */ };
type TicketFilters = { status?: TicketStatus[]; priority?: Priority[]; severity?: (Severity | "none")[] /* "none": no severity */; assignee?: "me" | "none" | string; team_id?: "mine" | "none" | string /* comma-separated team ids, mine (the caller's teams) and none: tickets of any of them */; team_not?: string /* same values as team_id: tickets of none of them; a ticket without a team is kept unless none is listed */; brand_id?: string; widget_id?: string; mailbox_id?: string; mailbox_not?: string /* comma-separated mailbox ids: tickets whose reply address is none of them */; contact_not?: string /* comma-separated contact ids: tickets whose contact is none of them; a ticket without a contact is kept */; company_not?: string /* comma-separated company ids: tickets whose contact belongs to none of them; a ticket whose contact has no company is kept */; received_at?: string /* the address a ticket was first written to */; tag?: string /* comma-separated label names (a name never contains a comma), case-insensitive: tickets carrying any of them; one name is one label */; tag_not?: string /* comma-separated label names: tickets carrying none of them */; untagged?: boolean /* tickets carrying no label */; channel?: Channel; channel_not?: Channel[] /* tickets on none of them */; q?: string; fields?: FieldFilter[] /* max 20, ANDed */ }; /* every filter is ANDed with the others; lists take at most 50 values */
type SlaPolicy = { id: string; name: string; priority: Priority | null; team_id: string | null /* only that team's tickets; null = any */; first_response_minutes: number; resolution_minutes: number;
  business_hours: boolean /* count only open business hours (default false): the team's own hours, else the workspace's */;
  pause_while_waiting: boolean /* stop the clock while a ticket is pending or on hold (default false), see "SLA pause" */; enabled: boolean; position: number };

// Triage, assignment and setup (see "Triage, assignment and onboarding").
type AssignMode = "none" | "round_robin" | "load_balanced";
type AssignmentRule = { target_type: "mailbox" | "team"; target_id: string; mode: AssignMode };
type NewTicketNotify = "auto" | "everyone" | "leads" | "off";
type Assignment = { mode: AssignMode /* = settings.auto_assign */; rules: AssignmentRule[]; auto_away_minutes: number /* 0 = off */;
  new_ticket_notify: NewTicketNotify /* = settings.new_ticket_notify; empty or unknown reads as "auto" */;
  followup_keeps_assignee: boolean /* = settings.followup_keeps_assignee, default false: a customer's follow-up of a closed ticket is created assigned to that ticket's assignee; see "Assignment" */;
  chat_mode: AssignMode /* = settings.chat_assign; default "none" */; chat_skill_id: string | null /* = settings.chat_assign_skill_id; null when unset or the skill is gone */ };
type TriageField = "priority" | "severity" | "labels" | "team";
type DecisionEngine = { provider: "typesafe" /* Jev, direct or through OpenRouter */ | "llm" | "none"; model: string /* "jev-latest", "~typesafe/jev-latest", or the LLM fast model */; connected: boolean };
type TriageSettings = { auto_triage: boolean; fields: TriageField[]; assign_after_triage: boolean;
  threshold: number /* 0.5..0.99, default 0.7: confidence at or above it applies a decision, below it leaves a suggestion */;
  engine: DecisionEngine /* the workspace's: Jev on its own TypeSafe or OpenRouter key when it has one (contracts/ai.md "Provider per workspace"), else the instance's */; available: boolean /* triage can run: AI or a decision engine is configured and AI is on for the workspace */ };
type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
type BusinessHours = { enabled: boolean; timezone: string /* the workspace timezone */; schedule: Record<Weekday, { start: string; end: string }[]> /* "HH:MM", 24h */; holidays: { date: string /* YYYY-MM-DD */; name: string }[] };
type OnboardingStepId = "connect_mailbox" | "invite_teammate" | "upload_photo" | "install_widget" | "publish_article" | "setup_triage" | "create_label" | "try_ollie" | "setup_ai_agent"
  | "connect_mail_account" | "share_mail_account";
type OnboardingStep = { id: OnboardingStepId; title: string; description: string; done: boolean; href: string /* app path */; requires: "admin" | "agent" };
type Onboarding = { steps: OnboardingStep[]; done_count: number; total: number; dismissed: boolean };
type AgentSetupStepId = "ai_on" | "identity" | "knowledge" | "tools" | "playground" | "widget" | "answers_on" | "email_answers";
type AgentSetup = { steps: { id: AgentSetupStepId; title: string; description: string; done: boolean; optional: boolean; href: string }[];
  done_count: number; total: number; complete: boolean };  // GET /v1/ai/agent/setup; counts required steps
type OAuthClientInfo = { name: string; uri: string; redirect_host: string; local: boolean /* loopback redirect */ };
type OAuthRequest = { id: string; client: OAuthClientInfo; scopes: string[]; expires_at: string;
  workspaces: { id: string; name: string; role: Role; scopes: string[] /* requested ∩ role */ }[] };
type AIClientConnection = { id: string; client: OAuthClientInfo; user: UserRef; mine: boolean; scopes: string[];
  created_at: string; last_used_at: string | null };
type Automation = { id: string; name: string; trigger: "ticket_created" | "customer_replied" | "agent_replied" | "ticket_updated" | "call_ended" /* contracts/phone.md "Automations" */ | "time" /* "Time automations" below */; match: "all" | "any" /* how conditions join: all must hold (default, and what a write without it keeps), or one is enough; no groups; with no conditions the rule always runs; a time automation is always all */; conditions: Condition[]; actions: Action[]; enabled: boolean; position: number; run_count: number };
type Condition = {
  field: "subject" | "body" | "from_email" | "channel" | "mailbox_id" | "priority" | "severity" | "status" | "tag" | "sentiment" | "ai_decide" | "assignee_id" | "team_id" | "brand_id" | "widget_id" | "received_at" | `field.${string}` | `contact.field.${string}`
    | "call_outcome" | "call_direction" | "call_missed_reason" | "call_time" | "call_line" | "call_tag" // call_ended only (contracts/phone.md)
    | "hours_since_update" | "hours_since_status" | "hours_since_customer_reply" | "hours_since_agent_reply"; // time only: gt/lt with a whole number of hours, "1".."8760" ("Time automations")
  op: "contains" | "not_contains" | "equals" | "not_equals" | "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "any" | "all" | "none" | "set" | "not_set";
  value: string; // up to 500 characters; any/none on a text field: a phrase list (below)
  question?: string; // ai_decide only: a yes/no question, 3..300 characters of plain text
}; // subject, body, from_email, received_at, tag also take any ("contains any of") and none ("contains none of"): value holds phrases, one per line, each trimmed, empty lines dropped, stored that way; 1..100 phrases of up to 500 characters, 5000 characters in all; case-insensitive like contains; tag any holds when a label contains a phrase, tag none when no label does; other built-in fields refuse them. severity: equals/not_equals with a Severity or "none"; ai_decide: gt/lt with value a probability 0.01..0.99 (contracts/ai.md "Automations"); sentiment: equals/not_equals only; assignee_id, team_id, widget_id: equals/not_equals with an id of the workspace or "none"; brand_id: equals/not_equals with a brand id; received_at (the address the first email was written to): equals/not_equals/contains/any/none, case-insensitive; eq = equals, ne = not_equals. field.<key>: a ticket custom field, contact.field.<key>: the ticket contact's; ops per field type (below)
type Action = { type: "set_status" | "set_priority" | "set_severity" /* value Severity, or "" to clear */ | "assign_user" /* value a member id, or "none" to take the assignee off */ | "assign_replier" /* the agent who wrote the run's reply (an agent's new ticket starts with theirs); skipped when there is none: customer messages, notes, automation, API and AI replies, a run about no message */ | "assign_team" | "add_tag" | "remove_tag" | "send_reply" | "add_note" | "mark_spam" | "delete_ticket" /* soft-deletes the ticket; the run's later steps, automations and notifications skip it */ | "merge_into_open_ticket" /* ticket_created only; value the window in days, "1".."30", "" stores "7"; below */ | "ai_triage" | "set_field" | "set_reply_address" /* value a mailbox id of the ticket's brand; skipped when removed or of another brand */ | "run_procedure" /* value a procedure id (contracts/agent.md "Procedures"); Ollie runs it on the ticket in a job; not on ticket_updated (contracts/ai.md "Automations") */ | "send_webhook" /* value a webhook id of the workspace (422 otherwise); one automation.webhook delivery to that webhook alone, whatever its events, on every trigger; contracts/events.md "Automation webhooks" */ | "forward_email" /* a side conversation forwarding the customer's email ("Automation forwards" below); value an optional note above it */; value: string; field?: string /* set_field: the ticket field key */; same_subject?: boolean /* merge_into_open_ticket only, stored; default true */; to?: string[] /* forward_email only: 1..20 addresses, lower case, none of the workspace's mailbox addresses or aliases (422) */; include_attachments?: boolean /* forward_email only, stored; default true */ };
// Automation forwards: a forward_email action starts a side conversation ("Threads") as POST /v1/tickets/{id}/threads with
// forward_message_id does, by actor automation (thread_started carries automation_id and automation_name, created_by null),
// from the ticket's reply address, with subject "Fwd: <the email's subject>" and the note filled as a thread's text
// (contracts/templates.md). It forwards the run's message when it is a customer email (ticket_created, customer_replied),
// else the ticket's latest customer email; include_attachments sends the email's own files along as far as 20 files and
// 25 MB allow. Its email is automatic mail (Auto-Submitted: auto-generated); answers come back into the side conversation
// and run no automation. Skipped, and logged, when the ticket has no customer email, when the run is about a side
// conversation's message, when the ticket cannot send (no address), and for each address that is the workspace's own, on
// the inbound domain or the email's own sender; with none left nothing is sent. // assign_team records routed {via: "automation"}
type Mailbox = {
  id: string; name: string; email: string; display_name: string;
  inbound_kind: "forwarding" | "imap" | "google" | "microsoft"; outbound_kind: "smtp" | "google" | "microsoft" | "system";
  forwarding_address: string; config: { imap_host?: string; imap_port?: number; imap_username?: string; imap_tls?: "tls" | "starttls" | "none"; smtp_host?: string; smtp_port?: number; smtp_username?: string; smtp_tls?: "tls" | "starttls" | "none"; oauth_email?: string;
    oauth_grant?: "send" | "sync" | "api" /* read-only: what the Google or Microsoft connection may do; send = send only (gmail.send, Mail.Send), sync = read the inbox over IMAP and send, api = read the inbox through the Gmail API or Microsoft Graph and send through them (the Collab OAuth client, "Reading the inbox directly"); absent without a connection */;
    oauth_client?: "collab" /* read-only: the connection's tokens belong to the Collab OAuth client (an api grant); absent = the mailbox client */;
    provider_mark_read?: boolean; provider_archive_on_solve?: boolean; provider_label?: boolean /* tidy-up in Gmail or Outlook, only for a mailbox that reads its inbox through the provider's API ("Reading the inbox directly"); absent = off, the default */;
    sync_start?: "recent" | "new" /* where the first sync of a mailbox that reads its inbox (over IMAP, or through the Gmail API or Microsoft Graph) starts: recent (default) = the last 7 days of the inbox, at most 200 emails; new = only mail that arrives from then on, for history brought over by an import. It applies when the mailbox starts reading its inbox (connecting, or moving to another account or IMAP server); a changed UIDVALIDITY, or a Gmail history or Graph delta the provider no longer keeps, later reads the last 7 days again */ };
  team_id: string | null; signature_html: string; auto_reply_enabled: boolean; auto_reply_subject: string; auto_reply_html: string;
  ai_answers: boolean /* Ollie answers emails to this mailbox, default false (contracts/agent.md "Email") */; ai_answers_mode: "draft" | "send" /* default "draft" */;
  ai_answers_outside_hours: boolean /* only outside business hours, while business hours are on; default false */;
  bot_id: string | null /* the bot the AI agent answers as (contracts/bots.md); null = the default bot; PATCH checks it is a bot of the workspace */;
  status: "active" | "error" | "disabled"; last_error: string; last_synced_at: string | null;
  last_received_at: string | null /* when mail last arrived by any route (forwarding, IMAP, the Gmail and Microsoft APIs), filtered mail included; the app warns when an active, receiving address had none for 7 days, or none a day after it was added */; created_at: string;
  receiving: "ok" | "imap_off" /* read-only: imap_off while the mailbox receives over IMAP and that is off for its workspace: inbound_kind imap while neither the instance has MAILBOX_IMAP on nor the workspace has Collab, or a google or microsoft sync connection while MAILBOX_IMAP is off; it is kept, not polled, until PATCHed to forwarding. A mailbox that reads through the provider's API (oauth_grant api) is ok; while its workspace lacks Collab it is kept with status error and a last_error that says so */;
  sending: "ok" | "system_off" /* read-only: system_off while the mailbox sends through the platform mailer (outbound_kind system) and the instance has MAILBOX_SYSTEM_SEND off; it sends nothing until PATCHed to smtp or connected to Google or Microsoft */;
  brand_id: string /* contracts/teams.md */; aliases: string[] /* up to 20 addresses that deliver into this mailbox */;
  alias_teams: Record<string, string> /* an alias to the team its new tickets go to instead of team_id (contracts/teams.md "Routing") */;
  alias_settings: Record<string, AliasSettings> /* every alias, keyed lowercased: its own identity (contracts/teams.md "Aliases") */;
  provider_send_as: { readable: boolean /* the Google connection may read Gmail's send-as list: a sync or api grant, not a send grant */;
    checked_at: string | null; addresses: { email: string; display_name: string; verified: boolean }[] /* Gmail's send-as addresses other than the account's own */ } | null /* Google mailboxes, admins and keys with settings:read only; null otherwise */;
  from_name_format: string /* up to 80; {agent} {agent_first} {team} {brand} {mailbox}; default "{agent} at {mailbox}" */;
  private: boolean /* read-only: its team is private, so only that team's members send from it */;
  personal_replies: { enabled: boolean | null; reply_to: "address" | "mailbox" | null; accounts: "any" | "shared" | "domain" } /* replies on its tickets from members' own Collab addresses (contracts/collab.md "Answering tickets"): null follows the workspace's collab_ticket_replies / collab_ticket_reply_to; accounts: any, shared accounts only, or addresses at its own or an alias's domain */;
  trusted_form_senders: string[] /* admins only (others read []): website contact forms, exact addresses or "@domain", at most 50 ("Inbound email") */;
  keep_automatic_mail: boolean /* default false: mail marked automatic is taken in instead of ignored, and nothing automatic answers it ("Inbound email") */;
  reply_all: boolean /* default false: a new reply in the reply box of its tickets starts as Reply all, the Cc holding the other recipients of the customer's latest email (never the workspace's own addresses, aliases or forwarding addresses, the writer's, the contact's, or an address the reply already goes to or hides); the agent can remove them or switch back to a plain reply, and a restored draft keeps its own recipients. Nothing changes on the server: a reply goes to the To, Cc and Bcc it is sent with */;
  imap_folders: string[] /* the IMAP folders a mailbox that reads over IMAP (generic IMAP, or a Google or Microsoft sync) takes mail from, in the order it reads them; [] (the default) reads INBOX alone. Admins and API keys with settings:read; [] for others */;
  imap_sent_folder: string /* the IMAP folder a copy of each email the mailbox sends is kept in, as a mail client does; "" (the default) keeps none. Only for a mailbox that reads over IMAP and sends over SMTP or through opendesk (Google and Microsoft keep their own copy). Admins and API keys with settings:read; "" for others */;
};
type AliasSettings = {
  display_name: string /* up to 64; "" = the mailbox's display_name: the From name's {mailbox} and {{ mailbox.name }} */;
  signature_html: string /* design allowlist, template variables, up to 64 KB; "" = none of its own */;
  brand_id: string | null /* new tickets written to the alias take this brand; null = the mailbox's */;
  send_as: "verified" | "unverified" | "unknown" /* whether replies go out From the alias (contracts/teams.md "Aliases") */;
  send_as_by: "provider" | "admin" | "" /* who decided: Gmail's list or Microsoft's refusal, or an admin; "" while unknown */;
};
type KbCollection = { id: string; name: string; slug: string; description: string; position: number; article_count: number; brand_id: string | null /* the brand whose help center shows it; null = every brand */ };
type KbArticle = { id: string; collection_id: string | null; title: string; slug: string; excerpt: string; body_html: string; status: "draft" | "published"; author: UserRef | null; views: number; published_at: string | null; updated_at: string;
  brand_id: string | null /* null = every brand. An article in a collection with a brand belongs to the collection's brand */;
  path: string /* its address on a help center, after the help center's own: /c/<collection slug>/<slug>, or /a/<slug> in no collection */ };
// A changelog entry: a product update the help center publishes at /changelog ("Changelog" below).
type ChangelogEntry = { id: string; title: string /* 1..200 */; slug: string /* unique in the workspace */;
  excerpt: string /* plain text, up to 300; derived from the body unless written */; body_html: string /* sanitized rich text, up to 200 KB */;
  categories: string[] /* up to 5 names, each up to 32 characters, such as "New", "Improved", "Fixed"; compared without case */;
  status: "draft" | "published";
  published_at: string | null /* the date it carries: set when first published unless given. A published entry dated in the future is scheduled: public pages, feeds and lists show it from then */;
  author: UserRef | null /* public routes leave out the email */; brand_id: string | null /* the brand whose help center shows it; null = every brand */;
  created_at: string; updated_at: string };
type ApiKey = { id: string; name: string; prefix: string; scopes: string[]; last_used_at: string | null; expires_at: string | null; created_at: string; created_by: UserRef | null;
  bot_id: string | null /* the bot the key speaks as on tickets ("API keys" below); null: it writes as itself */;
  record_requests: boolean /* every request the key makes is recorded, kept 90 days ("API keys" below) */;
  error_count_24h: number | null /* recorded failures in the last 24 hours, null when recording is off */ };
type ApiKeyRequest = { id: string; created_at: string; method: string; path: string; query: string /* secret-looking parameters masked */; status: number; duration_ms: number;
  idempotency_key: string; replayed: boolean /* an idempotent replay */; ticket: { id: string; number: number | null } | null /* the ticket the path or the answer named */;
  ticket_ref: string /* the ticket as the path named it: an id or a number, as written */; message_id: string | null; contact_id: string | null };
type ApiKeyRequestDetail = ApiKeyRequest & { request_id: string; ip: string; user_agent: string; content_type: string; request_size: number;
  request_body: string | null /* single-ticket shared writes only; secrets masked; incomplete/over 64 KB replaced by *** */; request_truncated: boolean;
  response_body: string | null /* the answer to a failed request (400 and up), up to 8 KB */; response_truncated: boolean };
type Webhook = { id: string; url: string; description: string; events: string[]; header_names: string[]; enabled: boolean; created_at: string };
type WebhookDelivery = { id: string; event_id: string; event_type: string; status: "pending" | "succeeded" | "failed"; attempts: number; response_code: number | null; duration_ms: number | null; created_at: string };
type AuditLog = { id: string; actor: { type: "user" | "api_key" | "system"; user: UserRef | null; api_key_id: string | null }; action: string; entity_type: string; entity_id: string | null; data: Record<string, unknown>; ip: string; created_at: string };
type Notification = { id: string; type: "assigned" | "new_ticket" /* data {channel, contact?: {id, name}}: a new ticket nobody is assigned to, see "Assignment" */ | "mentioned" | "customer_replied" | "thread_replied" /* data {message_id, thread_id, subject, preview, from: {name, email}}: someone outside the team answered a third-party thread on a ticket assigned to you */ | "sla_breached" | "scheduled_reply_failed" /* data {reason}: a reply you scheduled did not go out and is your draft again, see "Reply drafts" */ | "reply_not_delivered" /* data {message_id, to, reason}: a reply you wrote, or one on a ticket assigned to you, bounced or could not be sent */ | "ai_handoff" | "ai_cap_reached" | "ai_balance_low" | "ai_balance_out" | "auto_recharge_failed" | "ai_key_failed" | "team_joined" /* data {team_id, team: {id, name, private}, user: {id, name}, by}: an admin joined a team you lead (a private one to see its tickets) */ | "import_finished" /* data contracts/imports.md: a history import you started completed, failed or needs new credentials */ | "support_channel_unhealthy" /* data {connection_id,name,provider,status,detail}: a provider connection stayed unhealthy for 15 minutes; owners and admins */ | "collab_assigned" | "collab_mention" /* Collab conversations, contracts/collab.md "Notifications" */ | "wiki_mention" | "wiki_comment" | "wiki_reminder" /* wiki pages, contracts/wiki.md */; ticket: { id: string; number: number; subject: string } | null; data: Record<string, unknown>; read_at: string | null; created_at: string };
type Device = { id: string; platform: "ios"; name: string; app_version: string; environment: "production" | "sandbox";
  muted_types: string[]; current: boolean /* bound to the caller's session */; created_at: string; last_push_at: string | null };
// Notification preferences ("Notification preferences and emails" below). Channels per type, per workspace;
// the email schedule and the pause are the account's, across workspaces.
type NotificationChannels = { email: boolean; push: boolean /* the phone */; desktop: boolean /* the desktop app, or a browser that allowed notifications */ };
type NotificationTypePrefs = NotificationChannels & { type: Notification["type"]; group: "tickets" | "team" | "mail" | "wiki" | "ai_billing" | "workspace"; defaults: NotificationChannels;
  urgent: boolean /* may be emailed before a cooldown ends ("Pacing" below) */ };
type NotificationPacing = { delay_minutes: number; cooldown_minutes: number[]; quiet_reset_minutes: number; urgent_gap_minutes: number;
  urgent_per_day: number; per_hour: number; per_day: number; active_minutes: number } /* this instance's pacing, NOTIFY_EMAIL_* */;
type NotificationPreferences = {
  email_cadence: "instant" | "hourly" | "daily" | "off"; digest_hour: number /* 0..23, daily digest, in timezone */;
  timezone: string /* IANA, e.g. "Europe/Budapest"; "UTC" until the app sends one */; paused_until: string | null;
  email: string /* where notification emails go */; email_verified: boolean /* notification emails go to a confirmed address only */;
  delay_minutes: number /* how long an unread notification waits before "instant" emails it */; pacing: NotificationPacing;
  unsubscribed_at: string | null /* an email's unsubscribe link turned off email from this workspace; resubscribe undoes it */;
  types: NotificationTypePrefs[] /* the types the caller can receive in this workspace: owners and admins also get the ai_billing and workspace groups */;
  teams: { id: string; name: string; notify: boolean }[] /* the teams the caller leads or works in (not observes), by name; notify false: they hear nothing of its tickets nobody has ("Assignment") */ };
// Notification.data: assigned {by, actor_type, actor?: {id, name}, channel} (channel: the ticket's; the app pops a chat up, see "Assignment"); mentioned {message_id, by, actor?: {id, name}, preview};
// new_ticket {channel, contact?: {id, name}}; customer_replied {message_id?, preview?, contact?: {id, name}}; sla_breached {kind}; scheduled_reply_failed {reason: "merged" | "not_visible" | "cannot_send_from" | "member_gone" | "refused" | "failed"} (the draft's `send_error`; ticket null for "not_visible"); reply_not_delivered {message_id, to, reason} (an email reply that bounced (`delivery_status` "bounced") or could not be sent ("failed"): `to` its recipients, else the ticket contact's address, comma separated, `reason` its `delivery_error`. It goes to the member who wrote it and to the ticket's assignee; a reply by Ollie, a bot, an API key or the system goes to the assignee alone, and nobody hears of one on a ticket nobody has, or of a reply deleted before it went out. A pending, on-hold or solved ticket is open again, with `status_changed` reason "reply_not_delivered"; a closed ticket stays closed); ai_handoff {via: "ai" | "contact", contact?: {id, name}}; ai_cap_reached {cap_usd} (ticket null; the widget agent reached `widget_monthly_cap_usd`, once a month to owners and admins); ai_balance_low {remaining_usd}, ai_balance_out {remaining_usd} (US dollars), auto_recharge_failed {reason} (ticket null; owners and admins, contracts/billing.md "Auto-recharge"); ai_key_failed {provider: "openrouter" | "openai" | "anthropic", reason: "rejected" | "no_funds"} (ticket null; the workspace's own AI key failed, at most once an hour to owners and admins, contracts/ai.md "Provider per workspace"); import_finished {import_id, source, source_name, account, status: "completed" | "failed" | "needs_credentials", tickets, updated, articles, failed, error} (ticket null; to the admin who started the import, contracts/imports.md); support_channel_unhealthy {connection_id,name,provider,status,detail} (ticket null; once per unhealthy episode to owners and admins, contracts/support-channels.md); collab_assigned {thread_id, account_id, by, subject, actor?: {id, name}}, collab_mention {thread_id, comment_id, by, subject, preview, reply_to?, actor?: {id, name}} (ticket null; with reply_to, a reply to your comment; contracts/collab.md); wiki_mention {page_id, page_title, by, actor?: {id, name}, preview, thread_id?, comment_id?} (ticket null; a mention in a page's body, or in a comment on it when thread_id and comment_id are set), wiki_comment {page_id, page_title, by, actor?: {id, name}, preview, thread_id, comment_id} (ticket null; a new comment or reply on a page you follow, or in a thread you wrote in), wiki_reminder {page_id, page_title, reminder_id, remind_at, label} (ticket null, no actor; a reminder you set in a page is due; contracts/wiki.md). A wiki notification opens `/wiki/<page_id>`, with `?comment=<thread_id>` when it is about a comment.
// Mentions in note HTML: <span data-type="mention" data-id="<user_id>">@Name</span> (also data-mention="<user_id>"), or "@<full name or email>" in text.
```

#### Messages to many customers

A member sends one message to the contacts a People selection names: a ticket for each, so a reply lands in that
customer's own ticket and no customer sees another's address, all with one label so the team can follow the replies.
`POST /v1/contacts/message` records it (`contact_messages`, the customers it reaches in `contact_ids`) and a job
(`helpdesk.contact_message`) makes the tickets 20 at a time, 2 seconds apart, so a send of 1000 takes a few minutes and
spares the address's sending limits. Each run's args carry the index it starts from (`next_index`); a run that finds the
message elsewhere (a retry of a run that went through) does nothing, so one chain of jobs follows a message. The job
runs as the member who sent it, with the checks of that moment: a member who left, was suspended or lost the agent role, or an address that was removed, ends the send with `state: "cancelled"`
and the reason in `last_error`. Each ticket is made in a savepoint: a customer whose ticket cannot be made is counted in
`failed` and the rest go on. Contacts deleted or blocked after it was recorded are not skipped again; their ticket is made
or fails like any other. One sends at a time per workspace: another start answers `409 message_in_progress`.

```ts
type ContactMessage = { id: string; subject: string; label: string; status: "open" | "pending" | "solved";
  state: "sending" | "done" | "cancelled"; mailbox_id: string | null /* null once the address was removed */; created_by: string | null;
  total: number /* customers it reaches */; sent: number /* tickets made so far */; failed: number; last_error: string;
  skipped: { no_email?: number; blocked?: number } /* left out when it was made */; created_at: string; finished_at: string | null };
```

`contact_message.updated` (contracts/events.md) tells the member who sent it how it stands after each step.

## Endpoints

### Auth and account (owner: backend-core)
| method | path | body → response |
| --- | --- | --- |
| GET | `/v1/auth/config` | → `{ providers: [{id:"google"|"microsoft"|"github"|"oidc", name}], password_login: bool, signup_enabled: bool, passkeys: bool, turnstile_site_key: string \| null, native: {app_attest: bool, push: "direct"\|"relay"\|"off", relay_url: string \| null}, web_push_key: string \| null }`. `passkeys` is true when passkey sign-in is available; `native` is for the native apps (`contracts/native.md`): `app_attest` when `APP_ATTEST_APP_IDS` is set, `push` from the APNs key / `PUSH_RELAY_URL`, `relay_url` only with `push: "relay"`; `web_push_key` is the VAPID public key browsers subscribe with (`contracts/native.md` "Web Push") |
| POST | `/v1/auth/register` | `{email,password,name,turnstile_token?,app_attest?,invite_token?}` → `{access_token, expires_in, user}` + the account's refresh cookie, `od_rt_<user id hex>` (native requests: `refresh_token` in the body, no cookie). `409 too_many_accounts` when the browser already holds 5 other accounts (see "Several accounts" below). `409 email_taken` (the address's owner is emailed about the attempt, at most 3 times a day). With signup off, only a valid `invite_token` for the same email may register (`403 signup_disabled`); an invite token also marks the email verified |
| POST | `/v1/auth/login` | `{email,password,turnstile_token?,app_attest?}` → `{access_token, expires_in, user, change_password?}` or `{mfa_required:true, mfa_token}`. `change_password: true` (here, or from `/v1/auth/mfa` after the code): the password is in the breached list or shorter than the rules now ask; the app asks for a new one |
| POST | `/v1/auth/mfa` | `{mfa_token, code}` → `{access_token, expires_in, user, redirect_to?, change_password?}`. `code` is a 6-digit TOTP code or a recovery code (`xxxx-xxxx-xxxx-xxxx`) |
| POST | `/v1/auth/refresh` | `{user_id?}` with the account's cookie, or `{refresh_token}` in the body when there is no cookie → `{access_token, expires_in, user}`. Rotates only that account's refresh token (native requests get the new `refresh_token` in the body). Without `user_id`, the account this browser used most recently. A refused refresh (`401 unauthenticated`) clears only that account's cookie |
| POST | `/v1/auth/accounts` | cookies → `{accounts: [{user: {id, name, email, avatar_url}, memberships: [{workspace: {id, name, slug, avatar_url}, role}]}]}`: the accounts this browser is signed in to, in the order they were added. Rotates nothing; accounts whose session ended are left out and their cookies cleared. Native requests get `[]` |
| POST | `/v1/auth/logout` | `{user_id?, all?, refresh_token?}` → 204. Signs out of the access token's account (else `user_id`'s, else the body token's session): revokes the session (and its push devices), closes its sockets, clears only that account's cookie. `{all: true}` signs out of every account in this browser |
| POST | `/v1/auth/password/forgot` | `{email, turnstile_token?, app_attest?}` → 204 always |
| POST | `/v1/auth/password/reset` | `{token, password, app_attest?}` → 204. A native request's `app_attest` proof is verified when sent (action `password_reset`); the emailed token is the gate |
| POST | `/v1/auth/app-attest/challenge` | `{}` → `{challenge}`: 32 random bytes, base64url, single use, 5 minutes. 60 per IP per hour. `404 app_attest_off` without `APP_ATTEST_APP_IDS` |
| POST | `/v1/auth/app-attest/keys` | `{key_id (base64), attestation (base64 CBOR), challenge}` → 204. Verifies Apple's attestation over `SHA256(challenge)` and stores the key; the challenge is spent either way. `400 invalid_attestation` (also for a key attested before). 20 per IP per hour |
| POST | `/v1/auth/email/verify` | `{token}` → 204 |
| POST | `/v1/auth/email/resend` | → 204 |
| GET | `/v1/auth/oauth/{provider}/start?redirect_to=&popup=&client=native&code_challenge=` | → 302 to provider. `redirect_to` is the app path to land on after sign-in (e.g. `/inbox/mine`), returned by exchange/link; the callback itself goes to `/auth/callback`. `popup` (16..64 of `[A-Za-z0-9_-]`, ignored otherwise and for native) marks a sign-in the web app runs in a popup window: the callback then goes to `/auth/popup?code=` or `?error=`, with `&popup=<id>`, which hands the code to the waiting tab (`window.opener`, else a same-origin `BroadcastChannel`) and finishes the sign-in itself when no tab answers. `client=native` with `code_challenge` (`BASE64URL(SHA256(verifier))`, 43 chars) starts a native sign-in (`contracts/native.md`); a missing or malformed challenge answers `opendesk://auth/callback?error=invalid_request` |
| GET | `/v1/auth/oauth/{provider}/callback` | → 302 to `APP_URL/auth/callback?code=<one-time>` or `?error=` (`APP_URL/auth/popup?…&popup=<id>` for a popup flow, read from the verified state only); for a flow started with `client=native` (read from the verified state only), to `opendesk://auth/callback?code=` or `?error=` |
| POST | `/v1/auth/oauth/exchange` | `{code, code_verifier?}` → `{access_token, expires_in, user, redirect_to?}` or `{mfa_required, mfa_token, redirect_to?}` or `{link_required: true, link_token, email, redirect_to?}` when the provider's verified email belongs to an existing password account. A code issued to a native flow needs `code_verifier` (S256, compared in constant time): `400 invalid_code` otherwise, and the code is spent. Unknown or spent codes: `400 invalid_token` |
| POST | `/v1/auth/oauth/link` | `{link_token, password}` → same as exchange (tokens or `mfa_required`). Binds the provider identity after the account password is presented; `401 invalid_credentials` on a wrong password (the link token stays usable for 10 min) |
| POST | `/v1/auth/passkey/login/begin` | `{}` → `{options: PublicKeyCredentialRequestOptionsJSON, passkey_token}`. Discoverable (no `allowCredentials`), so no email is needed and conditional UI works. `passkey_token` is single use, 5 min |
| POST | `/v1/auth/passkey/login/finish` | `{passkey_token, credential: AuthenticationResponseJSON}` → same as `/v1/auth/login` (`{access_token, expires_in, user}` + refresh cookie). A user-verified passkey is a complete multi-factor sign-in (the session counts as having passed 2FA); without user verification an account with 2FA on answers `{mfa_required:true, mfa_token}`. `401 invalid_credentials` for every refused attempt (unknown passkey, bad signature, spent or wrong token, sign counter not advancing) |
| POST | `/v1/auth/totp/setup` | → `{secret, otpauth_url}`. Needs a sign-in within 12 hours (`403 reauth_required`) |
| POST | `/v1/auth/totp/enable` | `{code}` → `{recovery_codes: string[]}` |
| POST | `/v1/auth/totp/disable` | `{code}` → 204 |
| GET | `/v1/me` | → `{user: User, memberships: Membership[]}` |
| PATCH | `/v1/me` | `{name?, avatar_url?, time_format?, inbox_layout?}` → `User`. `time_format` and `inbox_layout` are account-wide, across workspaces; another value is `422`. `avatar_url` is a picture to copy: an https URL fetched and processed server-side (asynchronously; `member.updated` follows), `""` removes the picture |
| PUT | `/v1/me/avatar` | multipart `file` (PNG, JPEG, GIF or WebP, at most 5 MB) → `User` with `avatar_source: "upload"`. Audit `user.avatar_updated` |
| DELETE | `/v1/me/avatar` | → `User` with no picture; the next Google or GitHub sign-in brings the provider picture back. Audit `user.avatar_removed` |
| POST | `/v1/signature-images` | multipart `file` (PNG, JPEG, GIF or WebP, at most 5 MB) → 201 `{url, width, height}`: a picture for a signature's `<img>`; 200 with the caller's own when they uploaded the same picture before (same `sha256`), which stores nothing. Any member of the workspace, signed in (an API key is `403`); 60 an hour and 200 kept per member and workspace (`422 too_many_images`). Stored as a PNG of at most 600 px on its longer side, its shape kept, in the `images` of the caller (`owner_type` user, `slot` `signature`); `url` is its `GET /v1/images/{id}`. The image sweep (every 5 minutes) marks it `in_signature_at` once a saved signature of the workspace names it (a member's, team's, mailbox's, address's, Collab account's or Collab address's `signature_html`, migration 000777); from then on emails may show it, so it stays while the caller is a member of the workspace. One no saved signature named is removed a day after its upload (picking it again starts the day again); once the caller leaves the workspace or deletes their account, theirs are removed as soon as no saved signature names them. Never replaced |
| POST | `/v1/me/heartbeat` | → 204. Marks the user seen (auto-away). The web app sends it every 2 minutes while a tab is visible, the iPhone app every 5 while open. With `OD-Workspace` it also counts toward the member's online time there ("Agents report"), unless the workspace's `settings.agent_online_time` is false |
| POST | `/v1/me/password` | `{current_password, new_password}` → 204 |
| GET | `/v1/me/sessions` / DELETE `/v1/me/sessions/{id}` | paginated `[{id, user_agent, ip, created_at, last_used_at, current, client: "web"\|"desktop"\|"ios"}]` / revoke (deletes the session's push devices) |
| POST | `/v1/me/devices` | `{platform: "ios", token?, relay_token?, environment: "production"\|"sandbox", app_version, name}` → `Device`. Exactly one of `token` (hex APNs token, `push: "direct"`) or `relay_token` (`push: "relay"`); the other mode answers `422 push_unavailable`. Upserts by token and binds the device to the calling session, which keeps one device (a new token replaces the old). Audit `push_device.registered` |
| GET | `/v1/me/devices` | → `Device[]` (not paginated; devices of live sessions) |
| PATCH | `/v1/me/devices/{id}` | `{muted_types?: string[]}` (notification types, at most 32) → `Device`. Mutes on that phone only, on top of the `push` channel of the notification preferences |
| DELETE | `/v1/me/devices/{id}` | → 204. Audit `push_device.removed`. Other users' devices answer `404` |
| GET | `/v1/me/passkeys` | paginated `Passkey[]`, newest first. `Passkey = {id, name, created_at, last_used_at: string \| null, backed_up: bool}` |
| POST | `/v1/me/passkeys/register/begin` | `{}` → `{options: PublicKeyCredentialCreationOptionsJSON, passkey_token}` (resident key required, user verification preferred, no attestation, the account's passkeys in `excludeCredentials`). Same gate as owner-level operations (`403 mfa_required`, `403 reauth_required`); `409 passkey_limit` at 25 passkeys |
| POST | `/v1/me/passkeys/register/finish` | `{passkey_token, credential: RegistrationResponseJSON, name?}` → 201 `Passkey`. `name` defaults to `"Passkey"`. `400 invalid_passkey` when the token is spent, expired or from another session, or the credential does not verify; `409 passkey_exists` |
| PATCH | `/v1/me/passkeys/{id}` | `{name}` → `Passkey` |
| DELETE | `/v1/me/passkeys/{id}` | → 204. Needs the second factor (when on) and a sign-in within 12 hours, like adding one (`403 mfa_required` / `reauth_required`) |
| GET / PUT | `/v1/me/assistant-peer` | workspace-scoped, effective Mail required (`403 feature_disabled` with product and reason when unavailable) → the caller's own agent-to-agent sharing: whether teammates' Ollie may ask theirs, who, from which of their own mail accounts and how, and their rules (contracts/ai.md "Asking a teammate"). Users only; Ollie, API keys and AI clients get `403`. `409 assistant_peer_off` to turn it on while the workspace does not allow it |
| GET | `/v1/me/assistant-peer/asks` | paginated asks made to the caller's Ollie, newest first, kept 90 days |
| DELETE | `/v1/me` | `{password?, code?}` → 204. `password` when the account has one, `code` when 2FA is on. Deletes the account and every workspace it solely owns (`409 sole_owner` while owner of a workspace with other members) |
| GET | `/v1/me/workspace-prefs` | `WorkspacePrefs` (below; the defaults until the person changes something). No `OD-Workspace` |
| PUT | `/v1/me/workspace-prefs` | any of `{order, hidden}` → `WorkspacePrefs`. Fields left out keep their value. `422` for more than 100 workspace ids, or a field it does not take |
| GET | `/v1/me/overview` | `{workspaces: WorkspaceOverview[]}`: every workspace the person is in, in joining order (below). No `OD-Workspace` |
| GET | `/v1/me/shortcuts` | `{bindings: Record<string, string \| null>}`: the keys the person chose for the web app's shortcuts ("Keyboard shortcuts" below), `{}` until they change one. No `OD-Workspace` |
| PUT | `/v1/me/shortcuts` | `{bindings}` → the same. Replaces them all; `{}` puts every shortcut back on its default keys. `422` for more than 300 shortcuts, more than 8 KB, an id that is not `<group>.<name>`, or keys that are not a binding |

#### Keyboard shortcuts

The web app keeps one registry of its shortcuts (`web/src/lib/shortcuts.ts`): each has an id
(`go.pages`, `ticket.reply`), default keys, and where it works. A person can change the keys of any
shortcut the app handles itself, or turn one off, in Settings › Shortcuts; those the editor and the
canvas handle keep their keys. `/v1/me/shortcuts` stores only what they changed, on their own row, so
the same keys follow them to every workspace and device. The server checks the shape, not the ids: an
id the app no longer has is ignored by it.

A binding is one or two steps split by a space (`g p` is G, then P). A step is its modifiers, each once
and in the order `mod`, `alt`, `shift`, then `+` and one key: a printable character or `enter`,
`escape`, `space`, `tab`, `backspace`, `delete`, `arrowup`/`down`/`left`/`right`, `home`, `end`,
`pageup`, `pagedown`, `f1`..`f12`. `mod` is Cmd on a Mac and Ctrl elsewhere. `shift` goes with a
letter, a digit, `;` or a named key; a symbol carries its own (`?`). A step with `mod` ends the binding.

#### Several workspaces

A person in several workspaces works one at a time in the web app, the focus, and reaches the others
through Spaces (contracts/spaces.md: sidebars of rows from any of their workspaces), the one bell and
the Everywhere lists (tickets assigned to them, and all mail, across workspaces). Every request still
targets exactly one workspace (`OD-Workspace`), with that workspace's role and private teams: a view
across workspaces is made of one request per workspace. The app keeps each workspace's data under its
own cache keys and opens anything of another workspace by moving its focus there, without reloading.
Links to a workspace's pages carry `?ws=<id>` (above).

`WorkspacePrefs` is how the person arranges their workspaces in the switcher: their own, one per user,
whatever the workspace, and deleted with them:

```jsonc
{
  "order": ["<wid>"],    // switcher order; workspaces not listed follow in joining order
  "hidden": ["<wid>"],   // folded away in the switcher, left out of the bell and the Everywhere lists
  "updated_at": "..."
}
```

Ids in it only arrange the switcher. They are never checked against memberships and never grant
anything: a workspace the person is not in is simply not shown.

`WorkspaceOverview` is one workspace's sidebar numbers, each computed as that workspace's own route
answers the person (a principal for that workspace alone: their role there, its private teams):

```jsonc
{ "id": "<wid>", "name": "Acme", "slug": "acme", "avatar_url": "", "role": "agent", "suspended": false,
  "two_factor_required": false,            // Membership.two_factor_required
  "unread_notifications": 3,
  "ticket_counts": TicketCounts | null,   // GET /v1/tickets/counts there; null while suspended or two_factor_required
  "mail_counts": CollabCounts | null }    // GET /v1/collab/counts there; null while effective Mail is unavailable
```

A suspended workspace is listed with its name and nothing else.

### Workspace (owner: backend-core)
| method | path | notes |
| --- | --- | --- |
| POST | `/v1/workspaces` | `{name}` → `Workspace` (caller becomes owner; seeds default views, tags, SLA, the default brand with the workspace slug and its widget "Website") |
| GET/PATCH | `/v1/workspace` | current workspace (`OD-Workspace`); GET → `Workspace`, including effective `mail_available` and optional `mail_disabled_reason`; PATCH admin `{name?, settings?}` → `Workspace`, merges only supplied settings keys, audits `workspace.updated` and publishes `workspace.updated` in the write transaction. `settings.tickets_enabled`, `settings.mail_enabled` and `settings.pages_enabled` default to true when absent and may be changed by workspace admins/owners only. At least one available product must remain enabled (Tickets, Mail while available, or Pages): a patch that would leave none is `422 at_least_one_product_required`. Effective Mail reason is `instance_disabled` when Collab is off on the instance, `plan` when this workspace lacks Collab entitlement, or `workspace_disabled` when its Mail setting is off; otherwise `mail_available` is true and the reason is omitted. |
| DELETE | `/v1/workspace` | owner + MFA, `{confirm_name}` → 204, removes all workspace data |
| POST | `/v1/workspace/transfer` | owner + MFA, `{user_id}` |
| PATCH | `/v1/workspace/security` | owner + MFA, `{require_two_factor?: boolean}` → `Workspace` ("Workspace security") |
| POST | `/v1/workspace/widget-secret/rotate` | admin → `{secret}` (shown once): the default brand's first widget. Any widget: `POST /v1/widgets/{id}/secret/rotate` (contracts/teams.md) |
| GET | `/v1/members` · PATCH/DELETE `/v1/members/{user_id}` | `{role}` |
| PATCH | `/v1/members/{user_id}/profile` | `{title?, phone?, pronouns?, signature_html?}` → `Member`. `user_id` may be `me`; members edit their own; the owner edits anyone's, an admin those of agents and viewers (`403` otherwise). One line each (80, 40, 40 characters, no markup); `signature_html` is the personal signature (design allowlist, template variables except itself, contracts/templates.md). Publishes `member.updated` |
| PATCH | `/v1/members/{user_id}/availability` | `{availability?: Availability, max_open_tickets?: number \| null /* 1..1000, null clears */}` → `Member`. `user_id` may be `me`. Members set their own `availability`; the owner sets anyone's, an admin those of agents and viewers (`403` otherwise), with `max_open_tickets` (viewers cannot be assigned, so theirs is refused). Publishes `member.updated` |
| PATCH | `/v1/members/{user_id}/permissions` | admin; `{message_delete: "default"\|"off"\|"own"\|"all"}` → `Member`. Sets which messages this agent may delete, over `settings.message_delete`: `own` their own internal notes, `all` any agent's notes and replies (the way an admin lets an agent delete customer-facing replies), `off` none; `default` follows the workspace again. Only agents take it (`422` otherwise: owners and admins delete any message, viewers none). Audit-logged as `member.permissions_changed`; publishes `member.updated` |
| PUT/DELETE | `/v1/workspace/images/{slot}` | admin. `slot`: `logo` (the workspace `avatar_url`), `help_center_logo`, `help_center_favicon`, `widget_avatar`, `widget_launcher` (a bot's picture is `PUT /v1/bots/{id}/image`, contracts/bots.md). PUT multipart `file` (image, 5 MB) → `Workspace`; DELETE → `Workspace`. Audit `workspace.image_updated` / `workspace.image_removed`; publishes `workspace.updated` |
| GET | `/v1/images/{id}?s=256\|64` | public. The processed PNG behind every `avatar_url` (`s` defaults to 256), and a signature picture (`POST /v1/signature-images`: its own shape, at most 600 px; `s=64` a thumbnail). Ids are unguessable and immutable: `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` |
| GET | `/v1/onboarding` | members → `Onboarding`, computed from the workspace's real state (below) |
| POST | `/v1/onboarding/dismiss` | → 204. Hides the checklist for this member; `GET` still answers, with `dismissed: true` |
| GET/POST | `/v1/invitations` · DELETE `/v1/invitations/{id}` | `{email, role}` |
| POST | `/v1/invitations/{id}/link` | → `{url, expires_at}`: the invitation's link, to send another way (admin) |
| POST | `/v1/invitations/{id}/resend` | → `Invitation`: emails the same link again (admin; 3 / hour per invitation) |
| POST | `/v1/invitations/accept` | `{token}` → `Membership` (no workspace header) |
| POST | `/v1/invitations/lookup` | `{token}` → `{workspace_name, email, role}` public (the token never rides in a URL) |
| CRUD | `/v1/teams`, `/v1/teams/{id}` | `{name, member_ids}`; the full team API, brands, widgets and routing rules are in contracts/teams.md |
| CRUD | `/v1/api-keys`, `/v1/api-keys/{id}` | admin users only (not API keys). create `{name, scopes, expires_at?, private_team_ids?, bot_id?}` → `ApiKey & {secret}`, needing the second factor (when on) and a sign-in within 12 hours (`403 mfa_required` / `reauth_required`) (`secret` shown once; `prefix` is `od_live_` + 8 chars); PATCH `{name?, private_team_ids?, scopes?, expires_at?}` (`expires_at` moves the expiry: a future date or `null` for never; a later date or `null` needs the second factor (when on) and a sign-in within 12 hours like create, an earlier one is immediate; a past date or an expired key is `422`; audit `api_key.expiry_changed {name, from, to}`; `scopes` replaces the key's scopes, validated as on create; adding a scope needs the second factor (when on) and a sign-in within 12 hours like create (`403 mfa_required` / `reauth_required`), removing does not; adding `collab:draft` is the key's creator's only (`403 forbidden`); a change is audit `api_key.scopes_changed` `{name, from, to, added, removed}` and closes the key's sockets. `private_team_ids`: the list is replaced; contracts/teams.md "Visibility": `422` for an id that is not a private team of the workspace, `403 forbidden` for adding a team the caller is not on; removing is open to admins; a change closes the key's sockets). `private_teams` lists the same teams with `granted_by`: a team lasts while its granter is on it, and setting the list makes the caller the granter of the listed teams they are on. Create and PATCH take `bot_id`: a bot of the workspace the key speaks as (below), `null` for none; `422 validation_failed` for another workspace's bot or a key without `tickets:write`. Audit `api_key.created` / `api_key.updated` carry `bot_id`; DELETE revokes. Create and PATCH take `record_requests` (below), audit `api_key.created` / `api_key.updated` carry it |
| GET | `/v1/api-keys/{id}/requests`, `/v1/api-keys/{id}/requests/{requestId}` | admin users only (not API keys) → `Page<ApiKeyRequest>`, newest first; filters `status` (`2xx`, `3xx`, `4xx`, `5xx`, or `errors` for every answer from 400 up), `method`, `since`, `until` (RFC 3339), `ticket` (an id, a number or the reference the path used). One request → `ApiKeyRequestDetail`. A revoked key's requests stay readable; `404` for a key of another workspace |
| GET | `/v1/ai-clients/server` | members → `{url, resource_metadata, authorization_server, scopes, tools[]}`: the MCP server for AI client setup (`contracts/agent.md` "opendesk MCP server") |
| GET · DELETE | `/v1/ai-clients/connections` · `/v1/ai-clients/connections/{id}` | members (users only) → `{data: AIClientConnection[]}`: AI clients connected with OAuth, your own (admins: everyone's); DELETE disconnects one (your own; admins any) → 204, audit `oauth.grant_revoked` |
| GET · POST | `/v1/oauth/requests/{id}` · `/v1/oauth/requests/{id}/approve` · `/v1/oauth/requests/{id}/deny` | signed-in users (no workspace header, no API keys): the MCP OAuth consent page. GET → `OAuthRequest`; approve `{workspace_id}` → `{redirect_to}` (audit `oauth.grant_created`); deny → `{redirect_to}`. `410 request_expired` once decided or after 10 minutes |
| CRUD | `/v1/webhooks`, `/v1/webhooks/{id}` | `{url, description, events, headers?, enabled, private_team_ids}` create → `Webhook & {secret}`. `headers` is up to 10 custom request headers; values are AES-GCM encrypted, sent on verification and event deliveries, and never returned (`header_names` lists only names). `events: ["*"]` (or `[]`) is every event, including types added later; a list may use `resource.*`. Events of a private team's tickets are delivered only with the team in `private_team_ids` (same rules as API keys, `private_teams` with `granted_by` too). An automation's `send_webhook` delivers `automation.webhook` to the webhook it names whatever its `events` (contracts/events.md "Automation webhooks") |
| GET | `/v1/webhooks/{id}/deliveries` | list |
| POST | `/v1/webhooks/{id}/test` | sends `webhook.test` → 202 `WebhookDelivery`; `409 webhook_unverified` before the webhook is verified |
| POST | `/v1/webhooks/{id}/verify` | `{code?}` → `Webhook`. Endpoint ownership (CASA 7.1.2): a webhook created, or whose `url` changes, is `verified: false` and receives no events until its URL answers a signed `webhook.verification` event (`data: {webhook_id, challenge}`) with `2xx` and the challenge as the body (or JSON `{challenge}`), or an admin sends that challenge here as `code` (within 24 h; `422 invalid_code` otherwise). Without `code`, a new challenge is sent. Webhooks made before verification existed count as verified |
| CRUD | `/v1/bots`, `/v1/bots/{id}` | members read, admin write. The AI agent's customer-facing bots: name, look and personality, with duplicate, default, reorder, picture and public avatar routes; see `contracts/bots.md` |
| CRUD | `/v1/integrations`, `/v1/integrations/{id}` | admin users only. Connected products for Ollie (MCP servers); see `contracts/integrations.md`, which also lists `/v1/tickets/{id}/links` and the normalized state on `Link` |
| CRUD | `/v1/ticket-panels`, `/v1/ticket-panels/{id}` | list: viewer, `tickets:read`; changes: admin users only. Read-only data about a ticket's contact from Shopify or a URL of the workspace's; see `contracts/integrations.md` "Ticket panels", which also lists `/v1/tickets/{id}/panels/{panelId}` |
| GET | `/v1/audit-logs` | admin, list, optional `?action=&entity_type=` |
| GET | `/v1/events?since=<seq>&limit=` | `limit` default 500, max 1000 → `{data: Envelope[], latest_seq, resync: bool}`. Members, and API keys with `realtime` or `tickets:read` |
| POST | `/v1/realtime/token` | → `{token, url, expires_at}` (users and keys with `realtime`) |
| GET | `/v1/me/notification-preferences` | workspace-scoped → `NotificationPreferences` for the caller in this workspace (members, any role) |
| PATCH | `/v1/me/notification-preferences` | `{email_cadence?, digest_hour?, timezone?, paused_until?: string \| "" /* "" resumes */, types?: [{type, email?, push?, desktop?}], teams?: [{id, notify}] /* at most 200; an id that is not one of the caller's teams changes nothing */}` → `NotificationPreferences`. `types` and `teams` change this workspace only; the rest is account-wide. A cadence change reschedules the emails already waiting. `paused_until` at most 30 days ahead. Unknown types or timezones are `422` |
| POST | `/v1/me/notification-preferences/resubscribe` | workspace-scoped → `NotificationPreferences`. Restores each type's email choice from before the unsubscribe link was used here and clears `unsubscribed_at`; without one nothing changes. Turning any type's email on with PATCH also clears it |
| POST | `/v1/me/notification-preferences/test` | workspace-scoped → 204. Sends a sample notification email to the caller now, whatever the preferences. 5 per hour. `422 email_unverified` |
| POST | `/v1/notifications/unsubscribe` | public, `{token}` → `{workspace: {id, name}, email}`. Turns off every notification email from that workspace for the token's user (the `email` channel of every type). Idempotent. `400 invalid_token`. 30 per IP per hour |
| POST | `/v1/notifications/unsubscribe/one-click?token=` | public, RFC 8058 one-click (`List-Unsubscribe-Post: List-Unsubscribe=One-Click`, any form body) → 200 `text/plain`. Same effect as above |
| GET | `/v1/notifications?unread=` · POST `/v1/notifications/read` | `{ids?: string[], all?: bool}` → 204. Rows are created by helpdesk (assigned, new_ticket, mentioned, customer_replied, thread_replied, sla_breached, scheduled_reply_failed, ai_handoff, team_joined), email (reply_not_delivered) the AI area (ai_cap_reached, ai_key_failed), billing (ai_balance_low, ai_balance_out, auto_recharge_failed), imports (import_finished), and support channels (support_channel_unhealthy) with a `notification.created` event to `user:<uid>`, and pushed to the user's phones (`contracts/native.md` "Push"). Marking read sends the phones a badge update |
| GET | `/v1/push/instance-key` | public, every instance → `{public_key}` (Ed25519, base64url, `Cache-Control: public, max-age=3600`): verifies this instance's relay requests |
| POST | `/v1/push/relay/register` | relay only (`PUSH_RELAY_SERVE`), called by the app → `{token, environment, instance}` → `{relay_token}`. `instance` is the instance's https API URL. 30 per IP per hour. `404 relay_off` elsewhere |
| POST | `/v1/push/relay/send` | relay only, signed by the instance (`OD-Push-Instance`, `OD-Push-Timestamp`, `OD-Push-Signature`) → `{relay_token, push: {kind: "alert"\|"badge", type?, notification_id?, ticket_id?, ticket_number?, workspace_id?, badge}}` → 204. Unknown members are refused (`422`), so no ticket text can be sent. `401 invalid_signature` (bad, stale or foreign signature, or a relay token of another instance), `410 gone` (APNs dropped the token), `429` (per instance), `502 push_failed` |

Core notes:
- App links in system email: `/verify?token=`, `/reset?token=`, `/invite?token=`, `/unsubscribe?token=` on `APP_URL`.
  Notification email links carry `?ws=<workspace id>`: the app switches to that workspace when the user is a member, then drops the parameter.
- Several accounts: a browser holds up to 5 signed-in accounts, one `od_rt_<user id hex>` refresh cookie each
  (`contracts/tokens.md` "Several accounts in one browser"). Every session-issuing route (register, login, `mfa`,
  `oauth/exchange`, `oauth/link`, `passkey/login/finish`) sets the signed-in account's cookie and leaves the others;
  a sixth account is `409 too_many_accounts`; signing in again to a held account replaces its session. The legacy
  `od_refresh` cookie is still accepted and moved to the account's own cookie on first use. Access tokens are per
  account; requests name the workspace with `OD-Workspace` as before.
- `401` with `code: "unauthenticated"` means the access token is missing or expired (refresh and retry); other
  401 codes (`invalid_credentials`, `invalid_code`) answer the request itself and must not trigger a refresh.
- Native requests (`OD-Client: ios/<version>` and no `Origin`, `contracts/native.md`) receive `refresh_token` in the
  body of every session-issuing answer and never a cookie. Sessions record their `client`: `ios` for native
  requests, `desktop` for `OD-Client: desktop/<version>` or a user agent with `opendesk-desktop/`, `web` otherwise.
- `app_attest` (native requests, when App Attest is on) replaces `turnstile_token` on register, login and password
  forgot: `{key_id, assertion, challenge}`, the assertion over
  `"opendesk-app-attest/v1\n" + action + "\n" + challenge` (action `register`, `login`, `password_forgot`,
  `password_reset`). A refused proof is `400 captcha_failed`; a key over its 30 protected requests per hour is `429`.
  A proof sent by a request with `Origin` is ignored (Turnstile applies).
- OAuth: `start` sets an `od_oauth` binding cookie (Path=`/v1/auth/oauth`) and an `oauth_state` JWT (`data.flow = "login"`).
  Callback errors: `access_denied`, `invalid_state`, `invalid_request`, `provider_error`, `provider_unavailable`,
  `email_unverified`, `signup_disabled`, `server_error`. A first sign-in needs a provider-verified email (GitHub: verified
  primary; Microsoft: personal account or the `xms_edov` claim).
- Owner-level operations (`DELETE /v1/workspace`, `/v1/workspace/transfer`, `PATCH /v1/workspace/security`, `/v1/workspace/widget-secret/rotate`, `/v1/widgets/{id}/secret/rotate`,
  `/v1/auth/totp/disable`) answer `403 mfa_required` when 2FA is on but this session did not pass it, and
  `403 reauth_required` when the session is older than 12 hours (sign in again).
- Workspace security: `PATCH /v1/workspace/security` is the owner's alone (`403 forbidden` for everyone else, an
  OAuth grant and the assistant included), with the second factor when the owner has one and a sign-in within 12 hours
  (`403 mfa_required` / `reauth_required`). `require_two_factor` is off by default. Turning it on needs the owner's
  own account to have TOTP or a passkey (`422 owner_two_factor_required`). A change is audit-logged as
  `workspace.security_updated {require_two_factor}` and publishes `workspace.updated`. While it is on, a member's own
  sign-in (a session, or an AI client connected with OAuth) to an account with neither TOTP nor a passkey gets
  `403 two_factor_required` from every workspace route, `/v1/realtime/token` included; turning it on closes their
  sockets. Account routes (`/v1/me`, `/v1/auth/totp/*`, `/v1/me/passkeys*`, sessions) keep answering, so they can set
  it up there, and their `Membership.two_factor_required` is true until they do. Their realtime token for another
  workspace leaves this one out. API keys and widget visitors are not affected. The policy is per workspace: the same
  account opens its other workspaces as before. Removing a factor that leaves the account without one closes its
  sockets.
- Passkeys: the relying party ID is the host of `APP_URL` and the accepted origin is `APP_URL`'s scheme and host. Options and
  responses use the WebAuthn JSON forms (base64url without padding), as `@simplewebauthn/browser` sends and expects. The
  user handle is the user id's 16 bytes. Passkey ids from other accounts answer `404`. Adding and removing a passkey is
  audit-logged (`passkey.added`, `passkey.removed`); a passkey sign-in logs `login` with `method: "passkey"`, a refused one
  `login.failed`. Deleting the account deletes its passkeys.
- Member rules: owners change and remove anyone but themselves; admins manage agents and viewers; only the owner grants
  `admin`; `owner` moves only by transfer. `DELETE /v1/members/{own id}` leaves (owner: `409 owner_cannot_leave`).
- `POST /v1/invitations/accept` needs the signed-in user's email to equal the invited one (`403 invitation_email_mismatch`).
- An invitation's token is stored hashed and sealed (`d.Box`), so `link` and `resend` give the same link the email
  carried; both extend the invitation to 7 days from now. Signing up with an invitation link opens sign-up when it is
  closed, and marks the address confirmed only when the link was never copied: after `link`, the new account confirms
  its address by email like any other.
- Role and list endpoints for API keys: workspace/members/teams read `settings:read`; writes `settings:write`.
- **An API key that speaks as a bot** (`ApiKey.bot_id`): an AI of the team's own that answers customers through the
  API shows and sends as one of the workspace's bots (contracts/bots.md), never as a person. Every reply and note the
  key writes on a ticket (`POST /v1/tickets/{id}/messages`, the first message of `POST /v1/tickets`) has
  `author.type: "api"`, `author.bot` the bot, `author.api_key` the key and `from_name` the bot's name; nothing in the
  request changes. A reply's template variables are filled with the bot as the agent (`{{ agent.name }}`), its email
  goes out with the bot as `{agent}` in the mailbox's `from_name_format` and `Auto-Submitted: auto-generated`, like the
  AI agent's, and an email reply ends with the bot's `sign_off` as its last paragraph, unless the body already ends
  with it (compared without case or spacing). The sign-off is the bot's text, never filled as a template. Notes, chat
  replies and side conversations (threads) get no sign-off; thread messages stay the key's own (`author.api_key`,
  no bot). It stays an API message: `ai` is false, it is not the AI agent's (its reports, ratings and "Improve
  answer" leave it out) and, like any API reply, it does not set `first_responded_at`. The bot is read when the
  message is written: a message keeps the bot it was sent as. Deleting a bot that a live key speaks as is
  `409 bot_in_use`.
- **Recording an API key's requests** (`ApiKey.record_requests`, off by default): an admin turns it on so a team can
  check afterwards what an integration did. From the key's next request, every request it makes under `/v1` is kept
  90 days (the `core.cleanup` job deletes older ones): time, method, path, query, status, duration, `Idempotency-Key`,
  replay, IP, user agent and `X-Request-Id`. Path parameters retain only UUIDs, positive numbers and numeric
  `ext:`, `gorgias:` or `zendesk:` references; credential-named parameters always use the route template, as do other non-ID parameters. Unknown paths use
  `/v1/[unmatched]`. Queries retain valid `limit`, `page` and `expand=messages`; known credential parameters are
  masked and other parameters omitted. Only single-ticket create/update and message create/edit JSON bodies
  are captured, with secret-looking fields masked, and only when linked to a live workspace ticket. Captures
  over 64 KB or malformed/incomplete JSON are replaced by `***`; private mail, drafts, bulk operations,
  account/provider settings and other routes keep metadata only. Failure bodies retain the HTTP status/title,
  a known diagnostic code and validation-error count from complete JSON up to 8 KB, without free-form error
  strings or rejected values. The records touched include the ticket, message and contact. List and detail
  apply current ticket visibility, including assignment; hidden or deleted tickets' records are unavailable.
  Admin status alone does not grant private-team access. Recording runs after the answer in the background;
  rate-limited and replayed requests are recorded too.
- MCP OAuth (outside `/v1`, `contracts/agent.md` "OAuth"): `/.well-known/oauth-protected-resource[/ or /mcp]`,
  `/.well-known/oauth-authorization-server`, `POST /oauth/register`, `GET /oauth/authorize`, `POST /oauth/token`,
  `POST /oauth/revoke`. A user acting through an OAuth grant is bound by the granted scopes like an API key, on top of
  their role; account routes and routes API keys may not call refuse it.

#### Notification preferences and emails

Every notification lands in the app (the bell, always on). Each type also has three channels, chosen per workspace
(`notification_preferences`, deleted with the membership): `email`, `push` (the user's phones) and `desktop` (OS
notifications from the desktop app, or from a browser that allowed them). A channel the user never set follows its default:

| type | group | email | push | desktop |
| --- | --- | --- | --- | --- |
| `assigned`, `mentioned`, `sla_breached` | tickets | on | on | on |
| `new_ticket` (a new ticket nobody is assigned to; who gets it: "Assignment") | tickets | on | on | on |
| `customer_replied` (tickets assigned to you; on a ticket nobody has, the people `new_ticket` tells) | tickets | on | on | on |
| `thread_replied` (an answer in a side conversation on a ticket assigned to you) | tickets | on | on | on |
| `scheduled_reply_failed` (a reply you scheduled did not go out) | tickets | on | on | on |
| `reply_not_delivered` (a reply you wrote, or one on a ticket assigned to you, bounced or could not be sent) | tickets | on | on | on |
| `ai_handoff` | tickets | on | on | on |
| `team_joined` | team | off | off | on |
| `ai_cap_reached`, `ai_key_failed`, `ai_balance_low`, `ai_balance_out`, `auto_recharge_failed` (owners and admins) | ai_billing | on | off | on |
| `import_finished` (owners and admins; only who started the import) | workspace | on | on | on |
| `support_channel_unhealthy` (owners and admins) | workspace | on | off | on |
| `collab_assigned`, `collab_mention` (Collab conversations) | mail | on | on | on |
| `wiki_mention` (on a wiki page or in a comment on one), `wiki_reminder` (a reminder you set in a page is due) | wiki | on | on | on |
| `wiki_comment` (comments on pages you follow and in threads you wrote in) | wiki | off | on | on |

Account-wide (`notification_settings`): `email_cadence` (`instant`, the default; `hourly`; `daily` at `digest_hour` in
`timezone`, default 9; `off`) and `paused_until` (no email, push or desktop notification while it is in the future;
notifications made meanwhile stay in the app and are never emailed or pushed later).

Delivery:
- `hd.Notify` stores `email_due_at` on the notification when its type's `email` channel is on and the cadence is not
  `off`: `created_at` + 5 minutes for `instant`, the next full hour for `hourly`, the next `digest_hour` for `daily`.
- When the email is due, everything is checked again: read in the app, preferences, the pause, membership, a confirmed
  address and the ticket's visibility. A `new_ticket` or `customer_replied` email is also dropped once its ticket was
  taken care of after the notification was made: a member or an API key replied to the customer (a rule's or an
  automation's automatic reply does not count), someone other than the recipient was assigned, or the ticket was
  solved, closed or marked spam. The notification itself stays in the app.
- A worker job sweeps every minute. When pacing allows (below), everything still waiting for that user in that workspace
  goes into **one** email: one notification gets its own email ("Maya assigned you #1095: SAML with Okta"); several get
  one grouped email. Its subject names the most pressing notification and counts the rest ("Maya Chen mentioned you
  #1095 and 4 more"); a summary line counts them by kind ("Since 14:05: 2 assigned, 1 mention, 3 replies", times in the recipient's `timezone` on their `User.time_format` clock); urgent ones
  lead under "Needs you now", then tickets, then the rest; a ticket's notifications are one line ("Dana Lee replied
  twice, Maya Chen mentioned you", with the newest excerpt); one person's assignments on 3 or more tickets are one line
  ("Maya Chen assigned you 37 tickets"). At most 20 lines, then "and N more". Digests use the same layout.

**Pacing** (`notification_email_state` per user and workspace, `notification_email_log`; `config.NotifyEmail`). A
notification email "conversation" with one person in one workspace:
- The first email after a quiet spell goes `delay` after the notification (5 minutes) if it is still unread.
- Each email starts a cooldown; what arrives meanwhile waits for one email at its end. While activity continues the
  cooldown grows (`cooldowns`, the last step repeating) and starts over after `quiet_reset` (2 hours) with nothing new.
- Urgent types (`mentioned`, `collab_mention`, `wiki_mention`, `wiki_reminder`, `sla_breached`, `ai_handoff`, `ai_balance_out`, `auto_recharge_failed`, `ai_key_failed`)
  may cut a cooldown short, never sooner than `urgent_gap` after the last email and at most `urgent_per_day` times.
- `per_hour` and `per_day` cap a person's notification emails (all workspaces, digests included); past them everything
  rolls into the next allowed email.
- Nothing is emailed while the member was active in the app in that workspace within `active_window` (the web
  heartbeat, `POST /v1/me/heartbeat` with `OD-Workspace`, sets `members.active_at`).
- `instance_per_minute` caps notification emails across the instance; past it emails wait a minute.
- Nothing is dropped by pacing: a job that may not send records `next_check_at` and the sweep returns then. A new urgent
  notification brings `next_check_at` forward to its due time.

| `NOTIFY_EMAIL_PACING` | delay | cooldowns | quiet reset | urgent gap, per day | per hour, per day | instance per minute |
| --- | --- | --- | --- | --- | --- | --- |
| `strict` (default with billing on) | 5m | 15m, 30m, 1h | 2h | 10m, 6 | 4, 24 | 120 |
| `relaxed` (default otherwise) | 5m | 5m, 15m, 30m, 1h | 2h | 5m, 12 | 12, 100 | 60 |

Each value is overridable: `NOTIFY_EMAIL_DELAY`, `NOTIFY_EMAIL_COOLDOWNS` (e.g. `15m,30m,1h`), `NOTIFY_EMAIL_QUIET_RESET`,
`NOTIFY_EMAIL_URGENT_GAP`, `NOTIFY_EMAIL_URGENT_PER_DAY`, `NOTIFY_EMAIL_PER_HOUR`, `NOTIFY_EMAIL_PER_DAY`,
`NOTIFY_EMAIL_INSTANCE_PER_MINUTE`, `NOTIFY_EMAIL_ACTIVE_WINDOW` (5m).
- At send time each notification is checked again and dropped when it was read, the type's email channel is off, the
  pause is on, the user left the workspace, or its ticket was deleted or is no longer visible to the user (private
  teams). The address must be confirmed. A notification is emailed at most once (`emailed_at`, set in the transaction
  that queues the email).
- Notification emails carry `List-Unsubscribe: <{API_URL}/v1/notifications/unsubscribe/one-click?token=…>` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), and a footer link to `{APP_URL}/unsubscribe?token=…`
  and to `/settings/notifications`. The token is a `notification_unsubscribe` JWT (`contracts/tokens.md`). Emails about one
  ticket carry `References: <ticket-<ticket id>@<mail domain>>` so mail clients thread them per ticket. With
  `NOTIFY_EMAIL_THREAD_SUBJECT=true` (default false) they also carry `In-Reply-To` with the same id and the subject
  `#<number>: <ticket subject>`, which clients that match subjects (Gmail) need; the sender's display name then says what
  happened ("New ticket from Sam", "Dana Lee replied"), the address stays `MAIL_FROM`'s.
- Contents are short and plain: who acted, the ticket number and subject, and at most a 140-character plain-text excerpt
  (mentions, customer replies). Never a full message, an attachment or anything secret.
- The unsubscribe link turns off email for every type in that workspace and records the choices from before
  (`notification_unsubscribes`); the settings page offers to restore them (`resubscribe`).
- Every platform email's footer names the sending company when `EMAIL_LEGAL_ENTITY` is set (with
  `EMAIL_LEGAL_COMPANY_NUMBER`, `EMAIL_LEGAL_PLACE_OF_REGISTRATION`, `EMAIL_LEGAL_ADDRESS`); unset, it names none.

### Helpdesk (owner: backend-helpdesk)
| method | path | notes |
| --- | --- | --- |
| GET | `/v1/tickets` | filters: `status` (csv), `priority` (csv), `severity` (csv of `sev1`..`sev4` and `none`), `assignee` (`me`/`none`/uuid), `team_id` (csv of uuids, `mine` for the caller's teams, `none`: tickets of any of them), `team_not` (same values: tickets of none of them), `team_members=true` (with `team_id`: also the tickets assigned to the leads and members of the teams it names, as the reports count a team with `settings.reports_team_members`), `brand_id`, `widget_id`, `mailbox_id`, `mailbox_not` (csv of uuids), `received_at` (the address a ticket was first written to: a mailbox's address or an alias, case-insensitive), `tag` (csv of label names: any of them), `tag_not` (csv of label names: none of them), `untagged` (`true`: no label), `channel`, `channel_not` (csv), `contact_id`, `contact_not` (csv of contact ids: tickets whose contact is none of them), `company_not` (csv of company ids: tickets whose contact belongs to none of them), `view_id` (an explicit filter replaces the view's own for the same key; `field.*` filters and `untagged=true` add to it), `q` (full text with word prefixes, ticket number, exact alias, addresses: "Search" below), `spam`, `merged` (`false` leaves out tickets merged into another, `true` lists only those; default both), `snoozed` (`true` lists only snoozed tickets, `false` leaves them out, `any` both; default both, or `false` without `q` when `settings.snooze_hides` is on), `field.<key>` / `field.<key>[<op>]` (custom fields, below), `sort` (`last_message_at`/`created_at`/`priority`/`severity` (sev1 first, none last)/`due`/`field.<key>`), `order` |
| GET | `/v1/tickets/counts` | → `{ unassigned, mine, open, pending, on_hold, solved, spam, snoozed, views: {<view_id>: n}, teams: {<team_id>: {open, unassigned}}, my_teams: {open, unassigned}, mailboxes: {<mailbox_id>: {unassigned, mine, open, pending}}, stats: {<row id>: {awaiting, urgent, overdue}} }`. `teams` lists every team the caller can see (open and pending, spam excluded); `my_teams` sums the caller's teams; `mailboxes` counts the folders of each reply address with tickets the caller can see, as the inbox's own (`pending` with on hold), for an inbox shown as a section of its own (contracts/collab.md "Inboxes as sections"); an address without such tickets is left out; `snoozed` counts snoozed tickets (spam excluded); with `settings.snooze_hides` they leave every other count until they wake. Every count, the folders and `views` included, covers only tickets the caller can see (contracts/teams.md "Visibility"): a private team's tickets count for its members and for their assignee. `stats` breaks a sidebar row's tickets down, over the same tickets as its count: `ticket_folder:unassigned`, `ticket_folder:mine`, `ticket_folder:open`, `ticket_folder:pending` (pending and on hold), `team:<id>` for each team in `teams`, `team:mine` (as `my_teams`), `view:<id>` for each view in `views` and `mailbox:<id>:<unassigned|mine|open|pending>` for each address in `mailboxes`. `awaiting`: open or pending, and the customer's last message is the last message (within a second); `urgent`: urgent priority; `overdue`: not solved or closed, and the due time that applies has passed (first response while unanswered, else resolution) or an SLA breach is recorded |
| GET | `/v1/tickets/summary` | the list `GET /v1/tickets` pages through, counted whole for the same filters (`view_id`, `q` and the rest; `sort`, `order`, `limit` and `cursor` are ignored) and the same visibility → `{ complete, total, awaiting, urgent, overdue, due_soon }`. `awaiting`, `urgent` and `overdue` follow `stats` in `/v1/tickets/counts`; `due_soon`: not solved, closed or overdue, and the due time that applies is within the hour. The tickets are read through the list's own filter, at most 10 000 of them: past that, or for a full-text search (`q`), nothing is counted and `complete` is `false` with every count 0. The inbox's summary strip shows these numbers, and the loaded rows' (labelled as the first ones shown) while they load or when `complete` is `false` |
| POST | `/v1/tickets` | `{subject, contact_id? , contact?: {email,name}, channel?: "email"\|"api"\|"chat", mailbox_id?, widget_id?, brand_id?, body_html, kind?: "reply"\|"note", direction?: "outbound"\|"inbound", priority?, severity?, assignee_id?, team_id?, tags?: string[], fields?: FieldValues, status?, to?: ({contact_id} \| {email})[], cc?: string[], bcc?: string[], attachment_ids?}`; `attachment_ids` (at most 20) are files the caller uploaded with `POST /v1/attachments`, by that route's rules; they go on the first message, on every kind of ticket. `to` (at most 19), `cc` and `bcc` (at most 20 each) are for an email ticket's first reply: the ticket's contact is the first address it goes to and stays the ticket's, `to` adds the others after it, in order, without the contact or a repeat, and the message's `to` keeps them all, so later replies can offer them. Each `to` entry is a contact of the workspace with an address (`contact_id`) or an `email`; a contact of another workspace or without an address, both or neither, an invalid address, or `to` on a note, an inbound message, a chat or a non-email ticket is `422`. `direction: "inbound"` (replies only, a ticket with a contact, not a chat) records the message as that contact's own words, as if they had emailed it, and sends nothing (a note, a chat, or no contact: `422`); an email ticket with a reply is sent to the contact (`422 mailbox_cannot_send` when its mailbox has `sending: "system_off"`; nothing is created). Without `team_id` the team comes from routing (contracts/teams.md "Routing"); `brand_id` defaults to the mailbox's brand, else the default brand (`mailbox_id` of another brand: `422`; an address the caller may not send from: `403 forbidden`). An assignee who is not on a private team is `422 not_on_team`  **Starting a chat** (`channel: "chat"`): the team opens a chat with `contact_id`, a contact whose identity the widget proves, not blocked: a verified identity (`external_id`, from the host page's `user_hash`), in any brand; or an anonymous visitor with a live session in a widget that is on, of the chat's brand, whose contact holds only what came through the widget (every ticket of theirs is a chat a widget started, and none of their messages arrived by email). An address a visitor types proves nothing: once mail from it, a call, a portal request or any other ticket is on their contact, only a verified identity is reached. Anyone else is `422 chat_unreachable` ("The chat can't reach this contact. Send an email instead."). The hourly limit below counts only chats that pass every check. `widget_id` is the widget it opens in (left out: the widget of the contact's latest live session of `brand_id`, else that brand's first widget that is on; `brand_id` defaults to the default brand); the ticket takes its brand and `widget_id`, its team by routing as a chat. The first message is a reply with words or files (`kind: "note"`, an empty message, `contact`, `mailbox_id`, `cc` or `bcc`: `422`; a widget of another brand, an unknown or turned-off widget, a blocked contact: `422`); `subject` may be empty, and the chat is then named after the message like one a visitor starts. The visitor sees it in that widget as one of their conversations, live when the widget is open and with its unread count otherwise (`POST /v1/widget/session`); while they are away the reply also goes by email under "Chat follow-up" (contracts/teams.md). A chat a person starts is the team's: the AI agent does not answer in it (contracts/agent.md). At most 10 chats a contact an hour (`429`) |
| GET | `/v1/tickets/{id}` | id is uuid, alias, `#<number>` or numeric number; aliases are case-insensitive and follow the same workspace and private-team visibility rules |
| PATCH | `/v1/tickets/{id}` | `{subject?, alias? /* 2..40 letters, digits or hyphens, at least one letter; distinct from every reference accepted as a UUID; unique in this workspace; null or empty clears */, status?, priority?, severity? /* null clears */, contact_id? /* a contact in this workspace */, assignee_id?, team_id?, mailbox_id? /* the reply address */, brand_id?, snoozed_until?, note? /* plain text, up to 10000 characters: why the status changes, added as an internal note when it does; needed for a status in `settings.note_required_statuses`, else `422 note_required` */, spam?, tags?: string[] /* replaces */, add_tags?: string[], remove_tags?: string[], custom?, fields?: Record<string, FieldValue \| null> /* merged; null clears */}`. Changing `alias` logs `alias_changed` and publishes `ticket.updated` with `alias` in `changes`. Changing `contact_id` changes the recipient of future replies; existing messages stay as sent. It logs `contact_changed` and publishes `ticket.updated` with `contact_id` in `changes`. A live chat stays with the visitor who started it (the widget lists their chats by contact): changing its contact is `422`, and so is `contact_id` in a bulk patch. A status of `solved` or `closed` with an empty `required_on_solve` field is `422 field_required`. Setting `snoozed_until` without a `status` moves the ticket to `on_hold`; a status change that is not `on_hold` clears the snooze. Changing `priority`, `severity`, `team_id`, `spam` or labels removes Ollie's pending suggestion for that field (`custom.ai_suggestions`, contracts/ai.md). `team_id`, `mailbox_id` and `brand_id` follow contracts/teams.md "Reply address": an address of another brand is `422`, one the caller may not send from `403 forbidden`, an assignee not on the ticket's private team `422 not_on_team` (a team change alone unassigns them) |
| DELETE | `/v1/tickets/{id}` | soft delete: the ticket waits in the trash (`GET /v1/tickets/deleted`, below) |
| POST | `/v1/tickets/bulk` | `{ids /* 1..100 */, patch: {...PATCH body except contact_id} /* a `note` is added to each ticket whose status changes */}` or `{ids, delete: true}`; alternatively `{query, patch}` or `{query, delete: true}`, where `query` is the ticket-list filters (without pagination or sorting). Exactly one of `ids` and `query` is required. A query applies only to tickets the caller can see, including the private-team visibility rule, and returns `{data, updated, deleted}` (`data` is returned for an explicit ID selection only). |
| GET | `/v1/tickets/deleted` | admin (`tickets:read`): the trash. `?limit=` (1..100, default 50), `before=` (the `next_before` of the page before), `q=` (the number, `#n` or `n`, or words of the subject) → `{data: DeletedTicket[], next_before?}`, newest deletion first. `DeletedTicket = {id, number, subject, status, channel, contact: {id, name, email} \| null, message_count, deleted_at, deleted_by: {id, name, email} \| null /* the member */, deleted_by_api_key: {id, name} \| null, merged_into_number: number \| null}`; both `deleted_by*` are null for an automation's delete (`delete_ticket`) and for a ticket deleted before they were recorded. Tickets of a private team the caller does not see are left out |
| POST | `/v1/tickets/{id}/restore` | admin (`tickets:write`): `id` is the uuid or the number of a deleted ticket → the `Ticket`, back as it was (status, assignee, labels, messages) in lists, views and search. Logs `restored` on its timeline and `ticket.restored` in the audit log, and publishes `ticket.updated` with `deleted_at` in `changes`. `404` for a ticket that is not deleted or not visible; `409` for one merged into another (its conversation lives there). Every delete (`DELETE /v1/tickets/{id}`, bulk, `delete_ticket`) records who deleted it on the ticket, `deleted` on its timeline and `ticket.deleted` in the audit log |
| GET | `/v1/tickets/{id}/related` | viewer (`tickets:read`) → `{data: Relation[]}`, oldest first ("Related tickets") |
| POST | `/v1/tickets/{id}/related` | agent (`tickets:write`). `{ticket_id}`: the other ticket's id, number or alias, one the caller sees (`404` otherwise) → `201 Relation`. Linking the same pair again, from either side, answers the relation that is there. A ticket itself or a merged ticket is `422`; at most 50 links per ticket, to other tools and to tickets together (`409`) |
| DELETE | `/v1/tickets/{id}/related/{relationId}` | agent (`tickets:write`) → `204`; removes it on both tickets |
| POST | `/v1/tickets/{id}/merge` | `{into_id}` → the `Ticket` merged into. Moves every message, call, third-party thread and label into it and closes this ticket; a ticket already merged is `409`. A target that was itself merged stands for the ticket it went into: the merge follows the chain (20 deep at most) to a ticket that was not, each one the caller may see (else `422`), and is `409` when the chain leads back to this ticket. A source that is `open`, `pending` or `on_hold` merged into a `solved` or `closed` target sets the target `open` as a status change (`status_changed` activity, `ticket.updated`); a merge an import's sync makes does not reopen it. Besides an explicit status change (an agent's, or an automation's `set_status`), this is the one thing that reopens a `closed` ticket: for the customer and inbound email closed is final (a portal message leaves it closed, an email that answers it opens a new ticket, the widget refuses a message to a closed chat, `merge_into_open_ticket` never merges into it) |
| GET | `/v1/tickets/{id}/messages` | ascending, all |
| GET | `/v1/tickets/{id}/variables` | agent+, `?mailbox_id=` → `{values, signature_html}`: the ticket's template values with the caller as the agent, and the signature their email reply would carry (contracts/templates.md) |
| GET | `/v1/tickets/variables` | agent+, `?mailbox_id=&team_id=` → `{values, signature_html}`: for a ticket not yet written, the signature an email from that address for that team (else the address's team) would carry with the caller as the agent; the customer's and the ticket's values are empty (contracts/templates.md). A private team's address or a private team the caller is not in is `404` |
| POST | `/v1/tickets/{id}/render` | agent+. `{body_html}` → `{body_html}`: filled for this ticket and sanitized like a reply (inserting saved replies) |
| POST | `/v1/tickets/{id}/messages` | `{kind: "reply"\|"note", direction?: "outbound"\|"inbound", body_html, to?, cc?, bcc?, attachment_ids?, status?: TicketStatus, mailbox_id?, from_note_id?, saved_reply_ids?}` → `Message`. `to` (email replies only, at most 20) is who the reply goes to, sent as written; left out, the customer's reply address ("Inbound email": their address, or the Reply-To of their latest email at their own organisation). The ticket's contact stays as it is. `direction: "inbound"` (replies only, not on a chat) stores the message as the ticket contact's own words and sends nothing; it takes no `mailbox_id`, `from_note_id`, `from_account`, `to`, `cc` or `bcc` (`422`). `saved_reply_ids` (at most 10) are the saved replies the message used: their `actions` apply to the ticket in the same step, after the message is added and before `status` (labels added then removed, a missing one created when the sender may create labels (`settings.label_creation`); then the team; then the assignee; a later reply's team or assignee wins; unknown ids, and a private team's replies the sender does not see, are skipped). `from_note_id` (replies only, a signed-in member) is the caller's own plain internal note without files the reply is written from: in the same step it becomes a marker where it was, `sent_as_reply_id` pointing at the reply and `deleted_at`/`deleted_by` saying when and by whom (`message.updated` with the marker, activity `note_sent_as_reply`), whatever `settings.message_delete` says. The note's own words are kept and hidden like a deleted message's (the reply may have been edited before it went): only admins read them, its mention notifications go and other notifications lose their preview. The marker cannot be edited, deleted, restored or sent again (`422`), an admin may purge it, and it is left out of what the AI, MCP and channels read; another member's note is `403`. A reply's template variables are filled when it is created, with the caller as the agent (contracts/templates.md); notes are not. `mailbox_id` (replies only) sends from that address and makes it the ticket's reply address (same rules as PATCH); on a phone or API ticket it is also what makes the reply an email to the contact, as such a reply is otherwise only recorded (`delivery_status: "none"`); a contact without an email address keeps it recorded, as before. The first message of `POST /v1/tickets` on an API ticket and an automation's `send_reply` on a phone or API ticket are recorded only. `from_account: {account_id, email?, reply_to?}` (email replies only, a signed-in member, not with `mailbox_id`) sends the reply from one of the caller's own Collab addresses instead, leaving the ticket's reply address as it is (contracts/collab.md "Answering tickets"): `email` is one of the account's addresses that can send (left out: the one the caller last answered this ticket from in that account, else its default), `reply_to` is `"address"`, `"mailbox"` or an email address (left out: the ticket's reply address's `personal_replies.reply_to`, else `settings.collab_ticket_reply_to`). The ticket's reply address may override the workspace's rules and limit the addresses (`Mailbox.personal_replies`). `403 feature_disabled` (`product: "mail"`, `reason: "instance_disabled" | "plan" | "workspace_disabled"`) while effective Mail is unavailable, `409 collab_ticket_replies_off` while they are off for the ticket, `404` for an account the caller does not see, `403` for an API key, an AI client or Ollie, and `422 validation_failed` for an address that cannot send, a chat ticket or both `mailbox_id` and `from_account`. An email reply from a mailbox with `sending: "system_off"` is `422 mailbox_cannot_send` ("This mailbox has no way to send email yet. Connect Google or Microsoft, or add SMTP, in its settings.") and stores nothing; automations skip their email replies there, and the AI agent's answers wait as a suggested reply |
| PATCH | `/v1/tickets/{id}/messages/{messageId}` | agent, author only; `{body_html}` edits a plain internal note and returns `Message`. Replies and side-conversation messages return `422`; successful edits publish `message.updated` and `activity.created` (`note_edited`, message id only). Members it now mentions for the first time are notified; earlier mention notifications show the edited text |
| POST | `/v1/tickets/{id}/messages/{messageId}/retract` | agent; the author may take back their own reply on a chat ticket, admins any agent's. It becomes an internal note in place (`Message`, `kind: "note"`, `message.updated`): it leaves the visitor's widget (`message.withdrawn` on the contact topic; the team keeps the note), drops out of `message_count` and `last_message_preview`, no longer counts as the ticket's first response (`first_responded_at` moves to the next agent reply, or `null`), and is never sent as a chat follow-up. A reply already emailed to the visitor as a chat follow-up (`delivery_status` other than `none`) is `422`, as are a customer's message, an AI reply and a reply on any other channel: email is delivered when it is sent. Records `reply_retracted` with the message id only. The web app holds a reply for `settings.undo_send_seconds` (chat: `undo_send_chat_seconds`) before posting it, which is the way back before anything is sent |
| DELETE | `/v1/tickets/{id}/messages/{messageId}` | agent; deletes a message and leaves a marker: `deleted_at` and `deleted_by` are set, and for everyone but admins `body_html`, `body_text`, `subject`, `attachments` and `ai_action` come back empty. Admins may delete any message (a customer's included); an agent as their rule allows (`Member.message_delete`, else `settings.message_delete`): `own` (default) their own internal notes, `all` any agent's notes and replies, `off` none; never a customer's, a bot's or an automation's message. A signed-in member only: an API key gets `403`. A side conversation's message is `422`, as is a note sent as a reply (delete the reply). Returns 204, also when already deleted. Publishes `message.updated` with the marker to the team only (never the text, never public), removes its mention notifications, takes the preview out of other notifications about it, expires an action card still waiting on the visitor, and records `note_deleted` or `message_deleted` with the message id only. A deleted reply leaves `message_count`, `last_message_preview`, the visitor's widget (`message.withdrawn` on the contact topic), search, AI and MCP context, the quoted history of later emails and chat follow-ups, and the kept copies of emails sent after it (`GET /v1/messages/{id}/original`). A reply not sent yet (`pending`) is not sent: it is marked `failed` with "Deleted before it was sent." (one already being handed to the mailbox goes out and is recorded as `sent`); an email already delivered stays in the customer's inbox. Its stored files stay until it is purged, and only admins open them: the message's attachment links are signed apart while it is deleted, so a link handed out before is refused, as are other members and API keys. `GET /v1/events` replays earlier events about it as its marker. A copy already posted to a support channel follows edits, deletions and restores through its recorded provider message id (contracts/support-channels.md) |
| POST | `/v1/tickets/{id}/messages/{messageId}/restore` | admin, signed-in member; brings a deleted message back (`Message`), `422` when it is not deleted, was purged, or is a note sent as a reply. A reply that was deleted before it went out comes back `failed` ("Deleted before it was sent."), to send again by hand. Publishes `message.updated` and records `message_restored` |
| POST | `/v1/tickets/{id}/messages/{messageId}/purge` | admin, signed-in member; removes a deleted message's text, subject, files and the original email it came in for good, keeping the marker (`purged_at`). What was made from it goes too: its notifications, the text of Ollie's suggested reply to it or sent as it, an action card's summary and arguments, the ticket's AI summary (`custom.ai_summary`, written again on the next summary) and its search index. The ticket's own subject stays as it is, even when it came from the purged message (an email's subject): rename the ticket to change it. Events already delivered to webhooks and copies posted to support channels are not recalled. `422` when it is not deleted first; repeating it returns the marker. Records `message_purged` and an audit entry `message.purged` |
| GET | `/v1/tickets/{id}/activities` | ascending |
| GET | `/v1/tickets/{id}/draft` | viewer → `{draft: Draft \| null}` ("Drafts") |
| PUT | `/v1/tickets/{id}/draft` | agent (`tickets:write`). `{body_html, attachment_ids?, version?}` → `Draft`; replaces the ticket's draft, files included. Sanitized like a reply, `422` when empty. `attachment_ids`: the caller's uploads not on a message yet, or files the draft already holds (`422` otherwise). `version`: the one the edit started from, `0` for a new draft; when someone saved since (or the draft was sent or discarded), `409 draft_changed` and nothing changes. Left out, the save always applies ("Drafts") |
| DELETE | `/v1/tickets/{id}/draft` | agent (`tickets:write`) → 204; idempotent |
| GET | `/v1/tickets/{id}/visitor-presence` | viewer (`tickets:read`) → `{chat, present, last_seen_at, away_after_seconds, email_follow_up}`. Whether a chat's visitor is on the page, by the chat follow-up's own signal (contracts/teams.md "Chat follow-up"): `present` while one of their widget sessions made a request within `away_after_seconds` (120); `email_follow_up` when an agent's reply would also be emailed while they are away (the widget's `email_follow_up` on, an email known, not blocked). `chat: false` (the rest empty) for a ticket that is not a chat with a contact. Agents on the ticket get `"customer_presence"` when the visitor comes back (contracts/realtime.md "Live events"); going away sends nothing, so read it again after `last_seen_at + away_after_seconds`. A ticket the caller cannot see is `404` |
| GET | `/v1/tickets/{id}/reply-draft` | agent, signed-in member → `{draft: ReplyDraft \| null}`: the caller's own unsent reply on the ticket ("Reply drafts") |
| PUT | `/v1/tickets/{id}/reply-draft` | agent (`tickets:write`), signed-in member. `{body_html, attachment_ids?, to?, cc?, bcc?, mailbox_id?, from_account?: {account_id, email?, reply_to?}}` → `{draft}`; saves the caller's own reply, replacing the one before. Sanitized like a reply; `attachment_ids` are the caller's uploads not on a message yet, or files the ticket's shared draft holds (`422` otherwise). `to`, `cc` and `bcc` (at most 20 each, valid addresses) and the address it goes from are kept as written, checked again when it is sent: `mailbox_id` is an address of the workspace, `from_account` a Collab account the caller sees, not both (`422` otherwise). No text, image or file discards it (`{draft: null}`). A hidden ticket is `404`; an API key is `403` |
| DELETE | `/v1/tickets/{id}/reply-draft` | agent (`tickets:write`), signed-in member → 204; idempotent |
| POST | `/v1/tickets/{id}/typing` | agent (`tickets:write`), signed-in member (an API key gets `403`) → 204. A teammate is writing a reply: on a chat ticket with a contact, the visitor's widget gets `"typing"` `{ticket_id, user: {id, name}}` (contracts/realtime.md "Live events"); on other tickets nothing happens. A ticket the caller cannot see is `404`. Clients send it at most every 2.5 s while typing |
| GET | `/v1/tickets/{id}/threads` | viewer → `{data: Thread[]}`, oldest first ("Threads") |
| GET | `/v1/tickets/{id}/wiki` | viewer; `tickets:read` and `wiki:read` → `{data: WikiNode[]}`: the live wiki pages the caller may see that mention the ticket, last edited first, at most 50 (`contracts/wiki.md` "Ticket backlinks") |
| POST | `/v1/tickets/{id}/threads` | `{to: string[] /* 1..20 */, cc?: string[], subject, body_html, attachment_ids?, mailbox_id?, include_history?: boolean, forward_attachment_ids?: string[], forward_message_id?: string}` → 201 `{thread: Thread, message: Message}` |
| POST | `/v1/tickets/{id}/threads/{threadId}/messages` | `{body_html, attachment_ids?}` → 201 `Message` |
| PATCH | `/v1/tickets/{id}/threads/{threadId}` | `{status: "open"\|"closed"}` → `Thread` |
| GET | `/v1/messages/{id}/source` | agent (`tickets:read`): Show original. → `{source, size_bytes, truncated}`: the raw email a customer's message arrived as, its headers and body as the receiving mailbox got them (the first 1 MB, cut at a line, invalid UTF-8 replaced; `truncated` says more exists). Only an email that arrived at a mailbox has one: a message typed in the app or sent by us, a chat or API message, one whose source was purged (a purged message's raw email goes with it) and a message of a ticket the caller cannot see are `404`, as is a deleted message for anyone but an admin. A viewer is `403`; the source holds the receiving servers' headers (hosts, addresses), which agents read, viewers do not. A source over 30 MB, the most an inbound email may be, is `413`. Nothing is recorded: the caller already reads the message |
| GET | `/v1/messages/{id}/source.eml` | the same message as a file: `message/rfc822`, `Content-Disposition: attachment; filename="<subject>.eml"` (letters, digits and `. _ -`, 60 characters), `X-Content-Type-Options: nosniff` and a sandbox `Content-Security-Policy`, so it is saved, never rendered or run. The whole message, whatever its size |
| GET | `/v1/messages/{id}/original` | → `{full_html}`: an inbound email in full (with its quoted history); for an email we sent (a reply, a side conversation's message), the copy kept when it went out: the layout, the reply, the signature and the quoted conversation, sanitized like every stored email, its inline images pointing at their attachments. A copy too large to keep (over 1 MB) is not kept. The kept copies of emails sent after a reply are dropped when that reply is deleted or purged (`message.updated`), since their quoted conversation may hold it; the body when there is none |
| CRUD | `/v1/contacts`, `/v1/contacts/{id}` | list supports `q`, `company_id` (`none`: people without a company), `tag`, `blocked` (`true`/`false`), `external_id` (exact), `field.<key>` and `sort` (`-created` newest first, the default; `created`, `name`, `-name`, `-tickets`, `tickets`, `-updated`, `updated`). Every sort pages by key: `next_cursor` holds the sort, the last row's value and its id, so records added or deleted meanwhile neither repeat nor skip one; names compare case-insensitively, ties go by id; a cursor sent with another sort is `400`. DELETE audits `contact.deleted` and publishes `contact.deleted`, the one deletion bulk uses too. Write bodies also take `tags?: string[]` (replaces), `add_tags?`, `remove_tags?` (names, as for tickets) and `fields?` (merged; null clears) |
| GET | `/v1/contacts/{id}/tickets` | list |
| POST | `/v1/contacts/message/preview` | agent, `contacts:read`, a signed-in member. `{ids /* 1..100 */ \| query}` as `/v1/contacts/bulk` names its contacts → `{reaches, skipped: {no_email?, blocked?}}`: who a message to many customers would reach and who it would leave out. Nothing is sent. Preview and test the text with `POST /v1/templates/preview` and `/v1/templates/test` (`kind: "notice"`, contracts/templates.md) |
| POST | `/v1/contacts/message` | agent, `tickets:write`, a signed-in member (not an API key). `{ids /* 1..100 */ \| query, mailbox_id, subject /* 1..500 */, body_html /* template tags filled for each customer */, label /* 1..50, as a label name */, status? /* open, pending or solved (default) */}` → `202 ContactMessage` (below). Makes one ticket for each customer the selection reaches, all with `label`, from `mailbox_id` (an address the caller may send from; `403` otherwise), as `POST /v1/tickets` makes one: routing, automations and the `ticket_created` trigger run for each, the body is filled for that customer (contracts/templates.md), the email goes to that customer alone and a reply lands in their own ticket. The subject is as written. A solved notice asks for no satisfaction rating and for none of the fields an agent fills before solving. The label is created when missing and the caller may create labels, else `422 unknown_label`; a label that is not for tickets is `422`. `422 no_recipients` when nobody can be reached: contacts without an email address and blocked ones are left out, counted in `skipped`. At most 1000 contacts (`422 too_many_records` for a filter beyond), one message sending at a time per workspace (`409 message_in_progress`) and 10 in 24 hours (`429 rate_limited`). Audit `contact_message.sent {total, skipped, label, mailbox_id, status}`, never the text |
| GET | `/v1/contact-messages` | agent, `tickets:read` → `{data: ContactMessage[]}`: the latest 20, newest first |
| GET | `/v1/contact-messages/{id}` | agent, `tickets:read` → `ContactMessage` |
| POST | `/v1/contact-messages/{id}/cancel` | agent, `tickets:write`, the member who sent it or an admin → `ContactMessage`: stops creating tickets for the customers not reached yet; the tickets made stay. Audit `contact_message.cancelled` |
| GET | `/v1/tickets/{id}/customer-tickets` | viewer (`tickets:read`; an API key also needs `contacts:read`) → `{data: {id, number, subject, status, channel, message_count, last_message_at, contact: {id, name, email}}[], total}`: the customer's other tickets, whatever address they wrote from. They are the tickets of the ticket's contact, of every contact who wrote an inbound message in it, and of every contact who has one of those contacts' addresses (primary, extra, or typed in the chat widget, `custom.widget_email`) as its primary or extra address or typed it in the chat, together with the tickets any of those contacts wrote an inbound message in, whatever contact they are filed under. The workspace's mailbox addresses (with connected accounts and aliases) are never the customer's: a copy of the workspace's own mail in the ticket brings none of their tickets, and a ticket filed under one lists none. A member's address is not the customer's when the member only wrote in the ticket (a forward, a copy), but is when the ticket is filed under it (a member writing in as a customer): its other tickets are listed. `contact` is the contact each ticket is filed under; its `email` is its address, or the one it typed in the chat. Not the ticket itself, deleted tickets, tickets merged into another, nor tickets of a team the caller may not see. Newest first, at most 50; `total` counts them all. Read only: the contacts stay apart. A ticket the caller cannot see is `404` |
| POST | `/v1/contacts/bulk` | agent, `contacts:write`. `{ids /* 1..100 */ | query, patch: {add_tags?, remove_tags?, company_id? /* null clears */, fields? /* merged, null clears; checked as PATCH checks them */} | delete: true}` → `{updated, deleted}`. `query` is the People list's filters (`q`, `company_id`, `tag`, `blocked`, `external_id`, `fields: FieldFilter[]` as the list's `field.<key>[op]`) and acts on at most 1000 contacts (`422 too_many_records` beyond). Exactly one of `ids` and `query`, and one of `patch` and `delete`; a patch that changes nothing is `422`. All or nothing: an id outside the workspace is `404`, a company outside it or a value a field refuses `422`, and nothing changes. Each record is audited (`contact.updated`, `contact.deleted`, with `bulk: true`) and announced (`contact.updated`, `contact.deleted`). A deleted contact's tickets stay, without a contact |
| POST | `/v1/contacts/{id}/emails` | agent (`contacts:write`). `{email}` → `201 Contact`: gives the contact an extra address ("Contact emails"). An address that belongs to any contact in the workspace, primary or extra, this contact's included, is `409`; at most 20 extras (`422`) |
| DELETE | `/v1/contacts/{id}/emails/{email}` | agent (`contacts:write`) → `Contact`; takes an extra address off (`404` when it is not one; the primary is changed with `PATCH`) |
| POST | `/v1/contacts/{id}/merge` | admin (`contacts:write`). `{into: contact_id}` → `Contact` (the one that stays): merges the contact in the path into `into` ("Merging contacts"). `422` for the same contact, a blocked one with a not blocked one (`contacts_blocked_differ`), or more than 20 extra addresses together; `409 external_id_conflict` for two different external ids; `404` for an unknown contact |
| POST | `/v1/contacts/{id}/emails/{email}/make-primary` | agent (`contacts:write`) → `Contact`; swaps an extra address with the primary (`404` when it is not an extra). Customer-portal credentials end, as for any change of `email` |
| CRUD | `/v1/companies`, `/v1/companies/{id}` | list supports `q`, `tag`, `external_id` (exact), `field.<key>` and `sort` (`name` A to Z, the default; `-name`, `created`, `-created`, `contacts`, `-contacts`, `-updated`, `updated`), paged by key as contacts; write bodies take `external_id?` (`null` clears it; taken by another company: `409`), `tags?`, `add_tags?`, `remove_tags?`, `fields?` as contacts |
| POST | `/v1/companies/bulk` | as contacts: `{ids | query: {q, tag, external_id, fields}, patch: {add_tags?, remove_tags?, fields?} | delete: true}` → `{updated, deleted}`. A deleted company's people stay, without a company |
| PUT/DELETE | `/v1/contacts/{id}/avatar`, `/v1/companies/{id}/avatar` | agent (`contacts:write`). PUT multipart `file` (image, 5 MB) → `Contact` / `Company` with `avatar_source: "upload"`, which automatic sources never replace. DELETE removes it and looks up the automatic sources again. Audit `contact.avatar_updated` / `company.avatar_updated` (and `_removed`); publishes `contact.updated` / `company.updated` |
| POST | `/v1/contacts/{id}/avatar/refresh`, `/v1/companies/{id}/avatar/refresh` | agent → 202. Looks the automatic sources up again now (no effect on an upload) |
| GET | `/v1/tags` | `?q=&group_id=<uuid\|none>&archived=true\|false\|any` (default `any`) `&applies_to=tickets\|contacts\|companies` → `{data: Tag[], next_cursor: null}` (all of them, ordered by group position, then position, then name) |
| POST | `/v1/tags` | admin. `{name, color?, description?, group_id?, applies_to?, position?}` → 201 `Tag`. `color` defaults to a palette colour picked from the name, `applies_to` to all three, `position` to the end. `409 conflict` on a name taken (case-insensitive) |
| GET | `/v1/tags/{id}` | → `Tag` |
| PATCH | `/v1/tags/{id}` | admin. `{name?, color?, description?, group_id? /* null ungroups */, position?, archived?, applies_to?}` → `Tag`. A rename also rewrites automations and views that name the label (in `tag` or `tag_not`) |
| DELETE | `/v1/tags/{id}` | admin → 204; removes the label from every ticket, contact and company |
| POST | `/v1/tags/{id}/merge` | admin. `{into: string /* tag id */}` → the `into` `Tag`. Moves every use onto `into` (respecting `into`'s exclusive group), rewrites automations and views (`tag` and `tag_not`, keeping each name once), deletes this label |
| POST | `/v1/tags/reorder` | admin. `{ids: string[]}` → `{data: Tag[]}`; sets `position` to each id's index (max 1000 ids, all in the workspace) |
| CRUD | `/v1/tag-groups`, `/v1/tag-groups/{id}` | admin writes. `{name, color?: LabelColor \| null, exclusive?: boolean, position?}` → `TagGroup`; list is ordered by position. Delete ungroups its labels. At most 50 groups |
| POST | `/v1/tag-groups/reorder` | admin. `{ids: string[]}` → `{data: TagGroup[]}` |
| GET | `/v1/custom-fields` | `?entity=ticket\|contact\|company&archived=true\|false\|any` (default `any`) → `{data: CustomField[], next_cursor: null}` ordered by entity, position |
| POST | `/v1/custom-fields` | admin. `{entity, key?, name, type, options?, required_on_solve?, description?, position?}` → 201 `CustomField`. `key` defaults to a slug of `name`; `409 conflict` if the key is taken for that entity |
| GET | `/v1/custom-fields/{id}` | → `CustomField` |
| PATCH | `/v1/custom-fields/{id}` | admin. `{name?, options?, required_on_solve?, description?, position?, archived?}` → `CustomField`. `entity`, `key` and `type` never change (`422`). Removing an option clears it from stored values |
| DELETE | `/v1/custom-fields/{id}` | admin → 204; removes the field's values from every record |
| POST | `/v1/custom-fields/reorder` | admin. `{entity, ids: string[]}` → `{data: CustomField[]}` (that entity's fields) |
| CRUD | `/v1/saved-replies` | `body_html` takes template variables (contracts/templates.md); an unknown variable or a tag that does not parse is `422`. Body takes `team_id?` (null for everyone) and `actions?: {add_tags?: string[], remove_tags?: string[], team_id?: string, assignee_id?: string}` (`{}` clears them; label names are trimmed and deduped, one both added and removed is only added; an unknown team or a member who is not an agent is `422`), applied when a message names the reply in `saved_reply_ids`. List `?ticket_id=` (replies of no team and of the ticket's team) or `?team_id=<id\|none>`. A team's replies are written by admins and the team's leads and members (`403 forbidden` otherwise); a private team's are listed only to its members (others get `404`) |
| CRUD | `/v1/views` | `{name, filters, shared, team_id?, section?, icon?}`. `team_id` shares the view with that team's members (admins and the team's leads write it; with `shared: true` it is `422`). Every id in `filters` (teams, mailboxes, brands, widgets, contacts, companies) is one of the workspace's own, else `422`. `icon` is a `ViewIcon`, written whole: an `emoji` is a single one as Unicode spells them (up to 64 bytes: no letters, markup or control characters) and its `color` is dropped; an `icon` is a name of the list; `text` is one or two letters or digits (any script); `color` is a `LabelColor` or null. Anything else is `422`; `null` clears it, and a patch that leaves it out keeps it. `section` (at most 60 characters, spaces collapsed; `null` or blank: none) groups the view in the sidebar with the others of that name, matched case-insensitively, under a header that folds: sections and views without one read in `position` order, a section at its first view's place, and its views by `position` inside it. Personal, team and shared views can share a section. List `?team_id=` |
| PATCH | `/v1/view-sections` | admin (`settings:write`). `{section: string /* as its views name it, in any case */, name?: string /* renames it */, icon?: ViewIcon \| null}` → `{name, icon, views /* how many of the views the caller sees name it */}`. A section's icon belongs to its name in the workspace, matched case-insensitively: every view that names the section carries it as `section_icon`, personal, team and shared alike, and a view that takes the name takes the icon. It is checked as a view's `icon`; `null` clears it, and a patch without `icon` keeps it. `name` (as `section`: at most 60 characters, spaces collapsed) renames the section on every view the caller sees that names it (`GET /v1/views`), and the icon goes with it, unless `name` is a section with an icon of its own and no `icon` is sent, which keeps that one. The old name keeps its icon while a view (another member's own) still names it. An icon stays with its name when the section's views are deleted or moved, and shows again when a view names it. Each view of the section is announced as `view.updated`. `404` when no view the caller sees names `section` |
| CRUD | `/v1/sla-policies` | body takes `business_hours?: boolean`, `pause_while_waiting?: boolean`, `team_id?` (null for every team). List `?team_id=` |
| GET/PUT | `/v1/business-hours` | GET members → `BusinessHours`; PUT admin, full `BusinessHours` (`timezone` sets `settings.timezone`) → `BusinessHours`. Audit `business_hours.updated` |
| GET/PATCH | `/v1/assignment` | GET members → `Assignment`; PATCH admin `{mode?, rules? /* replaces */, auto_away_minutes?, new_ticket_notify?, followup_keeps_assignee?, chat_mode?, chat_skill_id? /* "" clears */}` → `Assignment` (another `new_ticket_notify`, `chat_mode`, or a `chat_skill_id` that is not a non-archived skill of the workspace is `422`). Audit `assignment.updated {mode, rules, auto_away_minutes, new_ticket_notify, followup_keeps_assignee, chat_mode, chat_skill_id}` |
| GET/PATCH | `/v1/triage` | GET members → `TriageSettings`; PATCH admin `{auto_triage?, fields?, assign_after_triage?, threshold?}` → `TriageSettings` (stored in `settings.ai`, contracts/ai.md). Audit `triage.updated` |
| CRUD | `/v1/automations` | |
| CRUD | `/v1/imports`, `/v1/imports/{id}` | admin users only (reads also API keys with `settings:read`). History imports from Zendesk, Help Scout, Freshdesk, Intercom, Front, FreeScout and CSV files: check, CSV upload, start, pause, resume, cancel, sync, undo and credential removal; see `contracts/imports.md` |
| CRUD | `/v1/kb/collections`, `/v1/kb/articles` | articles list supports `collection_id`, `status`, `q` and `for_brand_id` (what that brand shows: its own articles and those of every brand; the composer's and assistant's scope for a ticket's brand); both lists `brand_id` (a brand id, or `none` for what every brand shows; an article's brand is its collection's when that has one). Create and PATCH take `brand_id` (a brand of the workspace, or null). An article's `slug` is unique among the articles of its collection (or of none), so two collections may each have `getting-started`: a taken slug is `409`, and so is moving an article (`collection_id`) into a collection where its slug is taken without a new `slug`. Changing an article's slug or collection, a collection's slug, or deleting a collection (its articles leave it, each keeping its slug where it is free among articles in no collection, else taking `<slug>-2` and so on) keeps the old help-center address leading to the new one (`kb_redirects`, contracts/teams.md "Serving"). What a body may hold: "Article body" below. Images: see "Article and changelog files" below |
| POST | `/v1/kb/articles/from-wiki` | `{page_id, title?, collection_id?, brand_id?}` → 201 `{article: KbArticle, left_out: number}`: a draft copy of a wiki page the caller can see (agent; `kb:write` and `wiki:read`). Wiki blocks become their article equivalents (callouts as quotes, toggles as a bold line and their text, tables as lines, math as code); mentions of teammates and links to wiki pages keep only their text; the workspace's own files and images, databases, ticket lists and subpage links stay in the wiki and are counted in `left_out`. A page without a title needs `title`. Nothing stays linked (`contracts/wiki.md` "Publishing") |
| CRUD | `/v1/changelog/entries` | Changelog ("Changelog" below). Reads: members and `changelog:read`; writes: agents and `changelog:write`. List: newest first by `published_at`, else `updated_at` (drafts); `status` (`draft`; `published`: live, dated now or earlier; `scheduled`: published with a future date), `category`, `q`, `brand_id` (a brand, or `none`), `for_brand_id`. Create `{title, slug?, body_html?, excerpt?, categories?, status?, published_at?, brand_id?}`; PATCH the same, where `published_at: null` dates it when it is next published. Events `changelog_entry.created` / `.updated` / `.deleted`. Images: see "Article and changelog files" below |
| GET | `/v1/changelog/categories` | members and `changelog:read` → `{name, count}[]`: the categories the workspace's entries use, most used first |
| GET | `/v1/wiki/pages` | viewer (`wiki:read`) → `{data: WikiNode[], next_cursor: null}`: every page of the wiki without bodies, the tree (`contracts/wiki.md`) |
| GET | `/v1/wiki/pages/{id}` | viewer (`wiki:read`) → `WikiPage` with its body, breadcrumbs and subpages |
| POST | `/v1/wiki/pages` | agent (`wiki:write`). `{parent_id?, title?, icon?, body_html?, position?}` → 201 `WikiPage`. `422 wiki_full` past 5,000 pages, `page_too_deep` past 10 levels, `page_too_large` past 512 KB |
| PATCH | `/v1/wiki/pages/{id}` | agent (`wiki:write`). `{title?, icon?, body_html?, version?}` → `WikiPage`. A `version` that is not the page's is `409 page_changed` and changes nothing |
| POST | `/v1/wiki/pages/{id}/move` | agent (`wiki:write`). `{parent_id: string \| null, position}` → `WikiPage`; moves its subpages along. Under itself or a subpage is `422 page_cycle` |
| DELETE | `/v1/wiki/pages/{id}` | agent (`wiki:write`): admins any page, agents a page when they created it and every page under it (`403` otherwise); API keys any. Removes its subpages and their history → 204. Audit `wiki_page.deleted` |
| GET | `/v1/wiki/pages/{id}/revisions` | viewer (`wiki:read`) → `{data: WikiRevision[]}` newest first, without bodies; `/revisions/{revisionId}` → `WikiRevision` with `body_html` |
| POST | `/v1/wiki/pages/{id}/revisions/{revisionId}/restore` | agent (`wiki:write`) → `WikiPage`: the revision's title, icon and body as a new version |
| GET | `/v1/wiki/search?q=&limit=` | viewer (`wiki:read`) → `{data: WikiSearchHit[]}` (default 20, at most 50) |
| POST | `/v1/wiki/import` | agent (`wiki:write`). Multipart `files` (one zip, or page sources and the files they use; repeat the field), `parent_id?`, `space?`, `team_id?` → 201 `{pages, root_ids: string[], skipped: {path, reason}[]}`. All pages in one transaction; `422 wiki_full` when they don't fit in 5,000. Audit `wiki_page.imported` (`contracts/wiki.md` "Import and export") |
| GET | `/v1/wiki/pages/{id}/export?format=markdown\|html&subpages=` | viewer (`wiki:read`) → the page as one `.md` or `.html` download, or with `subpages=true` a zip of it and the subpages the caller may see (`contracts/wiki.md` "Export") |
| GET | `/v1/wiki/export?format=markdown\|html` | viewer (`wiki:read`) → a zip of the caller's whole tree. Audit `wiki.exported` |
| GET | `/v1/search?q=&brand_id=` | → `{tickets: Ticket[], contacts: Contact[], articles: KbArticle[], wiki_pages: WikiSearchHit[]}` (8 tickets, 5 of each other kind; each kind only with its read scope; "Search" below). `brand_id` (optional) narrows the articles to what that brand shows: its own and those of every brand |
| GET | `/v1/reports/overview?from=&to=&team_id=&brand_id=&mailbox_id=&assignee_id=` | → `{created, solved, open_now, first_response_p50_minutes, resolution_p50_minutes, csat_avg, csat_count, sla_breached, by_day: [{date, created, solved}], by_channel: {...}, by_severity: Record<Severity \| "none", number> /* tickets created in the range */, by_agent: [{user, solved, first_response_p50_minutes}], by_team: [{team_id: string \| null, created, solved, open_now, first_response_p50_minutes}], by_brand: [{brand_id, created, solved, open_now, first_response_p50_minutes}]}`. `team_id` (a team, or `none`), `brand_id` and `mailbox_id` (a mailbox: the tickets that reply from it, `tickets.mailbox_id`; or `none`: the tickets without one, such as chats, calls and API tickets) narrow every figure, and `assignee_id` (a member) narrows it to the tickets assigned to them; a member who is not an admin may only name themselves (`403` otherwise). With `settings.reports_team_members`, a team's tickets are also those assigned to its leads and members, and `by_agent` holds only them. `by_agent` is personal, as in the Agents report: owners and admins (and API keys) get every member's row, other members their own row alone (none when they hold no ticket in the range); the other figures name nobody and are the same for everyone. Private teams' tickets are counted, with no subjects or contacts; spam, deleted and merged tickets are not. Every `first_response_p50_minutes` is the median, over tickets created in the range, of the time from a ticket's creation to its first response: `first_responded_at`, a person's first public reply (a member's, including one whose account was since deleted or an imported agent's; never Ollie's, a bot's or an automation's), none on a ticket the team started (a team's reply within a minute of its creation, before any customer message) |
| GET | `/v1/reports/agents?from=&to=&team_id=&brand_id=&mailbox_id=&assignee_id=` | → `{data: ReportAgent[], online_time: "all" \| "self" \| "none" \| "off"}`, one row per member, most solved first; a member who is not an admin gets their own row only ("Agents report"). Same range, roles, scope and filters as the overview, except `assignee_id`, which answers that member's row alone |
| POST | `/v1/attachments` | multipart `file` → `Attachment` (unattached, linked when sent). Only whoever uploaded it (that user, or that API key) may send it in `attachment_ids`, or, while a ticket's shared draft holds it, a teammate who sees that ticket ("Drafts"), and not once an article or changelog entry owns it (`422` otherwise). An upload nothing holds is deleted after 24 hours; a message, a wiki page, an unsent reply draft, a ticket's shared draft, a knowledge base article or changelog entry that owns it, or the body of an article or entry of the workspace that links it holds it |
| GET | `/v1/attachments/{id}` | → 302 to signed URL or streamed. `?stream=1` always streams it from the API, with the same headers (the app's preview reads the file with `fetch`, which cannot follow a redirect to the store's origin): a download (`Content-Disposition: attachment`, raster images `inline`), `X-Content-Type-Options: nosniff` and a sandbox `Content-Security-Policy`. For img tags, the links messages, wiki pages, articles and changelog entries carry when members read them are signed (`?exp=&sig=`) and work for one to two hours. A file on a ticket the caller may not see is `404` (contracts/teams.md "Visibility"); a wiki page's file is read by whoever may see the page (`wiki:read` for a key; contracts/wiki.md "Files"); an article's or changelog entry's file by any member (`kb:read` or `changelog:read` for a key); an upload not sent yet is its uploader's alone (`404` for anyone else) |

#### Agents report

`GET /v1/reports/agents` answers one row per member for the range: the owners, admins and agents
(with a `team_id`, that team's leads and members, not its observers), and any other member with
work on the filtered tickets. Removed members are left out. Spam, deleted and merged tickets count
nowhere; `team_id`, `brand_id` and `mailbox_id` narrow the ticket figures, never online time. When
the workspace counts a team by its people (`settings.reports_team_members`), a team id says whose
rows, not which tickets: its leads and members alone, each with the figures they have without it;
`team_id=none` still narrows the tickets. `assignee_id` picks the row rather than the tickets: that
member's row alone, with the same figures as without it (their replies and notes on a teammate's
ticket count), even when they had no work in the range; with a team counted by its people, only
when they are one of its leads or members. A member who is not an admin may only name themselves
(`403` otherwise); API keys may name anyone.

```ts
type ReportAgent = { user: UserRef;
  assigned: number;   // tickets with an assigned activity to them in the range, or created in the range with them as first assignee
  solved: number;     // tickets solved in the range whose assignee they are (the overview's by_agent.solved)
  replies: number;    // public replies they sent in the range (kind reply, outbound, not deleted)
  notes: number;      // internal notes they wrote in the range (kind note, not in a third-party thread, not deleted)
  replies_per_solved: number | null;          // their public replies on the tickets of `solved` since each was created (also before the range), divided by solved; null when 0
  first_response_p50_minutes: number | null;  // the overview's by_agent figure: their tickets created in the range
  handle_p50_minutes: number | null;          // over `solved`: from the last assigned activity to them before the solve (else the ticket's creation) to solved_at
  online_minutes: number | null;              // time in the app with availability online, inside the range; null when online_time is none or off
};
```

A member's work and online time are personal, and `online_time` says what the caller gets: `all`
for owners and admins (and API keys with `settings:read`), every row with online time; `self` for
other members, their own row alone, with its online time (an empty `data` when they have no row,
as a viewer or off the filtered team); `none` for other API keys, every row without online time
(`online_minutes` null), as `tickets:read` already reads every ticket. A workspace can turn online
time off (`settings.agent_online_time: false`, for instance where recording it needs the team's
consent or a works council's agreement): turning it off deletes the workspace's stretches, nothing
is recorded while it is off, and the report answers `off` to everyone, with each caller's rows as
above and `online_minutes` null. Online time comes from
`agent_presence`: each `POST /v1/me/heartbeat` with `OD-Workspace` from an owner, admin or agent
whose `availability` is `online`, in a workspace with online time on, extends their open stretch, or closes it at its last heartbeat
and starts a new one when the last came more than 10 minutes ago.
Setting your own availability to `online` starts a stretch; leaving `online` ends it (now when
you change it yourself, at the last heartbeat when someone else does). Stretches are kept 400 days
and removed with the member.

#### Threads

A third-party thread is an email conversation on a ticket with someone outside the team, such as
a supplier, a logistics partner or a payment provider, to ask what the team needs before it can
answer the customer. The app calls it a side conversation. It stays internal to the ticket:

```ts
type Thread = { id: string; ticket_id: string; subject: string; to: string[]; cc: string[];
  mailbox_id: string | null /* the address it is sent from; null once that mailbox is removed */;
  status: "open" | "closed"; include_history: boolean;
  forward_message_id: string | null /* the email the first message forwarded in full; null once that message is gone */;
  created_by: UserRef | null; message_count: number;
  last_message_at: string; created_at: string; updated_at: string };
```

- Its messages are notes (`kind: "note"`) with `thread_id` set: outbound ones are the team's, sent by
  email to the thread's `to` and `cc`; inbound ones are the answers. They are never shown or sent to
  the customer, and they are not the conversation with them: no `last_message_at`, `message_count`,
  first response, SLA, CSAT, waiting time or report counts them, and no automation, auto-reply or AI
  answer runs on them.
- The team's messages go out from the thread's `mailbox_id`, an address of the ticket's brand the
  caller may send from (`403 reply_address_forbidden` otherwise; default the ticket's reply address,
  then its brand's address for its team). They thread with the thread's own messages and carry the
  thread's subject (`Re:` once answered), the address's signature and design, filled without the
  customer's or the ticket's details (their `contact.*`, `company.*` and `ticket.*` variables stay
  empty). The message's own tags (a saved reply's) are filled the same way when it is written.
  Delivery is reported on the message as for replies.
- Nothing of the customer's conversation goes along unless asked for when the thread starts:
  `include_history` quotes the ticket's last 10 public replies (as the `templates` history, whatever
  the design's history setting) under the first message only; `forward_attachment_ids` sends
  attachments of the ticket's public replies along with it, as copies on the thread's message that
  share the stored file. Notes, other threads and inbound mail that failed sender checks never go.
  An id that is not an attachment of the ticket's public replies, or is one of mail that failed
  sender checks, is a `422`; attachments of one message are limited to 25 MB in all.
- `forward_message_id` forwards one email of the ticket's conversation in full under the first
  message, in place of `include_history` (both is a `422`): a public reply as `include_history` would
  quote it (a customer's email that passed sender checks, or a reply that went out), of the same
  ticket (`422` otherwise). The email gets the conventional header (`---------- Forwarded message ---------`,
  then From `name <email>`, Date, Subject, To and Cc), then its HTML in full: the kept original
  (`full_html`: an inbound email with what it quoted, a reply as it went out with its layout and
  signature) when there is one, else the body, sanitized again with the email policy and without its
  style sheets, which would restyle the message around it. Its inline images go in their places as
  inline parts of a `multipart/related` body (`Content-ID`, as a reply's own inline images): when the
  thread starts, they are copied onto its first message as inline attachments sharing the stored file,
  outside the 20-file limit and inside the 25 MB one. Any other image pointing at our attachments is
  left out. Its other files go only as `forward_attachment_ids` (the app preselects them). The first
  message's `body_html` may be empty when it forwards. An email deleted before its forward goes out
  fails it (`failed`, "The forwarded email is no longer in the ticket's conversation.") rather than
  send its images alone. The team's copy of what went out is the message's original, as for every email we send.
- An inbound email that answers one of a thread's messages (`In-Reply-To` / `References`, or our
  Message-ID format) lands in that thread, whoever sends it, as an inbound note with the email's
  sender, recipients and attachments. The sender does not become a contact. A ticket that is
  `pending` or `on_hold` opens again (`status_changed` with reason `thread_replied`) unless the email
  failed sender checks; a solved or closed one keeps its status. The assignee gets a `thread_replied` notification.
- A new message in a closed thread opens it again. Closing a thread only marks it done.
- Merging a ticket moves its threads to the target with their messages.
- Events: `thread.created` and `thread.updated` (contracts/events.md); the messages themselves are
  `message.created` / `message.updated` like any note.

#### Search

`q` on `GET /v1/tickets` and `GET /v1/search` finds a ticket by its number (`#123`) or alias, and by
words, full or as prefixes, in its subject, its fields, any of its messages (not deleted ones) and its
contact's name, email and phone. A number reference (`#12`) does not match by prefix in messages.

- Addresses: a `q` that is one address-like word (letters, digits and `@ . + _ -`, with a letter)
  also finds the tickets whose contact has a matching address, primary or extra, or one of whose
  messages is from, to or cc'd one. An address is searched as its words (split at `@`, dots, plus
  signs, underscores and hyphens): the query's words in that order, the last one as a prefix, so
  `buyer@example.com`, `example.com`, `example` and `buy` all find `buyer@example.com`. Contacts in
  `/v1/search` and `/v1/ai/search` match the same way.
- `/v1/search` lists the tickets of the address first, newest first, then the other matches; up to
  8 in all. The whole list is `GET /v1/tickets?q=` (the app's "See all": every status but spam,
  paged).
- `/v1/ai/search` (contracts/ai.md) adds the same address matches and the contact's words to its
  full-text part. The address's tickets lead its results; for a query that is an address or a
  domain, the full-text matches then come before semantic ones.
- Every lookup reads an index (migration 000775: `address_words`). Private teams' tickets follow
  contracts/teams.md "Visibility" here as in every list.
- A ticket whose `custom.previous_ticket_id` is set follows a closed one ("Follow-ups of closed
  tickets" below); the app reads the earlier ticket with `GET /v1/tickets/{id}`, which is `404`
  when the reader may not see it, and then does not name it.

#### Contact emails

A contact has one primary email (`email`) and any number of extra addresses (`emails`). An address
belongs to one contact in a workspace, whether primary or extra; the database holds that for every
writer (`409` on any attempt, `PATCH` and `POST /v1/contacts` included).

- Mail from an extra address lands on the contact: inbound email, `POST /v1/tickets` with `contact`
  and imports find the contact by any of its addresses, and a new address still makes a new contact.
- A contact is blocked at every address. `GET /v1/contacts?q=` and search find a contact by an extra address.
- The primary address stays what replies, templates and the customer portal use: portal sign-in is by
  the primary address alone, and a visitor's typed address never links to a contact, extra addresses
  included (the widget keeps it as `custom.widget_email`).
- Extras sit beside a primary address: a contact without one gets no extras, and the primary of a
  contact with extras can't be cleared (`422`; make an extra the primary instead).
- `contact.updated` carries the contact with its `emails`.

#### Contact verification

A chat visitor proves who they are in one of two ways, and `Contact.verification` says whether they have:

```ts
type ContactVerification = {
  status: "verified" | "unverified" | "none";
  via: "email" | "identity" | null; // how a verified contact proved it; null otherwise
  verified_at: string | null;
};
```

- **`verified`, via `identity`**: the visitor signed in on a widget with identity verification
  (`POST /v1/widget/session` with a valid `user_hash`): the host product vouched for them. It stays.
- **`verified`, via `email`**: the visitor opened a link we emailed to the address they gave in the widget and
  confirmed it. It holds while that address is still one of the contact's (primary, extra, or the widget's claim
  `custom.widget_email`); a changed address is `unverified` until it is confirmed in turn.
- **`unverified`**: a contact the widget created (`custom.source: "widget"`) with an address that is not proven:
  typed in the widget's email form, or sent by the host page without `user_hash`.
- **`none`**: neither: an anonymous visitor with no address, or a contact the widget did not create.

Typing an address never verifies anyone or links the visitor to another contact: while it is unproven, an address
another contact holds stays the visitor's claim (`custom.widget_email`) on a contact of their own. The chat works the
same either way.

A widget session makes no contact until the visitor writes ("Widget", `POST /v1/widget/session`), so a visitor who
has not written has nothing to verify yet: their session answers `none` and asks for no link. The first message makes
the contact with the address the session remembered (`unverified`, or `verified` via `identity` for a signed-in
visitor), and the widget then asks for the link its email form would have.

**Merging on verification.** When the visitor confirms an address another contact holds (its primary or an extra; the
oldest such contact), their contact is that person's duplicate, and merges into it in the same transaction, as
"Merging contacts" does: their chats and messages move to it, it takes their proof (so it is `verified` via `email`),
and the claim leaves its `custom`. Audit `contact.merged` with `{from, tickets, reason: "email_verified"}` and no actor;
events `contact.deleted` (the visitor's), `contact.updated` (the stayer) and `ticket.updated` for each moved ticket. The
merge ends the visitor's widget sessions like any merge: the browser that typed the address is not proven to be the one
that opened the link, so it never reads the stayer's conversations. Their widget gets `contact.verified` with
`merged: true`, starts over as a new visitor and says the chat is now with their other conversations under that address, where the team's
replies reach them by email (contracts/teams.md "Chat follow-up"). A merge the contacts refuse (one blocked and one
not, or two different `external_id`s) leaves them apart, the visitor verified on their own.

The link:

- The widget asks for it with `POST /v1/widget/verification` after the visitor sends its email form. One link at a
  time: while a link to the contact's address still works, nothing is sent unless `resend` is true, so the form sent
  again sends no duplicate. A verified contact, or one without an address, gets nothing. Resending waits a minute
  after the last link; one contact, and one address across the workspace's contacts, get at most 5 links a day
  (`429 verification_too_soon` before `resend_at`), and one IP at most 10 an hour.
- The platform mailer sends it ("Confirm your email address for {brand}", button "Confirm email address"), for the
  brand of the widget that asked and in its email layout (contracts/templates.md "Email design"), to
  `{APP_URL}/chat/verify#token=…`. Its words are the customer-facing catalogs' (`chat_verify.email_*`) in the
  widget's language (`locale`), else the brand's, else the workspace's, else English. The token rides in the fragment; it works 48 hours, is
  stored hashed and is used once.
- The page reads it with `POST /v1/public/chat-verification`, which changes nothing (mail scanners open links), and
  verifies on the visitor's click with `POST /v1/public/chat-verification/confirm`: the contact's `verification`
  becomes `verified` via `email`, their open links to that address are used up, a duplicate merges (above), and
  `contact.updated` (agents) and `contact.verified` (the visitor's widgets, contracts/events.md) are published in the
  same transaction.
- An expired or used link, one whose contact is blocked or no longer has its address, answers `404 invalid_link`,
  except that a link whose address is verified answers `status: "verified"`.
- Links are deleted a day after they expire.

#### Merging contacts

`POST /v1/contacts/{id}/merge` folds one contact into another when they are one person, in one
transaction, and cannot be undone. The contact in the path is removed; `into` stays.

- Moves to the contact that stays: tickets, messages the contact wrote, calls, uploads and labels
  (the union). Its primary and extra addresses become extra addresses of the one that stays ("Contact emails"), so
  mail from any of them lands there from then on.
- The one that stays keeps its name, phone, company, external id and primary email, and takes the removed one's where
  it has none (its primary address then becomes the stayer's primary). Notes are joined (the stayer's first), and
  `custom` and `fields` merged with the stayer's winning.
- The removed contact's customer-portal sign-in and sessions, and its chat widget sessions, end with it: a browser
  holding one never reads the stayer's conversations.
- Verification ("Contact verification"): the stayer takes the removed contact's proof when it has none, or only an
  email proof against the removed one's identity. An email proof goes with its address, which the stayer now has.
- Refused: the same contact; a blocked and a not blocked contact (block or unblock first); two different
  `external_id`s, which are two identities the host product vouches for.
- Audit entry `contact.merged` (with the removed id and the number of tickets), events `contact.deleted` (removed),
  `contact.updated` (stayer) and `ticket.updated` for each moved ticket.

#### Drafts

A ticket has at most one shared draft: a pending reply body staged for whoever opens the ticket
next, by a teammate or by an API client such as an AI agent over MCP (`draft_reply`,
contracts/agent.md), or saved from the composer ("Save as shared draft"). It is the ticket's, not the
staging credential's: every teammate who can see the ticket sees the same text and files in their
composer, and the app says who saved it last and when.

```ts
type Draft = { ticket_id: string; body_html: string; body_text: string; attachments: Attachment[];
  by: { type: "user" | "api"; name: string; user?: UserRef /* type user: who saved it last */ }; updated_at: string;
  version: number /* moves on with every save */ };
```

- Whoever opens it edits it in the composer and saves it again (`PUT` with the `version` it was
  opened at) or sends it as their own reply through `POST /v1/tickets/{id}/messages`, like any reply.
  Nothing is attributed to who staged it.
- Editing together: the last save wins, but a save that names its `version` is refused with
  `409 draft_changed` when someone else saved since. The app then says so, keeps what was typed and
  offers to load their version or to save its own over it. A new draft is saved with `version: 0`,
  so one saved meanwhile by a teammate is never replaced unasked. `PUT` without `version` (an API
  client or `draft_reply`) always applies.
- `attachments` are the files staged with it: uploads (`POST /v1/attachments`) not on a message
  yet. They are the ticket's while the draft holds them: every teammate who sees the ticket may open
  them and send them in `attachment_ids` of a reply or note on this ticket, or keep them when saving
  the draft again; the uploader rule holds for everything else. The purge of stale uploads leaves
  them; a reply going out takes the ones it sends, and sending or discarding the draft frees the rest.
- A reply going out on the ticket clears the draft, whoever or whatever sends it: the composer,
  a support channel thread, Ollie. A customer's message or a note leaves it. `PUT` replaces it;
  `DELETE` discards it without sending.
- This is not Ollie's suggested reply (contracts/agent.md "Email"), which answers one customer
  message and is sent as written, attributed to the agent.
- Event: `ticket_draft.updated` (contracts/events.md) with the draft, or `null` once it is gone. It
  is about the ticket, so a private team's ticket tells that team only.

#### Reply drafts

A member's own unsent reply on a ticket, saved as they write so it follows them to another device
and survives a refresh. It is the member's alone: no teammate, admin or API key reads it. Saving it sends no event;
scheduling, moving, cancelling, sending or keeping a scheduled reply sends `reply_draft.updated`
to the member alone (contracts/events.md). The app saves it a moment after typing stops and fills an empty reply box with it
when the ticket opens; a reply box that already has text keeps it and replaces the saved one. The reply box has one text for
replies and notes, saved only while writing a reply; when that text goes out as a note, the app discards the draft it saved.

```ts
type ReplyDraft = { ticket_id: string; body_html: string; attachments: Attachment[]; updated_at: string;
  to: string[] | null /* null: the customer's reply address */; cc: string[]; bcc: string[];
  mailbox_id: string | null /* the address it goes from when one was picked, while it is there and not disabled */;
  from_account: { account_id: string; email: string; reply_to: string } | null /* one of the member's Collab addresses, while they see its account */;
  schedule: { send_at: string; cc: string[]; bcc: string[]; status: string | null; mailbox_id: string } | null;
  send_error: "" | "merged" | "not_visible" | "cannot_send_from" | "member_gone" | "refused" | "failed" };
```

- One per member and ticket. The member's reply going out on the ticket (`POST /v1/tickets/{id}/messages`,
  a support channel thread or any other path through `domain.AddMessage`) clears their draft; a teammate's
  reply does not. Their note in the ticket's own conversation (not a side conversation) clears it too when the note's
  text, whitespace aside, is the draft's or begins with it; a draft with other words stays. A scheduled reply stays
  until it goes out. `PUT` with nothing in it, or `DELETE`, discards it. It goes with the ticket, or the member.
- Its recipients come back with it: the app fills To, Cc, Bcc and the address it goes from as they were. An address
  removed or disabled since, or a Collab account the member no longer sees, reads as `null`, and the reply goes from
  the ticket's address. Recipients without words or files are no draft. Scheduling a reply keeps its recipients in the
  draft, so cancelling the schedule leaves them in the reply box.
- `attachments` are uploads (`POST /v1/attachments`) not yet on a message. The purge of stale uploads
  (24 hours) leaves the ones a draft holds, and a draft untouched for 30 days is deleted, which frees them.
- It is not the ticket's shared draft above, which a teammate or an AI agent stages for whoever opens the ticket.

A member can schedule a reply with `POST /v1/tickets/{id}/reply-draft/schedule`,
`{send_at, reply}`. `reply` is the message send body (`kind: "reply"`); replies written from
notes cannot be scheduled. `send_at` is an RFC 3339 timestamp between one minute and 365 days
from now. The response is `{draft}`. Leaving `reply` out moves an existing scheduled reply.
`DELETE /v1/tickets/{id}/reply-draft/schedule` cancels sending and returns `{draft}`, keeping
its words and files. `POST /v1/tickets/{id}/reply-draft/send` sends immediately and returns
the message (201). These routes require a signed-in agent with `tickets:write`.

Scheduling validates the reply as sending would. A River job sends it as the member at the
chosen time, checking their current role, workspace, ticket visibility and sender permissions.
The message timestamp is the actual send time. Jobs from a cancelled or moved schedule do
nothing. Transient failures retry up to three attempts; a refused or exhausted send keeps the
draft with `send_error`, a code the app words: `merged` (the ticket was merged into another),
`not_visible` (the ticket is gone or hidden from the member), `cannot_send_from` (the member may
no longer send from its address), `member_gone` (the member left, was suspended or is below agent),
`refused` (the reply was refused as a send now would be) or `failed` (every try failed). The member
gets a `scheduled_reply_failed` notification with it as `reason`. Merging a ticket keeps the replies
scheduled on it the same way (`merged`; the member who merged it is not notified about their own),
and scheduling or sending now on a merged ticket is 409 `ticket_merged`. Scheduled drafts are exempt from the 30-day draft purge. Sending
another reply preserves a scheduled draft. Autosave refuses edits while scheduled (409);
cancel first to edit. A plain draft DELETE preserves a scheduled reply, so an empty autosave
cannot cancel it. The app shows the scheduled time in the device timezone and the reader's locale.

#### Labels and custom fields

Labels are the API's `tags` (routes, body members and event names keep that word).
- Names: 1..50 characters, letters, digits, spaces and `- _ . / : & + #` (no `<`, `>`), unique per workspace ignoring case.
  Descriptions 0..300 characters, no `<` `>` or control characters. Group names 1..50, same rules. At most 1000 labels.
- Applying labels by name (`tags`, `add_tags`, `remove_tags`, the `add_tag` action, AI triage) creates missing labels unless
  `settings.label_creation` is `"admins"`. A label whose `applies_to` lacks the record's kind is `422` (`tags`/`add_tags`); automations
  and triage skip it. Archived labels are hidden from pickers (`?archived=false`) but stay on records and still apply by name.
- **Exclusive groups**: a record holds at most one label of an exclusive group. Adding one removes the others of that group
  (activity `untagged` for each); when one write names several labels of the same exclusive group, the last one named wins. This holds
  for ticket, contact and company writes, bulk, automations and AI triage (enforced in `internal/domain`). Making a group exclusive does
  not rewrite existing records; the rule applies on their next label change.
- `usage` counts the records (not deleted tickets) carrying the label; `tickets` leaves out private teams' tickets (contracts/teams.md).
- New workspaces get coloured labels plus an exclusive **Type** group: Question (blue), Problem (orange), Bug (red),
  Feature request (violet), Billing (green), and ungrouped VIP (amber) and Feedback (teal).

Custom fields (`/v1/custom-fields`):
- `key`: `^[a-z][a-z0-9_]{0,39}$`, unique per entity, immutable (as are `entity` and `type`). `name` 1..60 and option labels 1..60
  without `<` `>` or control characters; `description` 0..300. At most 100 fields per entity and 200 options per field. Option
  `id` is `^[a-z0-9_-]{1,40}$`, defaulting to a slug of its label; `color` defaults to `gray`.
- Values (`fields` on create and PATCH, merged; `null` clears; unknown keys are `422`): `text` string 0..1000 (single line),
  `long_text` 0..10000, `number` finite JSON number, `select` an option id, `multi_select` option ids (unique), `date` `YYYY-MM-DD`,
  `checkbox` boolean, `url` an http(s) URL up to 2000, `email` an address (lowercased), `user` a workspace member's user id.
  An empty string or empty list clears too. Archived fields keep their values but refuse changes (`422`).
- `required_on_solve` (tickets only): moving a ticket to `solved` or `closed` (PATCH, bulk, a reply with `status`) while the field
  is empty (absent; for `checkbox`, not `true`) answers `422 field_required` with `detail` naming the field and
  `errors: [{location: "body.fields.<key>", message}]` (one per missing field). Archived fields, automations, merges and the
  auto-close job are not held back.
- Filters: `field.<key>=<v>` uses the type's default op (`eq` for text-like, number, date, checkbox; `any` for select, multi_select
  and user), or `field.<key>[<op>]=<v>`. Ops by type: text, long_text, url, email: `eq ne contains not_contains set not_set`
  (case-insensitive); number, date: `eq ne gt gte lt lte set not_set`; checkbox: `eq ne set not_set` (`eq false` also matches unset);
  select, user: `eq ne any none set not_set`; multi_select: `any all none eq ne set not_set` (`eq` = has that option). `any`, `all`
  and `none` take a comma separated list; `user` accepts `me`. Views store the same as `filters.fields`. Unknown keys or ops are `422`.
- Sort: `sort=field.<key>` for text, number, date, checkbox and select (option order) fields; records without a value sort lowest.
- Search: `q` on tickets, contacts and `/v1/search` also matches text-like field values and select option ids.
- Changes log a `field_changed` activity per key on tickets and add `"fields"` to `ticket.updated` `changes`; contact and company
  events carry the new `fields`. Webhooks receive the same objects.
- Roles: definitions (labels, groups, fields) are managed by admins (API keys `settings:write`); everyone reads them (viewers; keys with
  `settings:read`, `tickets:read` or `contacts:read`). Agents apply labels and set values (`tickets:write` for tickets,
  `contacts:write` for contacts and companies). Definition changes are audit-logged (`tag.*`, `tag_group.*`, `custom_field.*`).

Automations: conditions take `field.<key>` (ticket field) and `contact.field.<key>` (the ticket contact's field) with the ops above
(`equals`/`not_equals` are `eq`/`ne`); `set`/`not_set` ignore `value`. The `set_field` action sets ticket field `field` to `value`
written as a string (`"12.5"`, `"true"`, `"2026-10-11"`, comma separated option ids; `""` clears); it is validated when the
automation is saved and skipped at run time if the field was archived or deleted since.

`merge_into_open_ticket` (trigger `ticket_created` only; another trigger is `422`) merges a new email ticket the customer opened into
their earlier ticket, for a customer who writes again without replying in the thread. It merges into the most recent other
ticket (by its last reply, else its creation) that is of the same contact, brand and channel, created before it, `open`,
`pending` or `on_hold`, not spam, deleted or merged, created or replied on within `value` days, and, with `same_subject`, about
the same subject: equal once reply prefixes (`Re:`, `Fwd:`, `AW:`, `TR:`...), ticket tags (`[#123]`), extra spaces and case are
dropped (an empty subject or `(no subject)` matches none). A merge never changes who sees a message: both tickets are of one
team, or neither is of a private team. It is skipped for a ticket without a contact, one the team started (no customer message),
mail that failed sender checks, and a ticket solved, closed or marked spam earlier in the run. The merge is the
`POST /v1/tickets/{id}/merge` one, by actor `automation` (`merged` activities on both tickets carry `automation_id` and
`automation_name`); then the ticket merged into is set `open` when it was `pending` or `on_hold`, and its assignee (else whoever
hears of an unassigned ticket) gets a `customer_replied` notification. When it merges, the automation's other actions are skipped
and nothing else runs on the merged ticket: no later automation, `ticket_updated` chain, auto-assignment or new ticket
notification. With nothing to merge into, the other actions run as usual.

#### Time automations

An automation with trigger `time` runs on tickets that have been quiet a while, such as "a pending ticket the customer has not
answered for 3 days opens again, without its assignee". Its conditions may hold durations, in whole hours from 1 to 8760,
compared with `gt` (more than) or `lt` (less than):

- `hours_since_update`: since the ticket last changed (`updated_at`: a message, a note, any field).
- `hours_since_status`: since its status last changed (its newest `status_changed` activity that changed it), else since it was created.
- `hours_since_customer_reply`: since the customer's last reply (`last_customer_message_at`).
- `hours_since_agent_reply`: since the team's last reply to the customer: an agent's, the API's, Ollie's or an automation's.

A ticket without a customer or team reply holds no condition on it. Duration conditions on another trigger are `422`, and so is a
time automation without one that uses `gt`, or with an `ai_decide` condition. The other conditions and actions are those of any
automation (`merge_into_open_ticket` stays `ticket_created` only). Durations count calendar time, not business hours.

The job `helpdesk.time_automations` runs every 5 minutes. For each enabled time automation of a workspace that is not
suspended and has tickets on, in the workspace's order, it reads up to 200 tickets, oldest change first, that are not closed,
spam or deleted, match its durations and its status conditions, and it has not checked at their current version. Each ticket
runs in its own transaction under the ticket trigger's lock, as a trigger does: the conditions are checked again, the actions
run attributed to the automation (`actor` `automation` with `automation_id` and `automation_name`), `run_count` grows, and what
they change runs the `ticket_updated` automations and, when the team changed, auto-assignment. Then the ticket is recorded
(`automation_time_runs`: automation, ticket, the ticket's `updated_at` as the run left it), matched or not, so the automation
checks it again only after the ticket changes. A quiet ticket is acted on once, an automation's own changes never make it run
again, and a ticket an agent sets pending again runs it again once it has been quiet long enough. Private teams change nothing:
automations act on every ticket of the workspace.

#### Profile pictures and logos

- Every `avatar_url` points at `GET /v1/images/{id}` on this API: pictures from any source are fetched and processed
  server-side and never hot-linked. Processing decodes PNG, JPEG, GIF (first frame) or WebP only (by content, not name or
  header), refuses anything else (SVG, HTML, ICO with bitmap entries), caps input at 5 MB and 4096 px a side (16 Mpx), applies
  EXIF orientation, crops people to a square (logos are fitted, not cropped), resizes to 256 and 64 px and re-encodes PNG
  without metadata. Uploads answer `413 too_large`, `422 unsupported_image` or `422 image_too_large`.
- Sources, highest first. Agents: `upload` > `oauth` (the Google or GitHub picture at sign-in; Microsoft and OIDC sign-ins
  carry none). Contacts: `upload` > `widget` (verified widget sessions) > `gravatar` (only with `settings.gravatar`, looked up
  as `sha256(lowercased email)` with `d=404`). Companies: `upload` > `domain` (with `settings.domain_logos`: the domain's
  `apple-touch-icon`, manifest icons, `<link rel=icon>` and `/favicon.ico` PNG entries; or the logo provider the instance
  configures). A workspace logo is `upload` only.
- Fetches use https only, refuse private, loopback and link-local targets (re-checked on each redirect, at most 3), take at
  most 10 seconds, read at most 5 MB and accept only image content types (HTML for the domain's home page, at most 512 KB).
- Automatic pictures are refreshed every 30 days. A miss (404, nothing usable, an error) is remembered and retried after
  1, 2, 4, 8, 16, then every 30 days. New contacts and companies are looked up within minutes; turning `gravatar` on looks up
  every contact without a picture, turning it off removes Gravatar pictures.

#### Assignment

- Mode per ticket: the rule for its team, else the rule for its mailbox, else `settings.auto_assign`. A team's rule is also its
  `assign_mode` (contracts/teams.md). Modes: `none`,
  `round_robin` (the next eligible agent after the last one picked in that pool), `load_balanced` (the eligible agent with the
  fewest open and pending assigned tickets; ties go round robin).
- Pool: the `lead`s and `member`s of the ticket's team, else of its mailbox's team, else every owner, admin and agent.
  Observers and viewers are never assigned. Eligible: `presence` is `online` and `open_tickets < max_open_tickets` (when set). With nobody eligible the ticket
  stays unassigned.
- It runs in the ticket trigger after automations, on `ticket_created`, on `customer_replied` and when the team changes
  (by an agent, an automation or a deleted team's `move_to`), for tickets that are unassigned, not spam and not solved or closed. The `assigned` activity has actor `system` and `via` the mode.
- Chats (`settings.chat_assign`, `chat_mode` in `/v1/assignment`; default `none`): with `round_robin` or
  `load_balanced`, a chat (`channel` `chat`) follows this rule instead of its team's, mailbox's or the workspace's. Pool
  and eligibility as above, plus the skill `settings.chat_assign_skill_id` (`chat_skill_id`) when set, together with the
  ticket's own required skills. When the answer bot takes chats (the instance has AI, `ai.enabled` and
  `ai.widget_answers`), a chat is not assigned before the bot hands over, since an assignee stops the bot: it is assigned
  in `MarkAIHandoff` (the bot or the visitor asks for a person, or the bot's reply limit), or when the bot stays silent
  (its monthly cap, no AI balance, the provider failing); else at `ticket_created`. With nobody eligible it stays unassigned (and the hand-over notifies as below),
  and is tried again on the visitor's next message (`customer_replied`). A chat with an assignee keeps them. The
  `assigned` activity has actor `system`, `via` `chat` and `mode`; at a hand-over that assigned, only the assignee is
  notified (`assigned`, no `ai_handoff`). The web app shows an `assigned` notification whose `data.channel` is `chat`
  as a sticky pop-up on any page, with the live chat sound and the browser tab's title blinking, once per chat, until
  the chat is opened or the pop-up closed; its Open opens the chat in a new tab, so the page the member is on stays.
- `presence` is `away` when `availability` is `online` but `auto_away_minutes` > 0 and the member was not seen (sign-in,
  token refresh, `POST /v1/me/heartbeat`) for that long. `auto_away_minutes`: 0 or 10..1440, default 0.
- Rules: at most 200, one per target, targets must be the workspace's mailboxes and teams (deleting one deletes its rule).
- New tickets nobody is assigned to are announced with a `new_ticket` notification, in the `ticket_created` trigger
  after auto-assignment: only a ticket still unassigned, not spam, not solved or closed and not handed off by the bot
  (`custom.ai_handoff`). The person who created it is never told. Who hears follows `settings.new_ticket_notify`, for
  the ticket's team, else its mailbox's team (the assignment pool):
  - `auto` (the default): the team's leads and members (not observers or viewers), or every owner, admin and agent
    when there is no team, when that is at most 5 people; when more, the team's leads, or the owners and admins when
    there is no team or it has no lead (at most 5).
  - `everyone`: the team's leads and members, or every owner, admin and agent (at most 50).
  - `leads`: the team's leads, or the owners and admins (at most 50).
  - `off`: nobody.
  A team with nobody to work it falls back to its leads, else the owners and admins. Then anyone who turned the team's
  notifications off (`NotificationPreferences.teams`) is left out. `hd.Notify` still skips anyone who
  may not see a private team's ticket.
- Follow-ups of closed tickets: an email that answers a `closed` ticket opens a new ticket with `custom.previous_ticket_id`
  (closed is final). With `settings.followup_keeps_assignee` (default false), that ticket is created assigned to the closed
  ticket's assignee, when they are still an owner, admin or agent who is not suspended (as auto-assignment requires) and,
  when the new ticket's team is private, on that team; otherwise it is created unassigned, as without the setting. Not for
  mail from a teammate's own address or mail that failed sender checks. It logs `assigned {from: null, to, via:
  "previous_ticket", previous_ticket_id, previous_ticket_number}` with actor `system` (both `null` when the closed ticket is
  in another, private team, as a merge's `into_number` is) and sends the assignee `assigned`; auto-assignment then leaves it
  alone and no `new_ticket` notification goes out.
- A customer's reply on a ticket nobody is assigned to (`customer_replied` trigger, after auto-assignment) goes, as
  `customer_replied`, to the same people under the same rules (not spam, solved, closed or with the answer bot); on an
  assigned ticket it goes to the assignee.
- While the answer bot takes a new ticket on, nobody hears until it hands over (the `ai_handoff` notification): a chat
  when the instance has AI and the workspace's `ai.enabled` and `ai.widget_answers` are on; an email to an address with
  `ai_answers` on and `ai_answers_mode` `send` (Ollie replies itself; with `draft` people hear at once), within the
  hours it answers (`ai_answers_outside_hours`: only while business hours are closed), unless the sender is one of the
  workspace's members or addresses.

#### Triage

`/v1/triage` is the one place to set up Ollie's triage: `auto_triage` (`settings.ai.auto_triage`), `fields`
(`settings.ai.triage_fields`, default `priority`, `severity` and `labels`: `priority` lets triage raise priority, `severity`
lets it set or raise severity, `labels` lets it add labels, `team` lets it set the team of a ticket that has none; sentiment,
language and category are always recorded), `threshold` (`settings.ai.triage_threshold`, 0.5..0.99, default 0.7) and
`assign_after_triage` (`settings.ai.assign_after_triage`, default false): after Ollie triages a new ticket, it is assigned by
the resolved mode (of the team triage picked, when it picked one), or `load_balanced` when that mode is `none`, with actor
`ai` and `via: "triage"`. A decision whose confidence is below `threshold` is not applied; it is kept as a suggestion an
agent accepts or dismisses (contracts/ai.md "Decisions"). `engine` reports the decision engine: `typesafe` (Jev by
TypeSafe, calibrated confidence), `llm` (the configured AI model's structured output, applied without a confidence gate) or
`none`.

#### Business hours

`BusinessHours` lives in `settings.business_hours`. Up to 3 ranges per day, `start < end`, on the quarter hour (`24:00` ends a
day); up to 100 holidays (closed all day). An SLA policy with `business_hours: true` counts its minutes only while the
workspace is open, in its timezone; with business hours off or an empty week it counts every minute. A ticket of a team with
its own `business_hours` counts those (in the team's timezone, else the workspace's). Due dates are computed when the policy
is applied (ticket created, priority or team changed), later by the ticket's `sla.paused_seconds`.

#### SLA pause

A policy with `pause_while_waiting: true` stops a ticket's clock while it is `pending` or `on_hold`. Every write that changes
a ticket's status (a patch, an automation, a customer's reply that reopens it, a merge) brings the pause in step in the same
transaction, and so does applying a policy:

- entering `pending` or `on_hold` sets `sla.paused_at` to now;
- leaving them clears it and moves each due date that was still running when the pause began (first response while
  unanswered, resolution) later by the paused time, which adds to `sla.paused_seconds`. A policy that counts business hours
  moves them by the open time in the pause. A due date that had passed before the pause stays, and so does its breach.

While paused the clock stands at `paused_at`: the SLA scan records a breach only for a due date before it, `breached`,
`overdue` (`/v1/tickets/counts`, `/v1/tickets/summary`) and the app's timers read the time left at that moment, `due_soon`
leaves the ticket out, and the app shows the timer as Paused. Reports count breaches against the moved due dates. Turning the
setting on or off applies from the next SLA scan (every minute): a waiting ticket pauses then, a paused one resumes; it does
not rewrite the past.

#### Onboarding

Steps, in order, and when each is done: `connect_mailbox` a mailbox exists; `invite_teammate` another member or a pending
invitation; `upload_photo` the caller has a picture; `install_widget` a widget session was ever opened; `publish_article` a
published article; `setup_triage` auto-assignment is not `none` anywhere or auto-triage is on; `create_label` a label other
than the seeded ones; `try_ollie` any Ollie feature was used in the workspace; `setup_ai_agent` (admin) the AI agent's setup
checklist is complete (`GET /v1/ai/agent/setup`, `contracts/agent.md` "Setup"). Titles are English copy the app may override.

The steps follow the workspace's products (effective availability, "Products"). With Tickets on they are the nine above.
With Tickets off they are `connect_mail_account` the member sees a Collab mail account, and `share_mail_account`
the member sees a shared account with someone added (contracts/collab.md "Who sees what"), when Mail is on; then
`invite_teammate` and `upload_photo`.
Switching a product changes the steps on the next `GET`; `done_count` and `total` count the steps returned.

The first person to create a workspace is asked what it is for (the app's first-run step, only when Mail is available):
a shared inbox sets `tickets_enabled: false`, a help desk `mail_enabled: false`, both changes nothing. It is an ordinary
`PATCH /v1/workspace` of the existing switches and can be changed later in workspace settings.

#### Changelog

Product updates a workspace publishes on its help centers (contracts/teams.md "Serving") and through
`/v1/public/help/{slug}/changelog`, so a team can post them from its own release tooling with an API key
(`changelog:write`) and show them in its product.

- An entry is a draft or published. `published_at` is the date it carries: given, or set the first time it is
  published (and kept when it is unpublished, so republishing a fix does not move it). A published entry dated
  in the future is scheduled: nothing public shows it before then, and no job runs at that moment.
- `categories` are free names (up to 5 per entry, 32 characters each, whitespace collapsed); a second spelling
  of one already on the entry is dropped. Filters match them without case. Pages and the app colour each by its
  name (`toneFor`).
- Body HTML is the rich-text allowlist (`hd.SanitizeRich`, without the article blocks of "Article body");
  images are `/v1/attachments/...` uploads or https URLs ("Article and changelog files").
- A brand's entries go with it when it is deleted (`changelog_entry.deleted` each); null is every brand.
- The slug is taken from the title unless given; a slug in use is `409 conflict`. Entries and articles have
  separate slugs.

#### Article body

An article's `body_html` is sanitized with `hd.SanitizeArticle` as it is created, edited, imported or published
from the wiki, and again as the help center shows it: the rich-text allowlist (paragraphs, headings, lists,
quotes, code, links, images from https or our attachments) and the wiki blocks that read the same for anyone,
each value checked as the wiki's are (contracts/wiki.md "Blocks"):

| block | HTML |
| --- | --- |
| alignment | `style="text-align: left\|center\|right\|justify"` on `p`, `h1`..`h3`; no other style |
| block colour | `data-color` and `data-bg` on `p`, `h1`..`h3`, `li`, lists, `blockquote`, `details`: the wiki's nine tones |
| inline colour | `<span data-color>`, `<mark data-bg>` |
| to-do list | `<ul data-type="taskList"><li data-type="taskItem" data-checked="true\|false">`; the checkbox is drawn, never stored |
| toggle, toggle heading | `<details data-heading="1\|2\|3"><summary>…</summary><div data-type="detailsContent">…</div></details>` |
| callout | `<div data-type="callout" data-icon="<emoji>" data-tone="<tone>">blocks</div>` |
| columns | `<div data-type="columns">` holding `<div data-type="column">` |
| code | `<pre><code class="language-<name>">` |
| image | `<img src alt data-width="1..100" data-align="left\|center\|right" data-caption>` |
| table | `table`, `thead`, `tbody`, `tr`, `th`/`td` (`colspan`, `rowspan`, `colwidth`), `colgroup`/`col` (`style` width or min-width in px) |
| divider, figure | `hr`; `figure` and `figcaption` (imported articles) |

The wiki's own blocks never reach an article: mentions of people, links to pages, tickets and contacts, dates,
comments, footnotes, equations, files, media, bookmarks, embeds, synced blocks, buttons, databases, ticket lists,
subpages, the table of contents and block ids are dropped (from the wiki they keep their text, "Publishing" in
contracts/wiki.md). Nothing runs, loads a frame or styles freely: no `script`, `style`, `iframe`, event handler or
class but a code block's language survives. The help center draws the blocks in its own style sheet, light and
dark, without inline styles (`hd.ArticleLayout`: a captioned, sized or aligned image becomes a `figure`, a table
scrolls in a wrapper, an alignment becomes `data-align`). Excerpts, search snippets and what Ollie reads take the
text with each table row on a line (`Plan | Price`) and each to-do as `[x]` or `[ ]` (`hd.ArticleText`).

#### Article and changelog files

A knowledge base article or changelog entry names one of our files as `/v1/attachments/<id>` (in `src`,
`data-src` or `href`). The API stores that plain path: a link to the file at the API's address, signed or not,
is stored as its path. As an article or entry is created or edited, each upload its body names that the person
or key saving it uploaded, and that nothing else holds (a message, a wiki page, another article or entry, an
unsent reply draft), becomes its own (`attachments.kb_article_id` / `changelog_entry_id`, migration `000765`,
which also gave existing articles and entries the uploads they name, a published one first, then the oldest).
A file the body no longer names, and every file of an article or entry being deleted, passes to another article
of the workspace whose body names it (a published one first, then the oldest), else to such a changelog entry
(a shown one first), so a help center that shows it keeps serving it; a file nothing else holds or names is
let go. The same happens for the articles and entries that go with a deleted brand (contracts/teams.md) and the
articles an import's undo removes (contracts/imports.md). An article's or entry's files:

- are kept while it is, published or not; the sweep of uploads nobody sent leaves them, as it leaves any upload
  the body of an article or entry of the workspace names. One let go is removed by the sweep a day later;
- stay its own: a reply or note can't send one in `attachment_ids` (`422`), and a message never takes one;
- are read by any member (`GET /v1/attachments/{id}`; `kb:read` or `changelog:read` for a key), and come signed
  (one to two hours) in every member's read (`GET /v1/kb/articles`, `/v1/kb/articles/{id}`, the changelog's
  equivalents, `/v1/search`, and a wiki page whose body names one), whichever article or entry the body
  belongs to, so the editor shows them to every agent;
- are public while a body the help center shows names them: a raster image an article or entry of the workspace
  holds is served from the help center's own address at `/_help/files/<id>` (contracts/teams.md "Serving") when
  an article the help center shows as published, or a changelog entry it shows (published and dated now or
  earlier), names it (without case) or holds it. Who holds it doesn't matter: a draft or an entry holding an
  image never hides it from a published article that names it. An upload no article or entry save claimed is
  never served there. The help center's pages, its Atom feed and the public API
  (`/v1/public/help/...` articles, collections, search, changelog) point every link to one of our files there,
  bodies stored before files were kept as plain paths included. Anything else there is `404`.

### Customer portal authentication (owner: backend-helpdesk)

The portal uses a separate customer identity for existing contacts; see [Customer portal](customer-portal.md).
The public routes below are rate limited and use Turnstile. They set `Cache-Control: no-store`.

| method | path | notes |
| --- | --- | --- |
| GET | `/v1/public/help/{workspace_slug}/portal/config` | Public brand config: `{title, logo_url, color, locale, locale_fixed, help_url, auth_mode}` (`auth_mode`: `local`, `oidc` or `local_and_oidc`). `help_url` is the active verified help-center host, or the configured default URL |
| POST | `/v1/public/help/{workspace_slug}/portal/auth/login` | `{email, password, turnstile_token}` → `{access_token, expires_at}` and sets the customer refresh cookie. Unknown contacts and invalid passwords receive the same invalid-credentials response. A legacy password that no longer meets policy returns `{change_password: true}` with no token or session. A brand whose `auth_mode` is `oidc` answers `403 password_sign_in_disabled` |
| POST | `/v1/public/help/{workspace_slug}/portal/auth/forgot` | `{email, turnstile_token, locale?}` → `204`. The response does not reveal whether an eligible contact exists; email lookup and delivery are queued. `locale` is the page's language, which the email is written in (contracts/customer-portal.md "Emails") |
| POST | `/v1/public/help/{workspace_slug}/portal/auth/reset` | `{token, password, turnstile_token, locale?}` → `204`. The one-time link is scoped to its workspace, contact and email snapshot; success consumes it and revokes the contact's other customer sessions, and emails the notice that the password changed in `locale` |
| GET | `/v1/public/help/{workspace_slug}/portal/sso/start` | `?redirect_to=` (a path under `/portal/{slug}`). `302` to the brand's identity provider (authorization code with PKCE S256, a nonce, a signed `oauth_state` and a browser-binding cookie), or back to the portal with `?sso_error=` |
| GET | `/v1/public/help/{workspace_slug}/portal/sso/callback` | The provider's redirect. Verifies state, binding, code, ID token and nonce, matches a contact, sets the customer refresh cookie and `302`s to the page asked for, or to `/portal/{slug}?sso_error={code}` |
| POST | `/v1/customer/portal/auth/refresh` | `{workspace_slug}` plus the customer refresh cookie → `{access_token, expires_at}` and rotates the cookie. The slug must resolve to the session's enabled help center |
| POST | `/v1/customer/portal/auth/logout` | Customer access token → `204`, revokes that session and clears its refresh cookie |

HTTPS uses the host-only HttpOnly `__Host-od_customer_refresh` cookie with SameSite=Lax and Path `/`; HTTP development uses `od_customer_refresh`. The cookie is accepted only without Origin or from the configured app origin, and is never returned in a body.

### Customer portal tickets (owner: backend-helpdesk)

These routes require a customer access token. The live customer session supplies both workspace
and contact identity. Member tokens, API keys and widget visitor tokens do not grant access.
A contact can read and reply to their own tickets, including tickets assigned to private teams.
Tickets belonging to another contact or workspace, spam tickets and deleted tickets return `404`.
Responses are `Cache-Control: no-store`.

```ts
type CustomerTicket = { id: string; number: number; subject: string; status: TicketStatus; created_at: string; updated_at: string };
type CustomerAttachment = { id: string; filename: string; content_type: string; size_bytes: number; url: string /* signed, 1 to 2 hours */ };
type CustomerMessage = { id: string; direction: "inbound" | "outbound"; body_text: string; created_at: string; attachments: CustomerAttachment[] };
```

| method | path | notes |
| --- | --- | --- |
| GET | `/v1/contacts/{id}/portal` | viewer, `contacts:read` → `PortalAccess {status: "none" \| "invited" \| "active", password, sso, invited_at, invite_expires_at, last_sign_in_at, brands: [{id, name, slug, auth_mode, default}]}`; `brands` are the brands whose help center is on, the default first. See [Customer portal](customer-portal.md#invitations) |
| POST | `/v1/contacts/{id}/portal/invite` | agent, `contacts:write`. `{brand_id?}` → `PortalAccess`: emails a 7-day, one-time link to choose a password. `422 no_email`, `contact_blocked`, `help_center_off`, `brand_required` (several brands' help centers on and no default among them), `password_sign_in_off` (the brand signs in only through its provider); `429 rate_limited` (5 links an hour per contact), `sender_rate_limited` (200 invitations an hour per member or API key), `workspace_rate_limited` (500 invitations an hour per workspace); the last two count for the whole instance. Audit `contact.portal_invited {brand_id}` |
| POST | `/v1/contacts/portal/invite` | agent, `contacts:write`. `{ids /* 1..100 */, brand_id?}` → `{sent, skipped: {no_email?, blocked?, active?, rate_limited?, sender_rate_limited?, workspace_rate_limited?, not_found?}}`: the same invitation for each, skipping and counting who cannot or need not be invited |
| DELETE | `/v1/contacts/{id}/portal` | agent, `contacts:write` → 204: removes the portal password, revokes portal sessions and closes open links. Audit `contact.portal_access_removed` |
| GET | `/v1/customer/portal/tickets` | `{data: CustomerTicket[], next_cursor: string \| null}`; `limit` defaults to 50, range 1..100. Ordered by `updated_at DESC, id DESC`; pass `next_cursor` as `cursor` for the next page |
| POST | `/v1/customer/portal/attachments` | multipart `file` (at most 10 MB) → `201` attachment `{id, filename, content_type, size_bytes, url}`. The customer's own unsent upload, attachable once to a new request (`attachment_ids`); 30 an hour. See [Customer portal](customer-portal.md#files) |
| POST | `/v1/customer/portal/tickets` | `{workspace_slug, subject /* 1..200 */, body /* 1..10000, plain text */, attachment_ids? /* at most 5 */}` → `201 CustomerTicket`. Opens a ticket on the portal channel for the signed-in customer, on the brand `workspace_slug` names, routed like any ticket; `404` when that brand's portal is off; 10 an hour per customer (`429 rate_limited`) and 500 an hour per workspace (`429 portal_busy`). See [Customer portal](customer-portal.md#starting-a-request) |
| GET | `/v1/customer/portal/tickets/{id}` | `CustomerTicket` |
| GET | `/v1/customer/portal/tickets/{id}/messages` | `{data: CustomerMessage[], next_cursor: string \| null}`; same bounded `limit` and `cursor`, ordered chronologically by `created_at ASC, id ASC`. Only public replies, with their text and files; notes, side threads, removed/purged/retracted messages and failed sender-check messages are omitted |
| POST | `/v1/customer/portal/tickets/{id}/messages` | `{body: string}` (1..10000 characters; whitespace-only refused) → `201 CustomerMessage`. Plain text is trimmed and safely converted to HTML for storage. Written as an inbound contact reply through the normal message transaction, ticket events and `customer_replied` trigger. Pending, on-hold and solved tickets reopen; closed tickets stay closed (closed is final for the customer; a team member reopens one by its status, or by merging an open ticket into it, `POST /v1/tickets/{id}/merge`) |

The customer shapes expose no internal ticket fields, agent identities, HTML, email headers,
attachments or internal activities. Replies accept only plain text; ticket creation, uploads, CCs,
status changes and side threads are outside these routes. Cursors are opaque, bounded to 512
characters and validated; malformed or incomplete cursors return `400`.

### Public, no auth (owner: backend-helpdesk)
| method | path | notes |
| --- | --- | --- |
| GET | `/v1/public/help/{workspace_slug}` | `{title, collections: KbCollection[], featured: KbArticle[], locale, logo_url: string \| null, favicon_url: string \| null}` published only. `{workspace_slug}` is a brand slug (the default brand's is the workspace slug); 404 unless that brand's help center is on. Lists only the brand's collections and articles and those of every brand. `title` is the brand's help center title, else its name; `locale` the brand's, else the workspace's; `logo_url` its help center logo, else its logo, else the workspace logo; `favicon_url` its help center favicon |
| GET | `/v1/public/help/{workspace_slug}/collections/{slug}` | `{collection, articles}`, the brand's and shared only |
| GET | `/v1/public/help/{workspace_slug}/articles/{slug}` | `?collection=` (a collection slug) → `KbArticle`, increments the views of that one article; the brand's and shared only. Slugs are unique per collection: `collection` picks the article in that collection; without it, the article in no collection, else the oldest with that slug |
| GET | `/v1/public/help/{workspace_slug}/search?q=` | `KbArticle[]`, the brand's and shared only |
| GET | `/v1/public/help/{workspace_slug}/changelog` | `{data: ChangelogEntry[], next_cursor}`: published entries dated now or earlier, newest first, the brand's and shared only; `?category=`, `?limit=` (default 20, max 50), `?cursor=` |
| GET | `/v1/public/help/{workspace_slug}/changelog/{slug}` | `ChangelogEntry`, the same entries only |
| POST | `/v1/public/csat/survey` | `{token}` → `{workspace_name, brand_color, ticket: {number, subject}, score: number \| null, comment, locale, locale_fixed}`; `locale_fixed` true when the workspace fixes a set `locale`: the page uses it and offers no other |
| POST | `/v1/public/csat/rating` | `{token, score: 1..5, comment?}` records the score and answers the same survey object. The token rides in bodies only, never an API URL |
| POST | `/v1/public/chat-verification` | `{token}` → `{status: "pending" \| "verified", email, brand_name, brand_color, locale, locale_fixed}`: what a chat visitor's verification link confirms; reading it changes nothing. `404 invalid_link` for an expired or used link, a blocked contact or one that no longer has the address ("Contact verification") |
| POST | `/v1/public/chat-verification/confirm` | `{token}` → the same object with `status: "verified"`: verifies the contact via `email`, uses up their open links to the address, merges the contact into another that holds the address ("Contact verification", "Merging on verification"), publishes `contact.updated` and `contact.verified`. Confirming a verified address changes nothing |

### Widget (owner: backend-helpdesk; `Authorization: Visitor <token>` except session)
| method | path | notes |
| --- | --- | --- |
| GET | `/v1/widget/config?key=<widget_key>` | `WidgetConfig` below; any widget's key (contracts/teams.md) |
| POST | `/v1/widget/session` | `{key, visitor_token?, email?, name?, user_id?, user_hash?, company_hash?, avatar_url?, phone?, company?: {id, name?, domain?, fields?: Record<string, FieldValue>}, fields?: Record<string, FieldValue>}` → `{visitor_token, contact: ContactRef \| null, email_collected: boolean, ws_token, gateway_url, unread: number, unread_latest: Message \| null, verification: {status: "verified" \| "unverified" \| "none", email: string \| null, sent_at: string \| null, resend_at: string \| null}}`. A session makes no contact: the widget starts one on every page, and only a visitor who writes needs one. Until the visitor starts a conversation (`POST /v1/widget/conversations`, or a file for it, `POST /v1/widget/attachments`), `contact` is null, `ws_token` is empty (the socket's topic is the contact's), nothing is unread, `verification` is `none` (there is no contact to verify yet), and the session remembers the email, the name and, verified, the user id, picture, company, fields and phone, which the contact takes when the first message makes it (as the session made it before: by `external_id` when verified, a typed email held by another contact in `custom.widget_email`). A verified user who already has a contact gets it at once. `verification` is the visitor's side of "Contact verification": while unverified, the address a link goes to, when the newest link that still works was sent, and when another may be; a session with a valid `user_hash` verifies its contact via `identity` (made by the first message when the user had none); `unread` counts the team's replies (public, not deleted, AI and bots included) the visitor has not read in their chats of the widget's brand, `unread_latest` is the newest of them as `GET .../messages` returns it, so the widget shows a count and a preview on the launcher without another request; `user_hash` = hex HMAC-SHA256(widget_secret, user_id) marks the session verified, with the secret of the widget whose `key` it is; a `user_id` holding a control character never verifies (`401 invalid_user_hash`). A session belongs to that widget; a `visitor_token` of another widget of the workspace gives a new session of this widget for the same contact (none before the visitor wrote). On a verified session, `company.id` is the host product's own id for the user's account: the contact is linked to the workspace's company with that `external_id`. The `user_hash` covers `user_id` alone, so on its own the page's company is a claim: identify then creates and changes no company (`name`, `domain`, `fields` and any other key of `company` are accepted and ignored), and an id no company of the workspace has links nothing, without an error. `company_hash` = hex HMAC-SHA256(widget_secret, `user_id` + `"\n"` + `company.id`) is the host's server vouching that this user belongs to that company. With a valid one, an id no company of the workspace has creates the company (`company.created`), named `company.name` (else the id), with `company.domain` unless another company has that domain; and `company.fields` sets the company's custom fields whose key starts with `widget_`, by the contact rule below (`company.updated`). An existing company's name and domain are never changed from here. A missing or wrong `company_hash`, or a `company.id` holding a control character, leaves the company a claim, never an error. `fields` sets the contact's custom fields whose key starts with `widget_` (any other key, an archived or `user` field, or a value that does not fit is skipped, never an error), so only the fields a workspace names this way are written from the widget. `phone` (up to 50 characters, no control characters, else ignored) is set on the contact only while it has none: a number a teammate typed is never replaced, and the page's later changes wait for it to be cleared. An anonymous session ignores all of these. Sending them again on the same session updates them (the widget's `opendesk("update", …)`). `avatar_url` (https) is used only on a verified session: it is fetched server-side as the contact's picture (`avatar_source: "widget"`) unless an agent uploaded one. A session works while used within 90 days, and a verified one for 30 days from its start (the host page verifies the visitor again, which starts a fresh one). A verified session is never resumed without `user_hash`: that request starts an anonymous session. With `require_email` on, an anonymous session is still created (the widget's email form needs one); the address is asked for by `POST /v1/widget/conversations`, which answers `422 email_required` until the session has one. `email_collected` includes an unverified address held by another contact; it never links that contact or grants access to their conversations |
| DELETE | `/v1/widget/session` | → 204: ends the visitor's session at once (the widget's `shutdown`, when the host page signs its user out) |
| POST | `/v1/widget/verification` | `{resend?: boolean, locale?: string}` → the session's `verification`; `locale` is the language the widget shows the visitor (BCP 47), which the email uses. Emails the visitor a link to verify their address ("Contact verification"): the widget calls it after its email form, or after the first message when the form came before it. While a link still works nothing is sent unless `resend`; a verified visitor, one without an address, or a session without a contact yet (the visitor has not written: `none`) gets nothing; `429 verification_too_soon` before `resend_at`. The chat goes on either way. Widget events: `contact.verified` `{contact_id, verification}` when the visitor confirms |
| GET | `/v1/widget/conversations` | visitor's chat tickets of the session's widget's brand `{id, subject, status, last_message_preview, last_message_at, ai_handoff, unread}` (`unread`: the team's replies after the ticket's `visitor_read_at`) (`ai_handoff`: the visitor asked for a person, contracts/ai.md). Conversations of another brand answer 404 |
| POST | `/v1/widget/conversations` | `{body, attachment_ids?, page_url?, topic_id?, fields?: Record<string, FieldValue \| null>}` → conversation + first message. `body` may be empty when `attachment_ids` has a file; the conversation is then named after the first file. `page_url`: the host page (https, up to 500 chars, no fragment), stored as the ticket's `page_url` and given to routing rules and the AI agent. `topic_id`: one of `WidgetConfig.topics` (422 otherwise). `fields`: the host page's ticket custom fields (the widget's `opendesk("ticket", {fields})`), set on the ticket as it is created, so its `ticket.created` and automations see them: only ticket fields whose key starts with `widget_`, not archived and not `user`; any other key or a value that does not fit is skipped, never an error; at most 50 keys. Any session sets them, anonymous or verified: they describe the visitor's own chat, like `page_url` and `topic_id`, never who the visitor is. The ticket gets the widget's brand and `widget_id`, and its team by routing (contracts/teams.md "Routing") |
| GET | `/v1/widget/conversations/{id}/messages` | public messages only (no notes). Counts as the visitor being on the page (contracts/teams.md "Chat follow-up"), never as reading it: the widget fetches in the background too |
| POST | `/v1/widget/conversations/{id}/seen` | → 204. The widget sends it only while it is open with the conversation on screen and the page showing: when the conversation is shown, when the widget opens on it, when the page comes back into view, and when a reply arrives there. The reply is then not also emailed (contracts/teams.md "Chat follow-up"), and the conversation is read: with unread replies, the ticket's `visitor_read_at` becomes now (`ticket.updated`, changes `["visitor_read_at"]`). It is the only thing that reads a conversation. 30 a minute per session |
| POST | `/v1/widget/conversations/{id}/typing` | → 204. The visitor is writing: agents on the ticket get `"customer_typing"` `{ticket_id, contact_id}` (contracts/realtime.md "Live events"), only those who may see the ticket. The widget sends it at most every 3 s while typing; 30 a minute per session |
| POST | `/v1/widget/conversations/{id}/messages` | `{body, attachment_ids?, page_url?, fields?}` (`body` may be empty with a file) (`page_url`: the host page, https, up to 500 chars, given to the AI agent) (`fields`: as when starting one, merged into the ticket before the message is added, `null` clears; a change is the contact's, `field_changed` activities with `via: "widget"`, `ticket.updated` and the `ticket_updated` trigger, and values already set change nothing) |
| POST | `/v1/widget/conversations/{id}/handoff` | → 204; ask for a person while the AI agent handles the conversation (contracts/agent.md) |
| POST | `/v1/widget/conversations/{id}/actions/{action_id}` | `{decision: "confirm" \| "decline"}` → 204 (contracts/agent.md "Visitor actions") |
| POST | `/v1/widget/conversations/{id}/messages/{message_id}/rating` | `{rating: "up" \| "down" \| null}` → 204 (contracts/agent.md "Ratings") |
| POST | `/v1/widget/attachments` | multipart. `403 attachments_off` while the session's widget has both `attachments` and `voice_messages` off, and so is a message or new conversation with `attachment_ids`. With `voice_messages` on, a recording is taken besides the widget's files: a `webm`, `ogg` or `m4a` (the types a browser records in) whose header declares sound and no picture, else `422 file_type_not_allowed`, of at most 32 KB per second of `voice_max_seconds` plus 64 KB, else `413 voice_too_long`. It is stored as `audio/webm`, `audio/ogg` or `audio/mp4`. A message or new conversation checks its `attachment_ids` again by the same rules |
| GET/PATCH | `/v1/widget/settings` | admin, agent-side: `WidgetSettings` below of the default brand's first widget (`widgets.settings`, mirrored to workspace `settings.widget`); PATCH merges the given keys, audit `widget.settings_updated` with the changed keys, publishes `widget.updated`. Every widget: `/v1/widgets` (contracts/teams.md) |

```ts
interface WidgetSettings {
  enabled: boolean
  greeting: string                      // up to 300 chars, plain text with newlines
  intro: string                         // under the greeting at the top of a new chat; up to 200 chars, plain text with newlines; "" = the translated default
  chat_welcome: boolean                 // default true: a new chat opens with the greeting and intro; false opens it empty
  require_email: boolean
  allowed_origins: string[]             // at most 20
  // Appearance. Every key has a default, so a stored settings.widget without it reads the same.
  color: string                         // "#rrggbb" launcher and accent colour; "" = the workspace brand_color
  theme: "auto" | "light" | "dark"      // default "auto": follows the visitor's system
  position: "right" | "left"            // default "right"
  offset_x: number                      // 0..200 px from the side, default 20
  offset_y: number                      // 0..200 px from the bottom, default 20
  z_index: number                       // 0..2147483647, the widget's stacking order on the page; default 0 = 2147483000, above the page
  launcher: "icon" | "label"            // default "icon"; "label" shows the icon and launcher_label
  launcher_label: string                // up to 24 chars; "" = the translated "Chat with us"
  radius: "square" | "soft" | "round"   // corner style of the panel, bubbles and launcher, default "soft"
  title: string                         // header title, up to 40 chars; "" = the workspace name
  subtitle: string                      // under the title, up to 80 chars; "" = the translated reply-time line
  show_team: boolean                    // up to 3 team avatars in the header, default true
  suggestions: string[]                 // at most 4 prompts of 2..60 chars on the home screen; a tap starts a conversation with it
  sound: boolean                        // a soft sound for a new reply while the page is hidden, default false
  topics: { id: string /* kept when sent, else generated; 1..40 of A-Z a-z 0-9 _ - */; label: string /* 2..40 */; team_id: string | null /* a team of the workspace */ }[]  // at most 8
  offline_message: string               // up to 300 chars, plain text with newlines; "" = the translated default
  email_follow_up: boolean              // default true: agents' chat replies also go by email to a visitor with an email who is not on the page (contracts/teams.md "Chat follow-up")
  attachments: boolean                  // default true: visitors may send files
  attachment_types: string[]            // ids of the file type catalog below visitors may send; default [] = any file but programs and scripts
  voice_messages: boolean               // visitors may record voice messages; default false
  voice_max_seconds: number             // 5..300 (422 otherwise); default 60
  texts: Record<string, WidgetTexts>    // the texts in other languages, by locale (below); default {}
}

// The widget's texts in one language. Every field is optional: one left out, or "", shows the
// default text above (and an empty default, the widget's own translated text). The limits are the
// default's, per language: greeting 300, intro 200, offline_message 300 (plain text with newlines),
// title 40, subtitle 80, launcher_label 24, suggestions at most 4 of 2..60, topic labels 2..40.
interface WidgetTexts {
  greeting?: string; intro?: string; title?: string; subtitle?: string
  launcher_label?: string; offline_message?: string
  suggestions?: string[]                // replaces the default suggestions in this language
  topics?: Record<string, string>       // labels by topic id; ids of no topic are dropped
}

// GET /v1/widget/config. Public; Origin checked against the widget's allowed_origins.
interface WidgetConfig {
  workspace_name: string                // the widget's brand name (the workspace name for the default brand)
  brand_color: string | null            // the widget's color, else the brand's, else the workspace brand_color
  greeting: string; require_email: boolean
  intro: string                         // under the greeting in a new chat; "" = the translated default
  chat_welcome: boolean                 // false: a new chat opens empty, without the greeting and intro
  language: string                     // the brand's, else the workspace's locale when the workspace fixes it (locale_fixed); used before the visitor's browser languages, after the page's data-lang or opendesk("locale"); "" = none
  help_center_url: string | null        // the brand's help center url (contracts/teams.md) when its help center is on
  locale: string | null                 // the brand's, else the workspace's
  avatar_url: string | null             // the widget's avatar, else the brand logo, else the workspace logo
  launcher_icon_url: string | null
  theme: "auto" | "light" | "dark"; position: "right" | "left"; offset_x: number; offset_y: number
  z_index: number                       // the widget's stacking order on the page; 0 = the default (2147483000)
  launcher: "icon" | "label"; launcher_label: string; radius: "square" | "soft" | "round"
  title: string                         // the widget's title, else the brand name
  subtitle: string; suggestions: string[]; sound: boolean
  attachments: boolean                  // visitors may send files; the widget hides attaching while false
  attachment_extensions: string[] | null // extensions of the widget's attachment_types, for the file picker; null = any file but programs and scripts; [] while attachments is false
  voice_messages: boolean               // visitors may record voice messages, whether or not attachments is on
  voice_max_seconds: number             // the longest voice message; the widget stops recording there, and the server bounds a recording's size by it
  team: { name: string /* first name */; avatar_url: string | null }[]  // up to 3 non-viewer members of the widget's team (else of the workspace), available first; [] when show_team is off
  ai_answers: boolean                   // the AI agent handles new conversations (contracts/agent.md)
  bot: { id: string | null; name: string; role: string; avatar_url: string /* a PNG of the look, or the picture */; look: BotLook; greeting: string /* "" = greeting */ }
                                        // the widget's bot, else the default bot (contracts/bots.md)
  topics: { id: string; label: string }[]  // ask before the first message; send the pick as topic_id
  open: boolean                         // within the business hours of the widget's team (when it has its own), else the workspace's; true without hours
  offline_message: string               // shown while closed; "" = the translated default
  texts: Record<string, WidgetTexts>    // every language's own texts: the widget shows the language it picked for the visitor (data-lang or opendesk("locale"), language, the browser, locale), field by field, else the defaults above
  brand: { name: string; color: string /* the brand's colour, else the workspace brand_color */ }
}
```

File types a widget may take (`attachment_types`; `internal/helpdesk/hd/filetypes.go`, mirrored in
`web/src/components/widget/fileTypes.ts`). A visitor's upload is taken only when its extension is one of a
picked type's and its first bytes are that type's; anything else is `422 file_type_not_allowed`, at upload
and again, by the stored bytes, when a message or new conversation attaches it. With no types picked any
file is taken. Programs and scripts are refused whatever they are named (`422 file_type_refused`), and
agents' uploads are not limited by a widget. Stored ids this version does not know are dropped; a list of
only those takes no file.

| group | id: extensions, leading bytes |
| --- | --- |
| image | `png`: .png, PNG signature; `jpg`: .jpg .jpeg, `FF D8 FF`; `gif`: .gif, `GIF87a`/`GIF89a`; `webp`: .webp, RIFF `WEBP`; `heic`: .heic .heif, `ftyp` with a HEIF brand |
| document | `pdf`: .pdf, `%PDF-`; `txt`: .txt and `csv`: .csv, text without control characters (any 8-bit encoding, or UTF-16 with a byte order mark); `rtf`: .rtf, `{\rtf`; `doc`: .doc, OLE; `docx`: .docx and `odt`: .odt, ZIP |
| spreadsheet | `xls`: .xls, OLE; `xlsx`: .xlsx and `ods`: .ods, ZIP |
| presentation | `ppt`: .ppt, OLE; `pptx`: .pptx and `odp`: .odp, ZIP |
| media | `mp4`: .mp4 .m4v, `mov`: .mov and `m4a`: .m4a, `ftyp`; `mp3`: .mp3, `ID3` or an MPEG frame; `wav`: .wav, RIFF `WAVE`; `webm`: .webm, EBML `1A 45 DF A3`; `ogg`: .ogg .oga .opus, `OggS` |
| archive | `zip`: .zip, ZIP |

Text settings (`launcher_label`, `title`, `subtitle`, `suggestions`) are trimmed, have
runs of whitespace collapsed, and refuse `<`, `>` and control characters (`422 validation_failed`).
`texts` is replaced whole by a PATCH that gives it (`{}` removes every language). Its keys are the
supported locales (`en`, `es`, `fr`, `de`, `pt`, `it`, `nl`, `pl`, `cs`, `ja`, `zh-CN`, `ko`, `tr`, `az`,
`ar`, in any case, stored as written here); any other key, the same locale twice, or a field past its
limit is `422 validation_failed`. Fields are cleaned like their defaults; a language left with nothing of
its own is dropped. Removing a topic drops its labels in every language. The config carries every
language, not only the visitor's: the widget may switch language on the page (`opendesk("locale")`)
without asking again, and the texts are a few kilobytes at most.
`color` must be `#rrggbb` or "". Names in `team` are first names only; no email or id is exposed.

### Email (owner: backend-email)
| method | path | notes |
| --- | --- | --- |
| CRUD | `/v1/mailboxes`, `/v1/mailboxes/{id}` | create `{name, email, display_name?, inbound_kind, outbound_kind, config, password?, smtp_password?, team_id?, brand_id?, aliases?, alias_teams?, alias_settings?, from_name_format?}`. PATCH also takes `ai_answers`, `ai_answers_mode`, `ai_answers_outside_hours` (admin; turning `ai_answers` on answers `422 ai_off` while AI is off for the instance or the workspace; audit `mailbox.updated` with the new values) and `personal_replies` (admin; replaces them: `enabled` and `reply_to` left out or `null` follow the workspace, `accounts` defaults to `any`; another value is `422 validation_failed`; audit `mailbox.updated` with the new rules) and `trusted_form_senders` (replaces the list; at most 50 entries, each an address or `@domain`, lowercased and deduplicated; a domain of a public email provider, the mailbox's own address or one of its aliases is `422 validation_failed`; audit `mailbox.updated` with the new list). GET answers `trusted_form_senders` to admins and API keys with `settings:read`, `[]` to others. PATCH also takes `keep_automatic_mail` (audit `mailbox.updated` with the new value). PATCH also takes `reply_all` (admin; audit `mailbox.updated` with the new value). PATCH also takes `imap_folders` (admin; replaces the list): at most 10 names of at most 255 characters without control characters, trimmed, deduplicated, `INBOX` in any case stored as `INBOX` and put first, and a list of `INBOX` alone stored as `[]`; another list is `422 validation_failed`, and so is a change for a mailbox that does not read over IMAP. A change clears an `error` status and its backoff, as new credentials do. Each pass of the sync reads each folder in turn from where it stopped, `INBOX` from the mailbox's own cursor and every other folder from its own (`mailbox_imap_folders`). A folder added later is read as a new mailbox is (`config.sync_start`); a message filed in several folders is one inbound email (the same Message-ID and content). A folder other than `INBOX` the server refuses to open is skipped: the other folders are still read, and the mailbox stays `active` with a `last_error` naming the folder until a pass opens it or the list changes. A connection failure, or `INBOX` refused, puts the mailbox in `error` as before. Removing a folder forgets its cursor, `INBOX`'s included, so a folder chosen again is read as a new one; moving to another IMAP server or account forgets them all and keeps the list. Audit `mailbox.updated` with the new `imap_folders`. PATCH also takes `imap_sent_folder` (admin): trimmed, at most 255 characters without control characters, never `INBOX` (the mailbox would read its own email back in), `""` to keep no copies; another value is `422 validation_failed`, and so is a folder for a mailbox that does not read over IMAP or sends through Google or Microsoft. After each email the mailbox sends over SMTP or through opendesk goes out (replies, side conversations, auto-replies, CSAT), the email exactly as it went out is stored and a job (`email.sent_copy`) adds it to that folder with IMAP APPEND, marked read and dated when it was sent, then removes the stored copy. Each copy signs in to the IMAP server on its own short session. A server that already saves what its SMTP sends (Gmail's SMTP, Microsoft 365) would keep a second copy, so the option is for servers that do not. Storing the copy never delays, fails or repeats the send (it is stored and queued on a deadline of its own, at most 20 seconds, and a failure there is only logged); a folder the server refuses is tried 5 times, then given up and the stored copy removed. A copy waiting while the setting is turned off, the mailbox is removed or IMAP is turned off for the workspace is dropped. Audit `mailbox.updated` with the new `imap_sent_folder`. `brand_id` is a brand of the workspace (default: the default brand; PATCH moves the address); OAuth connects create the mailbox in the default brand. `aliases`: at most 20 distinct valid addresses, not the mailbox's own, not on the inbound forwarding domain, and not the address or an alias of another mailbox of the workspace (a mailbox's `email` may not be another's alias either); `422 validation_failed`. `alias_teams` (PATCH replaces it) maps aliases to teams of the workspace; each key is one of `aliases` (lowercased), and a mailbox whose team is private takes none (a private team's address delivers every alias to that team), else `422 validation_failed`. Removing an alias drops its entry; deleting a team moves its entries to `move_to`, or drops them. Audit `mailbox.updated` with the new `alias_teams` when it changes. `alias_settings` (PATCH replaces it) maps aliases to `{display_name?, signature_html?, brand_id?, send_as?}`: each key is one of `aliases` (lowercased); `display_name` is checked like any name people choose, `signature_html` is sanitized and checked like the address's own signature (problems in `errors` at `alias_settings.<alias>.signature_html`), `brand_id` is a brand of the workspace (the mailbox's own brand is stored as `null`), else `422 validation_failed`. An alias left out of the map keeps no name, signature or brand of its own; an alias's `signature_html` left out keeps the stored one (`""` clears it), and `send_as` left out keeps its value, and given it is the admin's word (`send_as_by: "admin"`), refused with `422 validation_failed` while the connection reads Gmail's send-as list (`provider_send_as.readable`), which decides instead. Removing an alias drops its entry; an alias added while Gmail's list is known takes its `send_as` from the list. Audit `mailbox.updated` with `alias_settings: {<alias>: {display_name, brand_id, send_as, signature: boolean}}` when it changes (whether it has a signature, never the signature). `from_name_format`: up to 80 characters, only the five variables, no `<`, `>` or control characters; `""` resets it to the default. `inbound_kind` `"imap"` receives over generic IMAP and is accepted while the instance has `MAILBOX_IMAP` on, or the workspace has Collab (contracts/collab.md "Who has it") and the instance offers Collab IMAP (`COLLAB_IMAP`, default on); `"google"` and `"microsoft"` over IMAP (the provider's OAuth IMAP) only while `MAILBOX_IMAP` is on: otherwise `422 imap_off` ("Receiving over IMAP is off on this instance. Forward the address to opendesk instead."). The network guard and TLS rules are the same either way. Create takes `"forwarding"` or `"imap"`; Google and Microsoft connect through the OAuth start route. `outbound_kind` `"system"` (create, or a PATCH onto it) is accepted only while the instance has `MAILBOX_SYSTEM_SEND` on: otherwise `422 system_send_off` ("Sending through opendesk is off on this instance. Connect Google or Microsoft, or add SMTP."); a mailbox already on it keeps it, with `sending: "system_off"`, and other fields stay editable. PATCH changes how mail is received with `inbound_kind`: `"forwarding"` drops the IMAP settings and the IMAP password (kept as the SMTP password when it signed in to SMTP too) and keeps how replies are sent; a Google or Microsoft connection is kept while replies go through it and dropped otherwise; an `error` status from the IMAP sync becomes `active`. `"imap"` (from forwarding, while IMAP is on for the workspace) needs the IMAP settings and password as on create; `"google"`/`"microsoft"` are `422 validation_failed` (use the OAuth start route). PATCH also changes how replies are sent: `outbound_kind` (`"google"` and `"microsoft"` only for a mailbox that holds that provider's connection, whatever its `inbound_kind`), `config.smtp_*` and `smtp_password` (write-only; left out, the stored one is kept), validated as on create (public host, TLS, a password to sign in with). Moving to `"system"` drops the SMTP settings and the SMTP password; moving a forwarding mailbox off `"google"`/`"microsoft"` drops that connection (sending through it again needs a reconnect). `verify: true` signs in first, as on create (below). Create and PATCH take `config.sync_start` (the `Mailbox` shape). Audit `mailbox.updated` with `connection: {inbound_kind, outbound_kind, verified, imap?: {host, port, tls}, smtp?: {host, port, tls}}` when any of them change. PATCH `config.provider_mark_read`, `config.provider_archive_on_solve` and `config.provider_label` (booleans, admin) turn the Gmail or Outlook tidy-up on or off ("Reading the inbox directly"); turning one on for a mailbox that does not read its inbox through the provider's API is `422 validation_failed`, and a mailbox that stops reading through it drops them. Audit `mailbox.updated` with `provider_options: {mark_read, archive_on_solve, label}` when they change |
| POST | `/v1/collab/accounts/{id}/use-for-tickets` | admin, the member who connected the account → `201 {mailbox_id, account_removed}`: a mailbox of a Collab mail account's address, read with the account's own connection from new mail on (contracts/collab.md "Using an account for tickets") |
| GET | `/v1/mailboxes/{id}/usage` | admin, `settings:read` → `{tickets, open}`: the tickets the caller can see whose reply address is this mailbox (not deleted), and how many of them are `open`, `pending` or `on_hold`. Deleting the mailbox keeps those tickets without that reply address (replies on them then go out from the team's, the brand's or the workspace's first mailbox); the settings page says so before removing |
| POST | `/v1/mailboxes/{id}/send-as/check` | admin, `settings:write` → `Mailbox`: reads Gmail's send-as list now (contracts/teams.md "Aliases"), stores it in `provider_send_as` and sets each alias's `send_as` from it. Only for a Google connection that may read it (a sync or api grant): otherwise `422 send_as_unreadable` ("Google does not share the send-as list with this connection. Add the addresses as aliases by hand."). 6 a minute per mailbox (`429`); a refusal from Gmail is `502 provider_error` with its words. The list is also read on connecting and reconnecting, and about once a day while the mailbox syncs. Audit `mailbox.updated {changes: ["alias_settings"], alias_settings, send_as_checked: true}` |
| GET | `/v1/mailboxes/{id}/imap-folders` | admin, `settings:write` → `{folders: [{name, path, special}], selected: string[]}`: signs in to the mailbox's IMAP server and lists the folders it can open (not `\Noselect` ones), INBOX first then by path. `name` is what `imap_folders` takes; `path` shows the levels split by `/`; `special` is what the server says the folder is for (SPECIAL-USE: `inbox`, `sent`, `drafts`, `trash`, `junk`, `archive`, `all`, `flagged`, `important`) or `""`; the settings page marks `sent`, `drafts`, `trash`, `junk` and `all` (Gmail's All Mail, which holds sent mail too) as folders not to read. `selected` is the folders the mailbox reads now. Only for a mailbox that reads over IMAP (`422 not_imap`); a sign-in or listing failure is `422 imap_failed` with the server's reason. 6 a minute per mailbox (`429`) |
| POST | `/v1/mailboxes/{id}/test` | → `MailboxCheck` (below). Checks only what the mailbox uses: forwarding is enabled on the instance, the IMAP sign-in (while IMAP is off for the workspace, the inbound leg fails without dialling: "Receiving over IMAP is off on this instance."), or for a mailbox that reads through the provider's API, reading its inbox label or folder (no mail is read); the SMTP sign-in, or the provider token (a Google send-only connection cannot read the profile, so the check refreshes its token). When SMTP on 465 is silent and STARTTLS on 587 of the same server works, the mailbox keeps 587 (`smtp_port`, `mailbox.updated`) |
| POST | `/v1/mailboxes/oauth/{provider}/start` | `{mailbox_id?, name, email?, receive?: "forwarding" \| "sync" \| "api", sync_start?: "recent" \| "new"}` → `{url}` (google, microsoft). `sync_start` is stored as `config.sync_start`; a reconnect without it keeps the mailbox's own. `receive` (default `"forwarding"`) is how a new mailbox receives: `"forwarding"` connects send-only (Google `openid email https://www.googleapis.com/auth/gmail.send`; Microsoft `openid email offline_access https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read`, the code redeemed for the Graph token alone); `"sync"` also reads the inbox over IMAP (Google `https://mail.google.com/`; Microsoft adds `https://outlook.office.com/IMAP.AccessAsUser.All`) and is `422 imap_off` while `MAILBOX_IMAP` is off; `"api"` reads the inbox through the provider's API with the Collab OAuth client and scopes (Google `openid email https://www.googleapis.com/auth/gmail.modify`, offline, consent; Microsoft `openid email offline_access https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read`, the code redeemed for the Graph token alone) and is `422 api_sync_unavailable` unless the workspace has Collab and that provider's Collab client is configured ("Reading the inbox directly needs Collab on this workspace's plan. Forward its mail to opendesk instead.", or that it is not set up on this instance). A reconnect (`mailbox_id`) keeps how the mailbox receives: a forwarding mailbox reconnects send-only, one that receives over IMAP reconnects with sync scopes while IMAP is on and, while it is off, becomes a forwarding mailbox with a send-only connection; one that reads through the API reconnects with the api scopes while the workspace may and, otherwise, becomes a forwarding mailbox with a send-only connection. `receive: "sync"` on a reconnect moves a forwarding mailbox (send-only or not) to reading its inbox over IMAP (the same `422 imap_off` while IMAP is off), keeping the mailbox, its address and its tickets; `receive: "api"` on a reconnect moves the mailbox to reading through the API (the same `422 api_sync_unavailable` otherwise); `"forwarding"` is ignored. A new connection while that provider's mailbox sign-in is off (`GOOGLE_MAILBOX_OAUTH`, `MICROSOFT_MAILBOX_OAUTH`) is `403 mailbox_oauth_disabled`; reconnecting a mailbox that already uses it is allowed. That switch governs an api connection only while the Collab client is the mailbox client itself |
| GET | `/v1/mailboxes/oauth/{provider}/callback` | → 302 `APP_URL/settings/mailboxes?connected=<id>`. A send-only connection creates (or turns the reconnected or same-address mailbox into) `inbound_kind: "forwarding"`, `outbound_kind: <provider>`, `config.oauth_grant: "send"`, with a forwarding address like any forwarding mailbox; its IMAP settings and passwords are dropped. A sync connection sets `inbound_kind` and `outbound_kind` to the provider and `config.oauth_grant: "sync"` (should IMAP be off by the callback, it receives by forwarding and keeps the sync connection for sending). An api connection sets them to the provider with `config.oauth_grant: "api"`, `config.oauth_client: "collab"` and no IMAP settings (should the workspace no longer have Collab by the callback, it receives by forwarding and keeps the connection for sending). The callback is the same for every grant, so `<API_URL>/v1/mailboxes/oauth/{google,microsoft}/callback` must be registered on the Collab client too when it is a different client. Audit `mailbox.connected` with `{provider, email, reconnect, grant, inbound_kind}` |
| GET | `/v1/mailboxes/connect-options` | admin, `settings:read` → `{google: {configured, oauth, api_sync}, microsoft: {configured, oauth, api_sync}, forwarding: {enabled, domain}, mailbox_imap, instance_imap, system_sender}`. `configured`: the OAuth client is set; `oauth`: new connections with that sign-in are allowed; `api_sync`: this workspace may connect the provider to read the inbox directly (`receive: "api"`: it has Collab and the provider's Collab client is configured); `mailbox_imap`: this workspace's mailboxes may receive over generic IMAP (`MAILBOX_IMAP`, or Collab, as on create); `instance_imap`: the instance has `MAILBOX_IMAP` on, so Google and Microsoft may also sync over IMAP (the web app's `mailboxImap`); `system_send`: mailboxes may send through the platform mailer from `system_sender` (`MAILBOX_SYSTEM_SEND`) |
| POST | `/v1/mailboxes/detect` `{email}` | admin, users only (not API keys), 30 a minute per user → `MailDetection` (below); `422 validation_failed` for an invalid address |
| GET | `/v1/templates/variables` | → `TemplateCatalog` (contracts/templates.md) |
| GET | `/v1/email-templates/{brand_id}` | → `{layout: EmailTemplate, csat: EmailTemplate}` |
| PUT | `/v1/email-templates/{brand_id}/{kind}` | admin. `{subject?, body_html?, options?}` → `EmailTemplate`; problems are `422` with each in `errors`. Publishes `email_template.updated` |
| DELETE | `/v1/email-templates/{brand_id}/{kind}` | admin → 204, back to the default |
| POST | `/v1/templates/preview` | agent+. `{kind, body_html?, subject?, options?, brand_id?, team_id?, mailbox_id?, alias?, ticket_id?}` (`alias`: one of `mailbox_id`'s aliases, previewed as mail written to it: its name, signature and, without `brand_id`, its brand) → `{subject, html, text, problems}` |
| POST | `/v1/templates/test` | agent+, users only. Same body; sends the preview to the caller's login address, `[Test]` subject. 10 an hour (`429`) |
| POST | `/v1/inbound/email` | header `OD-Inbound-Signature: t=<unix seconds>,v1=<hex>`, an HMAC-SHA256 keyed with `INBOUND_SECRET` over `<t>.<recipient>.<envelope sender>.` followed by the raw message, refused when more than five minutes old, query `to=<rcpt>`, header `OD-Envelope-From`, body raw RFC 822 → 202 (Cloudflare Email Worker / SES) |

Reading the inbox directly (`oauth_grant: "api"`): the per-mailbox sync job (`email.sync_mailbox`, queued
every minute by `email.sync_due` for each due mailbox) reads it over HTTPS, whatever `MAILBOX_IMAP` says,
and never dials IMAP. Gmail: the first pass lists the inbox of the last 7 days (at most 200 messages,
newest first) and keeps the profile's `historyId`; later passes read `users.history.list` from it
(`historyTypes=messageAdded`, `labelId=INBOX`; a history id Gmail no longer keeps starts over like a first
pass). Microsoft: the inbox's delta (`/me/mailFolders/inbox/messages/delta`, the first round filtered to
the last 7 days and at most 200 messages), keeping the delta link; an expired link starts over. Each new
message's raw source (`format=raw`, `/$value`) is received like forwarded mail (deduplicated, then
processed into a ticket); drafts, spam and what the mailbox sent itself are skipped, and so are messages
over 30 MB. The cursor is kept per account (`mailboxes.api_sync_state`), so another account starts over.
Failures are stored on the mailbox (`status: "error"`, a safe `last_error` with the provider's status and
error code, never its message) and retried with backoff (1 minute doubling to 1 hour); a refused grant
asks for a reconnect. A suspended workspace's mailbox waits; one whose workspace lost Collab is kept,
not read, with `last_error` "Reading this inbox directly needs Collab. Forward its mail or connect it
again.", and resumes when Collab is back.

Such a mailbox stays the same mailbox in Gmail or Outlook:
- **Provider ids.** Each email it receives records where it lives at the provider
  (`inbound_emails.provider_ref`, copied to its message's `messages.provider_ref`, never in the API):
  `{mailbox_id, account, provider, id, thread}`, Gmail's message id and `threadId`, or Graph's immutable
  message id (`Prefer: IdType="ImmutableId"`) and `conversationId`. A reply sent through Gmail records the
  sent message's too. Ids of another connected account are never used.
- **Replies in the conversation.** A reply, auto-reply or CSAT email on a ticket, sent through the
  provider's API by such a mailbox, joins the conversation of the ticket's latest email that account
  received (else sent): Gmail's `users.messages.send` carries its `threadId` (a multipart upload with the
  thread in the metadata), so Gmail shows the reply under the customer's email and in Sent; Graph's
  `sendMail` files it in Sent Items, and Outlook keeps it in the conversation by `In-Reply-To` and
  `References`, which name the customer's message as on every reply. A reply whose subject has no `[#n]`
  tag takes the conversation's subject, `Re: <subject>` without a tag added (Gmail and Outlook keep only
  matching subjects together); threading back into the ticket goes by `References` and the Message-ID,
  which these mailboxes read intact. Every other mailbox sends as before.
- **From name.** Connecting or reconnecting it fills an empty `display_name` with the name the account
  sends as: Gmail's send-as `displayName` for the mailbox's address (else the primary one's), or
  Graph's `/me` `displayName`. A name already set is kept.
- **Tidy-up** (mailbox settings, admin, each off by default; a reconnect keeps them):
  `provider_mark_read` marks an email read there once it became a ticket message; `provider_label` labels
  it `opendesk` then (Gmail: the label, made once if the account has none; Outlook: the category, added
  to the message's); `provider_archive_on_solve` archives the ticket's emails there when the ticket
  becomes solved or closed from another status (Gmail: INBOX removed; Outlook: moved to the Archive
  folder). Each is a River job `email.provider_tidy` (`{workspace_id, ticket_id, message_id?, action:
  "imported" | "archive"}`, queue `email`), queued in the transaction that adds the message or changes
  the status, and only for a mailbox with that option on; it does what the mailbox's options say when it
  runs, on that account's messages only, through `messages.batchModify` (Gmail) or the message's
  `PATCH` and `move` (Graph). A provider that is busy or unreachable is retried with backoff (8
  attempts); a refusal or a revoked grant ends it; an email gone since is skipped. It never changes the
  ticket. A suspended workspace's, a disabled mailbox's, or one whose workspace lost Collab does nothing.

Connecting a mailbox:

```ts
type MailHost = "google_workspace" | "gmail" | "microsoft365" | "outlook" | "zoho" | "yahoo" | "aol"
  | "icloud" | "fastmail" | "godaddy" | "namecheap" | "ionos" | "hostinger" | "ovh" | "migadu"
  | "purelymail" | "rackspace" | "yandex" | "gmx" | "proton" | "other";
type MailEndpoint = { host: string; port: number; security: "tls" | "starttls" };
type MailDetection = {
  domain: string;
  host: MailHost | "";              // "" when nothing was found
  label: string;                    // "Gmail", "Microsoft 365", ...
  source: "known" | "mx" | "autoconfig" | "ispdb" | "srv" | "none";
  settings: { imap: MailEndpoint; smtp: MailEndpoint } | null;  // secure servers only
  password_auth: "app_password" | "password" | "oauth_only" | "unsupported";
  app_password_url: string;         // where the provider makes app passwords, or ""
  oauth: "google" | "microsoft" | null;  // the sign-in that fits this host
};
type MailboxTestLeg = { ok: boolean; error: string; detail?: string };  // detail: the server's reply, scrubbed
type MailboxCause = { code: string; title: string; fix: string; retryable: boolean };
type MailboxCheck = { inbound: MailboxTestLeg; outbound: MailboxTestLeg; cause?: MailboxCause; smtp_port?: number };
```

- **Detection** tries, in order: the known-provider table, MX records, the domain's own
  autoconfig (`autoconfig.<domain>`, `<domain>/.well-known/autoconfig`), Thunderbird's ISPDB
  (only with `MAILHOST_ISPDB`), and SRV records. Every lookup goes through the outbound address
  guard (public addresses only, HTTPS, no redirect off 443), with timeouts, a body cap and a cache.
  Only TLS or STARTTLS servers with password authentication are returned.
- **Create with `verify: true`** signs in to the IMAP and SMTP servers the body names before
  anything is stored. A refusal is `422 mailbox_connection_failed` with the `MailboxCheck` members
  on the problem (`inbound`, `outbound`, `cause`) and nothing saved; a working fallback SMTP port is
  stored. Passwords are never echoed, logged or put in `detail`. **PATCH with `verify: true`** does
  the same for the servers it changes: IMAP (while IMAP is on for the workspace) when the mailbox moves to IMAP or its
  settings or password change, SMTP when its settings or password change or replies move to it; a
  PATCH that changes neither checks nothing.
- **Passwords** are trimmed; for Gmail and Google Workspace the spaces Google prints inside an app
  password are removed.
- `config.mail_host` (a `MailHost`) is set by the API from the servers, the OAuth provider or the
  address; clients may send it, and an unknown value is replaced.

Inbound mail is ignored, without a ticket, when it is machine-generated (`Auto-Submitted`, bulk,
mail from `mailer-daemon` or `postmaster`, a delivery report with the null envelope sender; a mailbox
with `keep_automatic_mail` keeps generated and bulk mail, below), comes
from a forwarding address, or is mail we sent coming back: every message we send carries
`X-Loop: <an opaque token of the sending mailbox>`, and mail carrying one of the workspace's tokens
(or addresses) there is dropped. Mail from a workspace address, including the receiving mailbox's
own address, connected account and aliases, opens a ticket here unless its `Message-ID` is in our
own format. It threads only into a
conversation whose customer is that address or the customer it is written to (below), and gets no
auto-reply and no Ollie answer. A new email
ticket is routed (contracts/teams.md "Routing"); every inbound message records the mailbox it arrived
at (`mailbox_id`).

- **Identity.** The customer is the `From` address: the contact, the message author and every
  threading check use it, except for the workspace's own mail below. `Reply-To` is kept on the message (`reply_to`). When it is at the same
  organisation as `From` (one registrable domain: `alerts@updates.acme.com` and `jane@acme.com`)
  and the message did not fail sender authentication, it is the message's `reply_address`, and
  every email to the customer goes there while it is their latest: agent replies, automation
  replies, auto-replies and surveys. An agent's reply may name its own `to` instead. Their contact stays the `From` address. A `Reply-To` at
  another organisation is only shown to agents.
- **The workspace's own mail to its customer.** Mail the workspace sent someone with a copy to a
  mailbox (a shop's order confirmation, a teammate writing to a customer) is about them. It is the
  workspace's own mail when `From` is a workspace address, or when it passed DMARC at a trusted
  receiving server (below) from another address at the registrable domain of a workspace address
  (never a public email provider's), names no workspace address in `To` and is written to someone
  outside that domain. Its customer is the first address in `To`, then `Cc`, that is not a workspace
  address or on the forwarding domain: the ticket's contact, where every email to the customer goes,
  and whose conversations it threads into. The message keeps `From` as its `from_email`, `from_name`
  and author contact, and is handled as mail from a workspace address; on an existing ticket it runs
  no `customer_replied` automations, and a ticket whose contact is a workspace address moves to its
  customer (next). Mail that failed sender authentication, or names no such address, keeps `From` as
  the customer.
- **A workspace address answered.** When an email ticket's contact is a workspace address (its
  mailbox addresses, connected accounts and aliases, or the forwarding domain) and someone outside
  answers who is not new to the conversation (below: the contact or the team wrote to or copied
  them) and did not fail sender authentication, they become its contact, as does the customer the
  workspace's own mail on it is written to. The timeline
  records `contact_changed` (actor `system`, `data.reason: "customer_answered"`), and
  `ticket.updated` names `contact_id`. The same holds for a contact who opened the ticket with a
  copy of mail written to someone else: its first message is from the contact, names the person
  answering in `To`, and either names no workspace address in `To` or `Cc` (the mailbox had a Bcc
  or a forwarded copy) or is from a no-reply address (a shop platform's confirmation from its
  own domain). Any other contact who is not a workspace address is never replaced this way.
- **Contact forms.** A website form sends `From` the site with the visitor in `Reply-To`. When `From`
  matches the receiving mailbox's `trusted_form_senders` (an exact address, or `@domain` for that
  domain only) **and** the message passed DMARC at a trusted receiving server (below), the
  `Reply-To` address is the customer instead: the contact (named from its display name), the
  message's `from_email` and `from_name`, and where replies go. The message records the form
  address in `form_sender` and `reply_to` is `""`. Without a DMARC pass, from an untrusted
  address, with no usable `Reply-To` (missing, invalid, one of the workspace's addresses or on the
  forwarding domain), or from another of the workspace's addresses, the message is handled as above.
  Form plugins mark their mail as generated or bulk (`Auto-Submitted`, `Precedence: bulk`): mail
  from a trusted form address is still received, and its visitor still gets automatic answers.
  Only an autoresponder's markers (`Auto-Submitted: auto-replied`, `Precedence: auto_reply`,
  `X-Autoreply`, `X-Autorespond`) or an `X-Loop` stop them.
- **Automatic mail kept.** Many help desks mark every email they send generated
  (`Auto-Submitted: auto-generated`) or bulk, a person's answer too. A mailbox with
  `keep_automatic_mail` takes such mail in like any other (a new ticket, or a message on the
  conversation it answers) instead of ignoring it. Its message has `no_auto_reply`: no auto-reply,
  automation email reply or Ollie answer goes to it. An autoresponder's mail stays ignored: the
  markers above, the null envelope sender, and an out-of-office (an auto-reply subject such as
  "Automatic reply:", or Exchange's inbox-rules headers, which come with `auto-generated`). So do
  bounces, mail from a forwarding address and mail we sent.
- **Threading**, always within the receiving workspace: a stored `Message-ID` in `References` /
  `In-Reply-To`; then our own format `<m_<message id>.t<n>@…>` when that message exists on ticket n,
  or `<a_<id>.t<n>@…>` (auto-replies and CSAT, not stored) when its id carries the MAC we made for
  this workspace and ticket n; then the `+t<n>` address tag and the `[#n]` subject tag. A ticket
  number that is not proven so threads only when the sender is the ticket's contact. Mail we send
  never names a forwarding address: it answers to the mailbox's own address, or the alias the
  customer wrote to (`Reply-To` only when `From` is not that address), so the customer's reply comes
  back the way their first message did and threads by `In-Reply-To` and `References`.
  A message that threads into a `closed` ticket opens a new ticket instead: closed is final for the customer.
  A sender new to the conversation, who is neither the ticket's contact nor in the `To` or `Cc` of a
  message the team sent or the contact wrote (what a newcomer's own message names never counts),
  still joins it: the message is stored, and no `customer_replied` automation or Ollie answer runs.
- **Sender checks.** `Authentication-Results` (or `ARC-Authentication-Results`) count only from a
  server the message passed through, by the route it arrived (`inbound_emails.via`): mail read from
  the mailbox believes an authserv-id in `INBOUND_AUTHSERV_ID`, plus `mx.google.com` for Google
  mailboxes and Microsoft's for Microsoft 365 ones; mail to a forwarding address, through
  `POST /v1/inbound/email` or from a relay in `INBOUND_SMTP_RELAYS` to the built-in SMTP receiver,
  believes `INBOUND_AUTHSERV_ID` alone; mail the built-in receiver takes straight from the sending
  server, and an answer read from a member's own Collab account, believe none. The first such header from the top is the verdict. A DMARC `fail` in it
  still passes when the same header shows the original passed before it was forwarded (a group,
  alias or forwarding rule breaks SPF alignment and often DKIM):
  - `compauth=pass`: Microsoft's composite verdict, which already weighed ARC and the tenant's
    trusted sealers. `softpass`, `fail` and `none` do not count.
  - `arc=pass`, and the message's ARC chain (RFC 8617) has, for every instance 1 to N, exactly one
    `ARC-Seal` and one `ARC-Authentication-Results`; every seal is by a trusted sealer writing its
    own authserv-id; and instance 1 says `dmarc=pass` with `header.from` the domain of the message's
    single `From`. Trusted sealers, by the seal's `d=`: `google.com` (`mx.google.com`),
    `microsoft.com` (`mx.microsoft.com`), `email.cloudflare.net` and `cloudflare-email.net`
    (`mx.cloudflare.net`), plus an authserv-id trusted for the route sealed by its own host name
    or the domain above it (`mx.example.org` by `example.org`).
    opendesk does not verify ARC signatures itself: the trusted receiver's `arc=pass` says every seal
    verified and that the newest message signature covers the message as it arrived. A seal covers
    only the ARC headers, so a sealer vouches only for what it received and passed on. Hence every
    sealer must be trusted, not only the first: a sealer of anyone's choosing, anywhere in the chain,
    could have changed the message or replayed a trusted sealer's results onto another one, and its
    own results name any authserv-id it likes.

  A DMARC `fail` that stands stores the message with `auth_failed`: the sender is unverified, its
  `Reply-To` and copies are never used for replies, the merge automation never takes its ticket,
  and no auto-reply, automation reply or Ollie answer runs for it. Such a message is also held: it
  opens a new ticket as spam; on an existing conversation the ticket's status does not change (it
  is never reopened; a `status_changed` activity with `from` = `to`, `reason: "sender_unverified"`
  and the `message_id` records that it was kept), and no `customer_replied` automation runs.

  A DMARC `fail` the receiving server took no action on is unverified, not spam. The same `dmarc`
  result states that the disposition it applied was none, as the `From` domain's own policy
  (`p=none`) asks: `dis=NONE` in the result's comment, as Google and OpenDMARC write it, or
  `action=none`, as Microsoft writes it; every disposition it states is none. The message keeps
  `auth_failed` and all that comes with it above, but is not held: it opens a normal ticket, and on
  an existing conversation it reopens the ticket as any reply does and runs `customer_replied`
  automations. A `fail`
  whose result states no disposition, or another one (`dis=QUARANTINE`, `action=oreject`), is held.
  So is one whose `From` is a workspace address or at the registrable domain of one (mailbox
  addresses, aliases and connected accounts; a public provider such as `gmail.com` counts by the
  exact address only), whatever its domain's policy.
- **Bounces.** A delivery report counts as a bounce only with the null envelope sender (the relay's
  `OD-Envelope-From`, the SMTP receiver's `MAIL FROM`, else the delivering server's `Return-Path`),
  and marks a message `bounced` only when it names a `Message-ID` that mailbox sent. Any other
  report is ordinary mail.
- **Duplicates.** A message is the same one again only when its `Message-ID` and a hash of its
  content (`From`, `Date`, `Subject`, body) match; a different message reusing a `Message-ID` is
  still received (without that id for threading).
- **Automatic replies.** Mail that is automatic, bulk or list mail (not the mailbox's own group),
  asks for no automatic answers (`X-Auto-Response-Suppress`), carries someone's `X-Loop`, has a null
  sender, comes from a no-reply address or a workspace address, or failed sender checks gets no
  auto-reply and no automation `send_reply`. Automation replies go out with
  `Auto-Submitted: auto-generated` and `X-Auto-Response-Suppress: All`, at most 3 per ticket and 10
  per contact per hour.

### Support channels (owner: backend-supportchannels)
Support-channel connections, destinations, account linking and signed inbound hooks are
defined in `contracts/support-channels.md`.

### System
`GET /healthz` (liveness), `GET /readyz` (db + nats), `GET /v1/openapi.json`, `GET /docs` (API reference UI).

### Customer portal OIDC settings

`POST /v1/brands` and `PATCH /v1/brands/{id}` accept optional `portal_auth`:
`{mode: "local" | "oidc" | "local_and_oidc", issuer?: string, client_id?: string,
client_secret?: string, create_contacts?: boolean}`. Settings writes require admin and `settings:write` for API
keys. OIDC writes require issuer and client ID, and a secret on first configuration or
when either changes. An omitted secret preserves the existing secret for the same
issuer/client ID. Empty secrets are refused. `local` accepts no provider fields and
clears saved provider settings. Brand responses include `portal_auth: {mode}` only.

`GET /v1/brands/{id}/portal/auth` requires admin (`settings:read` for API keys), and
returns `{mode, issuer, client_id, secret_configured, create_contacts}`. No operation returns the secret.
Discovery is limited to 10 seconds and 1 MiB, uses HTTPS public endpoints and refuses
redirects. Invalid or unsafe metadata/configuration returns `422 invalid_oidc_config`;
a missing replacement secret returns `422 oidc_secret_required`.

`POST /v1/brands/{id}/portal/relink-authorizations` requires a recently signed-in admin
user with MFA if enabled (API keys are refused). Body: `{contact_id}`. Returns `201`
`{id, brand_id, contact_id, expires_at}`. Permission expires in 15 minutes, replaces
any prior unused authorization for this brand/contact, and is consumed once by a
verified OIDC relink. It does not carry a token. An old or insufficient sign-in returns
`403 reauth_required`; foreign brands/contacts are refused and blocked contacts return
`422 validation_failed`. Settings and relink actions are audited with actor and target;
`brand.portal_auth_updated` events contain only `brand_id` and go to admins.
