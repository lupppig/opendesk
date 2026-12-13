# Events

Every state change that someone else should see is written as an **event** in the
same database transaction as the change (`events` table = transactional outbox).
Use `events.Publish(ctx, tx, events.Event{...})` from `internal/events`; never write
the table by hand.

`seq` is contiguous **per workspace** (`workspaces.event_seq`, incremented with
`UPDATE ... RETURNING`). A client that sees `seq` jump knows it missed events and
fetches them with `GET /v1/events?since=<last_seq>`.

## Envelope

```jsonc
{
  "id": "0192f0c4-...",          // uuid v7, unique
  "seq": 1042,                    // contiguous per workspace
  "workspace_id": "…",
  "type": "message.created",
  "visibility": "agents",         // "agents" | "public"
  "topics": ["workspace:<wid>", "user:<uid>", "contact:<wid>:<contact_id>"],
  "data": { /* see catalog */ },
  "occurred_at": "2026-10-11T09:00:00Z"
}
```

- `visibility: "public"` events may reach the end customer (widget). Internal notes,
  assignment, tags, SLA and everything else is `"agents"`.
- `topics` decides fan-out in the gateway. Every event includes `workspace:<wid>`, except events
  about a ticket in a private team: those carry `team:<wid>:<tid>` instead (contracts/teams.md "Visibility").
  `events.Publish` finds the ticket in `TicketID`, else in the data: a `ticket_id`, or a value
  naming a ticket (`events.TicketRef`: a ticket, message, activity or notification). Only
  `ticket.hidden` opts out (`Workspace: true`), as it carries nothing but ids.
  Add `user:<uid>` for per-user notifications, and `contact:<wid>:<contact_id>:<brand_id>` (the
  chat's brand) for public events about a chat conversation.

### Scoped to people

An event with `events.Event.Users` belongs to those people alone (Collab mail, contracts/collab.md):
its topics are `private` and one `user:<uid>` per person, never `workspace:<wid>` or a team. The
gateway pushes it in full to those user channels and the `event.hidden` stand-in to `workspace:<wid>`
(so `seq` stays contiguous), `GET /v1/events` replays it to them and the stand-in to everyone else
(`events.user_ids`), and no webhook receives it.

`events.Event.Admins` scopes an event the same way to the workspace's owner and admins at publish
time: settings whose REST reads need admin (`webhook.*`, `ai_mcp_server.*`, `ai_agent_test*`, `ai_procedure.*`) never
reach other members, API keys or webhooks. A notification is scoped to its recipient, and a personal
view to its owner.

## Transport

1. `events.Relay` (worker role) reads unpublished rows in seq order, publishes each to
   NATS subject **`od.events.<workspace_id>`** (JSON envelope as payload), sets
   `published_at`, and enqueues webhook deliveries.
2. The Elixir gateway subscribes to `od.events.>` and pushes to Phoenix channels.
3. Live previews (the widget agent's streamed reply) go straight to NATS on **`od.live.<workspace_id>`**,
   outside the outbox: no `seq`, not stored, not replayed, not sent to webhooks (`contracts/realtime.md`).
4. Control messages on **`od.control.disconnect`**: `{"user_id": "...", "session_id": "..."?, "at": <ms>}`
   tells the gateway to close that user's sockets (logout, password change, removal, a role or team
   change, an API key revoked; `user_id` is the key's id), and to refuse that user's (or, with a
   `session_id`, that session's) `ws` tokens issued at or before `at`, the revocation time in ms
   (contracts/realtime.md "Connect").
5. Rows are kept 7 days for replay, then pruned. A replay (`GET /v1/events`) shows a message deleted since (or a
   note since sent as a reply) as its marker in every event about it, notifications about it without their preview,
   and a ticket with a deleted reply with its current preview (`domain.RedactReplay`).

## Catalog

`data` shapes. Objects are the same JSON the REST API returns for that resource.

| type                     | visibility | topics (besides workspace)            | data |
| ------------------------ | ---------- | ------------------------------------- | ---- |
| `ticket.created`         | agents     | —                                     | `{ "ticket": Ticket }` (including the route's fixed `required_skills`) |
| `ticket.updated`         | agents     | `user:<assignee>` when assignee changes | `{ "ticket": Ticket, "changes": ["status","assignee_id","tags","fields",...] }` (the ticket's fixed `required_skills` remain in its Ticket shape). A note added, edited, deleted, restored, sent as a reply or a chat reply taken back publishes one with `last_note` in `changes`; a replay gives an event whose `last_note` was deleted since the ticket's `last_note` as it is now. Support channels skip one that changes only `last_note` (the note's own `message.*` reaches them). A ticket restored from the trash (`POST /v1/tickets/{id}/restore`, after its `ticket.deleted`) publishes one with `changes: ["deleted_at"]` and the whole ticket, so a client that dropped it adds it back |
| `ticket.deleted`         | agents     | —                                     | `{ "ticket_id": "..." }`. The ticket went to the trash; a restore brings it back with `ticket.updated` (`changes: ["deleted_at"]`) |
| `message.created`        | agents (note) / public (reply on chat ticket) / agents (reply on email ticket) | `contact:<wid>:<cid>:<brand_id>` when public | `{ "ticket_id": "...", "message": Message }` |
| `message.updated`        | agents (public on chat tickets, never for a marker) | `contact:<wid>:<cid>:<brand_id>` when public | `{ "ticket_id": "...", "message": Message }` (delivery status; an internal note's edit; a message deleted, restored or purged; a note sent as a reply; the widget agent's action card status and visitor rating, `contracts/agent.md`). A deleted message, or a note sent as a reply, is always its marker (`domain.Tombstone`: no text, files or action card) and goes to the team alone, whoever publishes it (delivery, bounce, action card) |
| `message.withdrawn`      | public     | `contact:<wid>:<cid>:<brand_id>`      | `{ "ticket_id": "...", "message_id": "..." }`: a chat reply left the visitor's widget (deleted, or turned back into an internal note). The team keeps it, as a marker or a note (`message.updated`), so the agent app leaves its copy; the widget drops it |
| `message.deleted`        | agents     | —                                     | `{ "ticket_id": "...", "message_id": "..." }`. No longer published: a deleted message stays as a marker (`message.updated`) |
| `activity.created`       | agents     | —                                     | `{ "ticket_id": "...", "activity": Activity }` |
| `activity.updated`       | agents     | —                                     | `{ "ticket_id": "...", "activity": Activity }`: a call entry followed its call (contracts/phone.md "Timeline"); the only activity that changes |
| `thread.created` / `thread.updated` | agents | — | `{ "ticket_id": "...", "thread": Thread }` (contracts/api.md "Threads"): started; a message written or answered, closed or reopened |
| `reply_draft.updated` | agents | `user:<uid>` alone (`Users`) | `{ "ticket_id": "...", "draft": ReplyDraft \| null }` (contracts/api.md "Reply drafts"): the member's own reply draft changed because a scheduled reply was scheduled, moved, cancelled, sent (`null`) or kept with its `send_error` |
| `ticket_draft.updated` | agents | — | `{ "ticket_id": "...", "draft": Draft \| null }` (contracts/api.md "Drafts"): the ticket's shared draft was staged, saved again from the composer or replaced (with its files and `version`); `null` once it was sent, discarded or replaced by a reply going out |
| `contact.created` / `contact.updated` / `contact.deleted` | agents | — | `{ "contact": Contact }` / `{ "contact_id" }`. `contact.updated` also when a picture is uploaded, removed or found automatically, and when the contact's `verification` changes (contracts/api.md "Contact verification") |
| `contact.verified`       | public     | `contact:<wid>:<cid>:<brand_id>` for each brand where the contact had a widget session | `{ "contact_id": "...", "verification": ContactVerification, "merged": boolean }`: the visitor confirmed their address with the emailed link; their widgets show it. `merged`: the address was another contact's, the visitor's contact merged into it and their session ended (contracts/api.md "Merging on verification"); the widget starts over. Agents take the contact from the `contact.updated` that goes with it. Not sent when no widget session of theirs is left |
| `company.created` / `company.updated` / `company.deleted` | agents | — | `{ "company": Company }` / `{ "company_id" }` |
| `tag.created` / `tag.updated` / `tag.deleted` | agents | — | `{ "tag": Tag }` / `{ "tag_id" }` |
| `tag.merged`             | agents     | —                                     | `{ "tag_id": "<removed>", "into": Tag }` (records that carried it are updated without per-record events; refetch lists) |
| `tag_group.created` / `tag_group.updated` / `tag_group.deleted` | agents | — | `{ "tag_group": TagGroup }` / `{ "tag_group_id" }` |
| `custom_field.created` / `custom_field.updated` / `custom_field.deleted` | agents | — | `{ "custom_field": CustomField }` / `{ "custom_field_id", "entity", "key" }` |
| `mailbox.created` / `mailbox.updated` / `mailbox.deleted` | agents | — | `{ "mailbox": Mailbox }` (the members' view: no `config` or `trusted_form_senders`; admins refetch) / `{ "mailbox_id" }` |
| `member.added` / `member.updated` / `member.removed` | agents | `user:<uid>` | `{ "member": Member }` / `{ "user_id" }`. `member.updated` also on availability, profile and picture changes (in every workspace of that user) |
| `workspace.updated`      | agents     | —                                     | `{ "workspace": Workspace }` (name, settings, logo and brand images) |
| `notification.created`   | agents     | `private`, `user:<uid>` (the recipient alone) | `{ "notification": Notification }` |
| `contact_message.updated` | agents     | `private`, `user:<uid>` (the member who sent it alone) | `{ "contact_message": ContactMessage }`: a message to many customers as it goes (contracts/api.md "Messages to many customers") |
| `notification.read`      | agents     | `private`, `user:<uid>` (the reader alone) | `{ "ids": string[], "read_at": string }`, or `{ "all": true, "read_at": string }` when more than 200 were read at once (every notification created up to `read_at`): `POST /v1/notifications/read` from any window or device, so the bell and the desktop badge everywhere else follow |
| `notification.deleted`   | agents     | `private`, `user:<uid>` (the recipient alone) | `{ "ids": string[] }`: notifications removed with what they were about (a deleted message's mention); a phone whose unread count fell gets a badge update |
| `ai_suggested_reply.created` / `ai_suggested_reply.updated` | agents | — | `{ "ticket_id": "...", "suggested_reply": SuggestedReply }` (`contracts/agent.md` "Email"). `created` when the agent suggests a reply on an email ticket (it supersedes the pending one); `updated` when a teammate sends or discards it |
| `ai_activity.started` / `ai_activity.finished` | agents | — | `{ "ticket_id", "ai_activity": AIActivity }` / `{ "ticket_id", "run_id", "kind", "outcome": "done" \| "failed" }` (`contracts/agent.md` "Working on a ticket"): a bot's run on a ticket began, and ended. One pair per run, never per model turn; a client drops `ticket.ai_activity` on `finished` only when its `run_id` matches |
| `ai_mcp_server.created` / `ai_mcp_server.updated` / `ai_mcp_server.deleted` | agents | admins (`private`, `user:<uid>`) | `{ "mcp_server": McpServer }` / `{ "mcp_server_id" }` (`contracts/agent.md`). `updated` also when a sync changes the tools or the status |
| `ai_knowledge.created` / `ai_knowledge.updated` / `ai_knowledge.deleted` | agents | — | `{ "source": KnowledgeSource }` / `{ "source_id" }` (`contracts/agent.md`). `updated` on every status change of a sync |
| `ai_procedure.created` / `ai_procedure.updated` / `ai_procedure.deleted` | agents | admins (`private`, `user:<uid>`) | `{ "procedure": Procedure }` / `{ "procedure_id" }` (`contracts/agent.md` "Procedures") |
| `ai_agent_test.created` / `ai_agent_test.updated` / `ai_agent_test.deleted` | agents | admins (`private`, `user:<uid>`) | `{ "test": AgentTest }` / `{ "test_id" }` (`contracts/agent.md` "Tests") |
| `ai_agent_test_run.created` / `ai_agent_test_run.updated` | agents | admins (`private`, `user:<uid>`) | `{ "run": AgentTestRun }` (without `results`): on start, when the job picks it up, after each test and when it ends or is stopped |
| `ai_agent_test_result.updated` | agents | admins (`private`, `user:<uid>`) | `{ "result": AgentTestResult }`: a test of a run finished (`passed`, `failed` or `error`); it becomes that test's `last_result` |
| `ai_agent_review.updated` | agents | — | `{ "message_id", "ticket_id", "outcome": "dismissed" \| "improved" }`: an agent reply left the review queue |
| `billing.updated`        | agents     | —                                     | `Billing` (`contracts/billing.md`): plan, status, seats, limits, usage, AI balance, prices. Sent on subscription changes, seat syncs, AI top-ups and recharges |
| `saved_reply.*`, `view.*`, `automation.*`, `sla_policy.*`, `kb_article.*`, `kb_collection.*`, `changelog_entry.*`, `team.*` | agents | — (a personal `view.*`: its owner, `private`) | `{ "<resource>": Obj }` / `{ "<resource>_id" }` |
| `wiki_page.created` / `wiki_page.updated` / `wiki_page.moved` / `wiki_page.deleted` | agents | — | `{ "wiki_page": WikiNode, "updated_by": UserRef \| null }` (no body: refetch the page) / `{ "wiki_page_id", "wiki_page_ids": [...] }` (the page and its subpages, all removed) (`contracts/wiki.md`) |
| `wiki_comment.changed` | agents | the page's readers, like `wiki_page.*` (a private page's member: `private`, `user:<uid>`; a private team's page: `team:<wid>:<tid>`) | `{ "page_id", "thread_id" }`: a thread of the page changed; refetch its comments (`contracts/wiki.md` "Comments") |
| `webhook.*` | agents | admins (`private`, `user:<uid>`) | `{ "webhook": Webhook }` / `{ "webhook_id" }` |
| `brand.created` / `brand.updated` / `brand.deleted` | agents | — | `{ "brand": Brand }` / `{ "brand_id" }` |
| `brand.portal_auth_updated` | agents | admins (`private`, `user:<uid>`) | `{ "brand_id" }`: the brand's customer portal sign-in settings changed; admins refetch `GET /v1/brands/{id}/portal/auth` (`contracts/customer-portal.md`; never the secret) |
| `routing_rule.created` / `routing_rule.updated` / `routing_rule.deleted` | agents | — | `{ "routing_rule": RoutingRule }` / `{ "routing_rule_id" }` |
| `skill.created` / `skill.updated` / `skill.members_updated` | agents, owner/admin recipients only | — | `{ "skill": { "id", "name", "archived", "member_ids" } }`; updated includes archive/restore, members_updated replaces the full set |
| `widget.created` / `widget.updated` / `widget.deleted` | agents | — | `{ "widget": Widget }` / `{ "widget_id" }` |
| `email_template.updated` | agents | — | `{ "brand_id", "kind": "layout" \| "csat" }` (contracts/templates.md): a brand's email layout or CSAT email was saved or reset; refetch it |
| `bot.created` / `bot.updated` / `bot.deleted` | agents | — | `{ "bot": Bot }` / `{ "bot_id" }` (contracts/bots.md); a new default, a reorder or a new picture is `bot.updated` of each bot it changed |
| `integration.created` / `integration.updated` / `integration.deleted` | agents | — | `{ "integration": Integration }` / `{ "integration_id" }` (`contracts/integrations.md`; never credentials) |
| `support_channel_connection.created` / `support_channel_connection.updated` / `support_channel_connection.deleted` | agents | — | `{ "support_channel_connection": Connection }` / `{ "support_channel_connection": Connection }` / `{ "support_channel_connection_id" }` (`contracts/support-channels.md`; never credentials). Updated on rotated credentials and on a new health state. Deleting one removes its destinations |
| `support_channel_destination.created` / `support_channel_destination.updated` / `support_channel_destination.deleted` | agents | — | `{ "support_channel_destination": Destination }` / `{ "support_channel_destination": Destination }` / `{ "support_channel_destination_id" }`. Updated when its Ollie settings change |
| `support_channel_ollie.updated` | agents | — | `{ "support_channel_ollie": { "actions": string[] } }`: what Ollie may change in support channel threads (`contracts/support-channels.md` "Ollie") |
| `phone_connection.created` / `phone_connection.updated` / `phone_connection.deleted` | agents | admins (`private`, `user:<uid>`) | `{ "phone_connection": PhoneConnection }` / `{ "phone_connection_id" }` (`contracts/phone.md`; never credentials). Updated on settings, rotated credentials and every new health state |
| `whatsapp_connection.created` / `whatsapp_connection.updated` / `whatsapp_connection.deleted` | agents | admins (`private`, `user:<uid>`) | `{ "whatsapp_connection": WhatsAppConnection }` / `{ "whatsapp_connection": WhatsAppConnection }` / `{ "whatsapp_connection_id" }` (`contracts/whatsapp.md`; never credentials). Updated on settings, replaced credentials and every test or subscription outcome |
| `ticket_relation.created` / `ticket_relation.updated` / `ticket_relation.deleted` | agents | — | `{ "ticket_id", "relation_id" }`, once per ticket of the pair (ids only: each viewer reads `GET /v1/tickets/{id}/related` with their own visibility); `updated` is `{ "ticket_id" }` after a merge moved links |
| `ticket_link.created` / `ticket_link.updated` / `ticket_link.deleted` | agents | — | `{ "ticket_id", "link": Link }` / `{ "ticket_id", "link": Link }` / `{ "ticket_id", "link_id" }` |
| `ticket_panel.created` / `ticket_panel.updated` / `ticket_panel.deleted` | agents | — | `{ "panel": TicketPanel }` / `{ "panel_id" }` (`contracts/integrations.md` "Ticket panels"; never a token, a secret or a URL's path). Updated too when a lookup finds the credentials refused, or working again |
| `import.created` / `import.updated` | agents | — | `{ "import": Import }` (`contracts/imports.md`; never credentials). `updated` on every state change and as it writes, at most once a second and after every page. Imported tickets, messages, contacts and articles publish no events of their own: refetch lists |
| `contact_import.updated` | agents | `private`, `user:<uid>` (who started it alone) | `{ "import": ContactImport }` (`contracts/imports.md` "Contacts"): after each chunk of a people import and when it ends. Rows' messages ride along, so it never reaches the workspace |
| `collab.changed` / `collab.accounts` / `collab.sidebar` | agents | scoped to people | ids only (contracts/collab.md "Events") |
| `chat.typing` (not stored; gateway only) | public | `contact:<wid>:<cid>` | `{ "ticket_id": "...", "user": {"id","name"} }` |

Webhooks receive the envelope unchanged (minus `topics`); an event of a private team's ticket (`events.team_id`)
only when the webhook's `private_team_ids` include that team, and no stand-in otherwise. Signed:
`OD-Signature: t=<unix>,v1=<hex hmac_sha256(secret, "<t>.<body>")>`, `OD-Event-Id`, `OD-Event-Type`.

### Automation webhooks

An automation's `send_webhook` action (contracts/api.md `Action`, value a webhook id of the workspace) sends
one signed delivery of type `automation.webhook` to that webhook alone, whatever its `events`. It is not an
outbox event: no `events` row, no realtime, no `GET /v1/events` replay, no fan-out to other webhooks, so a
`"*"` webhook gets it only from automations that name it. A webhook subscribed to `automation.webhook` alone
receives nothing else (no stored event has that type). The envelope is the usual one with `seq: 0`,
`visibility: "agents"` and `data: { automation: { id, name }, trigger, ticket: Ticket /* as in ticket.updated */,
message_id: string | null /* the run's message */ }`.

- The action queues job `webhooks.automation` in the trigger's transaction, unique by the trigger run (the
  trigger job, kept across its retries), the automation and the webhook. It changes nothing on the ticket, so
  it is allowed on every trigger.
- The job runs once the run has committed and reads the ticket then: `ticket` carries the run's own changes,
  and any change made since. It holds the ticket row while it reads it and stores the delivery, so the
  payload and its private team scope come from one state of the ticket.
- The delivery's event id is derived from the same key, and the job stores it only once: a retried trigger,
  a retried job or a replay queues one delivery (checked against the delivery log, kept 30 days, longer than
  any retry). Sending it is at least once like every webhook delivery: a retry after a lost answer can POST
  it again with the same `OD-Event-Id`, which receivers deduplicate on.
- Skipped (logged; the rest of the automation runs): a webhook removed, disabled or not verified, a ticket
  removed, a ticket of a private team not in the webhook's `private_team_ids`, a suspended workspace.
- Deliveries, retries and the delivery log are those of any other event; `POST /v1/webhooks/{id}/test` is unchanged.

Reorders (`/v1/tags/reorder`, `/v1/tag-groups/reorder`, `/v1/custom-fields/reorder`) publish one `*.updated` per moved row.
Deleting a label or field, merging labels and removing select options change records in bulk without a `ticket.updated` per record.
