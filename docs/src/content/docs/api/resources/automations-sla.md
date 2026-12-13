---
title: Automations and SLA
description: Manage automation rules and SLA policies through the API.
---

Both are settings: they need an `admin` user, or an API key with `settings:read` and `settings:write`.

| Method | Path | Description |
| --- | --- | --- |
| `GET`, `POST` | `/v1/automations` | List or create automations |
| `GET`, `PATCH`, `DELETE` | `/v1/automations/{id}` | |
| `GET`, `POST` | `/v1/sla-policies` | List or create SLA policies |
| `GET`, `PATCH`, `DELETE` | `/v1/sla-policies/{id}` | |

## Objects

```ts
type Automation = {
  id: string;
  name: string;
  trigger: "ticket_created" | "customer_replied" | "agent_replied" | "ticket_updated" | "time";
  conditions: { field: "subject" | "body" | "from_email" | "channel" | "mailbox_id" | "priority" | "severity" | "status" | "tag"
                     | "sentiment" | "ai_decide" | `field.${string}` | `contact.field.${string}`
                     | "hours_since_update" | "hours_since_status" | "hours_since_customer_reply" | "hours_since_agent_reply" /* time only */;
                op: "contains" | "not_contains" | "equals" | "not_equals" | "any" | "none" | "gt" | "lt" | FieldOp;
                value: string /* up to 500 characters; any / none: phrases, one per line */;
                question?: string /* ai_decide only: 3..300 characters of plain text */ }[];
  actions: { type: "set_status" | "set_priority" | "set_severity" | "assign_user" | "assign_replier" | "assign_team" | "add_tag" | "remove_tag"
                 | "send_reply" | "add_note" | "mark_spam" | "delete_ticket" | "merge_into_open_ticket" | "ai_triage" | "set_field" | "send_webhook" | "forward_email";
                 value: string;
                 field?: string /* set_field: the ticket field key */;
                 same_subject?: boolean /* merge_into_open_ticket: default true */;
                 to?: string[] /* forward_email: 1..20 addresses */;
                 include_attachments?: boolean /* forward_email: default true */ }[];
  enabled: boolean;
  position: number;
  run_count: number;
};
// any / none on subject, body, from_email, received_at and tag: the text contains any, or none, of the
// phrases in value, one per line (1..100 phrases of up to 500 characters, 5000 in all; case-insensitive).
// severity: equals / not_equals with sev1..sev4 or "none". set_severity: sev1..sev4, or "" to clear.
// assign_replier (value ""): assigns the agent who wrote the reply the run is about, as on agent_replied;
// skipped when no agent wrote it (a customer's message, an automation, API or AI reply, or no message).
// assign_user: a member id, or "none" to take the assignee off.
// ai_decide: gt / lt with value a probability 0.01..0.99; at most 3 per automation; all of one
// trigger run are asked in one call (charged once to the AI balance). It does not hold when no decision engine answers.

type SlaPolicy = {
  id: string;
  name: string;
  priority: Priority | null;
  first_response_minutes: number;
  resolution_minutes: number;
  business_hours: boolean; // count only open business hours
  pause_while_waiting: boolean; // stop the clock while a ticket is pending or on hold
  enabled: boolean;
  position: number;
};
```

Conditions on `field.<key>` (the ticket's custom field) and `contact.field.<key>` (its contact's) take the [operators of the field's type](/api/resources/labels-fields/#filter-and-sort); `equals` and `not_equals` mean `eq` and `ne`. `set_field` writes `value` as a string: `"12.5"`, `"true"`, `"2026-10-11"`, comma separated option ids, or `""` to clear. It is checked when the automation is saved, and skipped at run time if the field was archived or deleted since. `add_tag` respects exclusive label groups.

`merge_into_open_ticket` runs on `ticket_created` only (another trigger is `422`). Its `value` is a window in days, `"1"` to `"30"` (`""` stores `"7"`), and `same_subject` (stored, `true` by default) requires the same subject once reply prefixes and ticket tags are dropped. It merges the new ticket into the contact's most recent earlier open, pending or on hold ticket as [`POST /v1/tickets/{id}/merge`](/api/resources/tickets/) does, by actor `automation`; see [Merge follow-ups](/guides/automations/#merge-follow-ups) for which tickets qualify.

The `time` trigger runs every 5 minutes on tickets that are not closed, spam or deleted, once per ticket until the ticket changes again. Its conditions take durations in whole hours, `"1"` to `"8760"`, with `gt` (more than) or `lt` (less than): `hours_since_update`, `hours_since_status`, `hours_since_customer_reply` and `hours_since_agent_reply`. A time automation needs one with `gt` and takes no `ai_decide`; durations on another trigger are `422`. For example, to reopen a pending ticket nobody answered for 3 days:

```json
{
  "name": "Reopen quiet pending tickets",
  "trigger": "time",
  "conditions": [
    { "field": "status", "op": "equals", "value": "pending" },
    { "field": "hours_since_update", "op": "gt", "value": "72" }
  ],
  "actions": [
    { "type": "set_status", "value": "open" },
    { "type": "assign_user", "value": "none" }
  ]
}
```

See [Act on quiet tickets](/guides/automations/#act-on-quiet-tickets).

`send_webhook` takes a webhook id of the workspace as `value` (another id is `422`) and runs on every trigger. Each run sends one `automation.webhook` delivery to that webhook alone, whatever its events; see [Sent by an automation](/api/webhooks/#sent-by-an-automation).

`forward_email` starts a side conversation that forwards the customer's email to `to` (1 to 20 addresses, none of them an address or alias of the workspace's mailboxes, `422` otherwise), as [`POST /v1/tickets/{id}/threads`](/api/resources/tickets/) with `forward_message_id` does, from the ticket's reply address, by actor `automation`. `value` is an optional note above the email; `include_attachments` (stored, `true` by default) sends the email's files along. It runs on every trigger: the email is the run's message when that is the customer's, else the ticket's latest one, and the action is skipped when there is none. See [Forward the email](/guides/automations/#forward-the-email).

See [Automations](/guides/automations/) and [SLA policies](/guides/sla-policies/) for how they behave.

## Create an automation

```sh
curl https://api.opendesk.sh/v1/automations \
  -H "Authorization: Bearer od_live_..." \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Outages are urgent",
    "trigger": "ticket_created",
    "conditions": [{ "field": "subject", "op": "contains", "value": "outage" }],
    "actions": [{ "type": "set_priority", "value": "urgent" }, { "type": "add_tag", "value": "incident" }],
    "enabled": true
  }'
```

## Create an SLA policy

```sh
curl https://api.opendesk.sh/v1/sla-policies \
  -H "Authorization: Bearer od_live_..." \
  -H "Content-Type: application/json" \
  -d '{ "name": "Urgent", "priority": "urgent", "first_response_minutes": 30, "resolution_minutes": 240, "enabled": true }'
```

`priority: null` applies the policy to any priority. `pause_while_waiting: true` stops a ticket's clock while it is pending or on hold; when it leaves them, the due dates still running move later by the paused time. A paused ticket's `sla.paused_at` is set (see [Tickets](/api/resources/tickets/)).

## Events

`automation.*` and `sla_policy.*`.
