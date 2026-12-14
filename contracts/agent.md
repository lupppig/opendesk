# The AI agent (widget), its tools and knowledge

When `settings.ai.widget_answers` is on, the AI is a conversational agent in the chat widget. It
answers visitors from the workspace's knowledge, uses the tools the workspace connects (its own MCP
servers), hands off to the team when it should, and is metered on real usage
(`contracts/billing.md`). Mailboxes can opt in to the same agent for email ("Email" below).
This file is the contract for the agent, its tools (MCP connections),
knowledge sources, procedures, guardrails, playground and reports, and for opendesk's own MCP server.

Owners: the agent loop, guardrails, actions, ratings, playground and reports live in `internal/ai`
(`widget*.go`, `agent*.go`), procedures in `internal/ai/procedures.go`; MCP connections in `internal/ai/mcp`; knowledge sources in
`internal/ai/knowledge`; the opendesk MCP server in `internal/core/mcpserver`.

## Identity

The agent speaks as a **bot** (contracts/bots.md): a chat as its widget's bot (`Widget.bot_id`), an
email as its mailbox's bot (`Mailbox.bot_id`), the workspace's default bot (Ollie unless changed)
where none is set. Visitors and email recipients see the bot's name and look; its replies keep the
bot they were sent as (`messages.bot_id`, `author.bot`). In the web app its replies show the bot with
an "AI" tint; activities, triage, drafts and the assistant are always Ollie's.

## When it answers

- Every visitor message in a chat conversation the agent is handling gets one reply. It handles a
  conversation while the ticket is open or pending, unassigned, not spam, not handed off and no team
  member has replied. A chat the team starts (`POST /v1/tickets` with `channel: "chat"`, contracts/api.md)
  opens with a team member's reply, so the agent stays out of it; one an API key starts is handled like
  a visitor's. It runs as a job (`ai.widget_answer`, scheduled 1.5 s after the message so a
  burst of quick messages gets one reply about all of them), never in the request. A job whose
  message is no longer the latest visitor message does nothing.
- After `settings.ai.widget_max_replies` replies in one conversation it hands off, with one last reply:
  its handoff line ("Handoff" below).
- It stays silent and the conversation waits for the team, as without the agent, when: AI is off,
  the AI balance is used up (`ai_balance_empty`), the workspace's monthly agent cap is reached
  (`widget_monthly_cap_usd`), or the provider fails after retries.

## What it knows

Each reply is a tool-using model loop (at most 6 model turns per reply) with:
- the conversation: the latest 30 public messages (12,000 characters);
- the top 6 passages for the visitor's latest messages from published KB articles **and** ready
  knowledge sources (below), retrieved up front (embeddings, FTS fallback, the looser draft threshold).
  KB articles are the conversation's brand's and the shared ones (contracts/teams.md: an article takes
  its collection's brand); knowledge sources are workspace-wide. Tickets are never a source;
- the bot's personality (contracts/bots.md "The prompt": name, role, tone, reply length, emoji use,
  language, greeting, handoff line, email sign-off, instructions) in one `<bot_persona>` block; the
  workspace's `widget_blocked_topics` and the bot's `blocked_topics`; the workspace's
  `reply_language` and `instructions` and the workspace name; plus optional instance-wide
  `AI_AGENT_INSTRUCTIONS` in `<instance_guidance>`. The guidance shapes voice and content, never the
  rules, tools or blocked topics; where guidance conflicts, `<agent_guidance>` wins over
  `<workspace_guidance>`, which wins over `<instance_guidance>`;
- the visitor: name, whether the session is verified (`user_hash`), and the current page URL when the
  widget reports it;
- the procedures it may pick ("Procedures" below): the enabled ones whose `channels` include the
  conversation's channel (`chat` for the widget and the playground, `email` for the email agent) and
  whose `bot_ids` are empty or include the bot it answers as, at most 30 (the most recently updated
  first), in one `<procedures>` block with each one's id, name and `when`. Their instructions are read
  with `use_procedure`.

All of it is in data blocks. The agent answers only from that and from tool results: small talk,
clarifying questions and grounded answers. It never invents prices, policies, order details or
promises; it declines blocked topics politely; it offers a person when it cannot help.

Built-in tools:

| tool | does |
| --- | --- |
| `search_knowledge` `{query}` | more passages from KB articles and knowledge sources (top 6) |
| `handoff_to_human` `{reason}` | ends the agent's part: the reply text so far is posted (a short note that a person will follow up), then the conversation is handed off. In a chat, a call before any text in the reply is answered once with an error result asking for that line first (a person will reply here, and what the team will need that the conversation does not give yet, such as an order number, details or photos); the next call hands off, and so does the reply ending without one |
| `use_procedure` `{id}` | the instructions of a procedure listed for this conversation (any other id is an error result); offered only when at least one is listed |

The system prompt tells the agent to follow a procedure's instructions as it follows `<agent_guidance>`:
admin-written guidance that never overrides the fixed rules, the tools' limits or the blocked topics.
The instructions come back escaped in a `<procedure_instructions>` block, like every other block.

Plus the workspace's enabled MCP tools (below), named `<server_slug>__<tool>` (at most 64
characters, `[a-zA-Z0-9_-]`).

## Output and posting

The final text is plain markdown, streamed. Citations are `[n]` markers naming the n-th passage;
they are removed from the posted text and the cited articles and source pages are listed as links
under the reply (no list when nothing was cited).

The reply is a normal outbound chat message (`author.type = "system"`, `ai: true`, from name = the
bot name), added under the ticket lock only if nothing changed while the model ran (a new visitor
message, an assignee, a team reply, a handoff); otherwise it is discarded. Activity `ai_answered`
(`actor_type = "ai"`, data `{message_id, sources, tools: [tool names called], procedures: [{id, name}]}`, the
procedures it read) records each reply.

Streaming: while generating, the job publishes live events (`contracts/realtime.md`, "Live events")
to the visitor and to agents watching the ticket: `ai.reply.started`, `ai.reply.delta` chunks (raw
markdown with `[n]` markers; clients hide them), `ai.reply.tool` while a tool runs, and
`ai.reply.ended` with the posted `message_id` (or `null`), `handoff` and `action_id`. The posted
message also arrives as a normal `message.created` (the source of truth); live events are a preview
and are never replayed.

## Handoff

- A chat handoff always comes with a short reply first, the handoff line: a person from the team will
  reply here, asking for what the team will need that the conversation does not give yet.
- A visitor asking for a person ("talk to a human", and the same in a few languages, matched without a
  model call) and the `widget_max_replies` limit hand off whatever the model does: the agent is asked
  only for its handoff line (one reply, metered as usual), posted, then the conversation is handed
  off. That reply is not listed in the review queue. Past the monthly cap, or when the model fails, the
  conversation is handed off without a reply. The agent calling `handoff_to_human`, or Jev's
  `needs_human` at 0.8 or above, hands off with a short reply.
- Visitor `POST /v1/widget/conversations/{id}/handoff` (visitor auth, `204`, idempotent; the widget
  offers "Talk to a person" while the agent is handling the conversation) marks the ticket for a
  human: `custom.ai_handoff = true`, `custom.ai_handoff_at`, activity `ai_handoff`, notification type
  `ai_handoff` to the assignee, else the ticket's team, else every non-viewer member, and
  `ticket.updated` with `["custom"]`. When the agent hands over, the ticket also gets
  `custom.ai_handoff_bot` and the activity `data.bot`, the name of the bot that handed over, plus
  `data.bot_id` unless it is the built-in default (`contracts/bots.md`); the inbox shows that bot
  instead of the assistant. The widget learns of a handoff from `ai.reply.ended` or from
  `ai_handoff` on the conversation.
- **Why it handed off**: the activity's `data.rule` is `agent` (the model called `handoff_to_human`),
  `visitor_request` (the visitor asked for a person, in words or with the widget's button),
  `reply_limit` (`widget_max_replies` was reached) or `needs_human` (Jev's `needs_human` at 0.8 or
  above, on chat or email). When the agent decided, `data.reason` is the few words it gave
  `handoff_to_human` (at most 300 characters). The reason is the model's own text and may repeat
  something the customer wrote, so it has the ticket's visibility: it is in the activity only,
  never in a customer-facing message, the widget or a notification. The inbox shows both behind
  "Why?" on the handoff line. Handoffs from before this have neither, and show no "Why?".

- **Why it did not answer**: when the agent leaves a customer's message unanswered on purpose, the
  ticket gets an `ai_skipped` activity (actor `ai`, once per message, no event beyond the activity's
  own) whose `data.reason` is `contact_limit` (the customer already had `5` agent answers or
  suggestions in the last hour, email), `monthly_cap` (`widget_monthly_cap_usd` was used, chat and
  email) or `no_balance` (the AI balance was used up, email). Like a handoff it carries the bot the
  message was for, `data.bot` and `data.bot_id` (no id for the built-in default), and the inbox names
  that bot on the line and behind its "Why?". It is for the team only. Tickets the agent never considers (AI off, mailbox off, assigned, a
  teammate replied, spam) get no activity: that is the normal case, not a decision.

## Visitor actions (confirm before acting)

An MCP tool whose policy is `confirm` is never run by the model alone. When the agent calls it, the
loop stops and the reply is posted with an action card the visitor confirms or declines:

```ts
// On Message (contracts/api.md), public, set only on the agent's messages that carry one:
ai_action: { id: string; title: string /* from the tool's title, else its name */; summary: string /* the agent's one-line description of what will happen */;
  status: "pending" | "confirmed" | "declined" | "expired" | "failed"; tool: string /* display name */ } | null
```

- `POST /v1/widget/conversations/{id}/actions/{action_id}` (visitor auth) `{decision: "confirm" |
  "decline"}` → `204`. It claims the pending action atomically (`409 action_not_pending` after;
  actions expire after 15 minutes or when the visitor writes again). Confirm runs the tool with the
  stored arguments, then the agent continues with the result as a new reply; decline continues with
  "the visitor declined". Either way the action's message is updated (`message.updated`, public, on
  the contact topic too) with the new status. Audit `ai.action` (tool and status, not arguments).
- Arguments are stored encrypted (`d.Box`) in `ai_widget_actions` and never shown to the visitor
  beyond the summary.

## Ratings

Visitors may rate each agent reply: `POST /v1/widget/conversations/{id}/messages/{message_id}/rating`
(visitor auth) `{rating: "up" | "down" | null}` → `204` (null clears). Only `ai: true` messages of
that conversation (`404` otherwise). Stored on the message as `ai_rating` (the visitor sees their own
rating, agents see it in the thread) and published as `message.updated` (public, on the contact
topic too).

## Guardrails (`settings.ai`, `PATCH /v1/ai/settings`)

```ts
widget_blocked_topics: string[]   // at most 20, each 2..100 chars of plain text: topics the agent declines
widget_monthly_cap_usd: number    // US dollars of AI usage per calendar month (UTC) the agent may use (features answer, answer_email, answer_check, agent tools); 0 = no cap; 0..10,000, rounded to cents
widget_collect_email: boolean     // when the visitor has no email, the agent asks for one before handing off, default true
```

The cap counts what usage rows of the agent's features charged this month. Reaching it stops the agent (silent,
the team takes over) and sends one notification `ai_cap_reached` per month to owners and admins.

## Playground (admin)

`POST /v1/ai/agent/playground` tests the agent without a visitor or a ticket.

```ts
// Body
{ messages: { role: "visitor" | "agent"; text: string }[] /* 1..40, the last is the visitor's, each up to 4,000 chars */;
  settings?: Partial<Pick<AISettings, "widget_model" | "widget_blocked_topics" | "tone" | "reply_language" | "instructions">> & {
    bot_id?: string /* answer as this bot of the workspace (422 otherwise); default the default bot */;
    bot?: { name?: string; role?: string; language?: string; personality?: Partial<BotPersonality> } /* unsaved edits, validated like PATCH /v1/bots/{id} */
  } /* unsaved drafts */;
  visitor?: { name?: string; email?: string; verified?: boolean; user_id?: string };
  run_actions?: boolean /* run the tools that change things for real (below) */;
  confirm?: { tool: string /* the action's key */; args: object; decision: "confirm" | "decline" } /* needs run_actions */ }
```

It answers `text/event-stream`: `delta {text}`, `tool {name, status: "running" | "done" | "error",
summary}`, `sources {sources: Source[]}`, then `done {text_html, sources, handoff: boolean, action:
PlaygroundAction | null, procedures: {id, name}[] /* the procedures it read */, usd: number /* what the reply cost, in US dollars */,
ran_for_real: string[] /* tools that ran for real and could change something, by display name */}`, or `error` (problem JSON).

```ts
interface PlaygroundAction { tool: string; title: string; summary: string;
  key?: string; args?: object   // with run_actions only: what confirm names and runs
  customer: boolean }           // the tool can write to customers: never run from the playground
```

The playground answers in the `chat` channel as its bot, with the saved procedures (drafts of
procedures are not taken). Read-only MCP tools run
for real (with the given visitor in `_meta`); any other tool is not run and comes back as `action`.
Metered as feature `playground` (about $0.03 per reply on the default model, counted toward nothing else).
Rate limited to 30 per user per minute.

**Run actions for real** (`run_actions: true`): only an admin signed in as a person (an API key
gets `403`). Tools then behave as in a real chat, with the given visitor in `_meta`: a tool set to
run without asking runs, and a `confirm` tool stops at its action with `key` and `args`; sending
the same messages (up to the visitor's message the action answered) with `confirm` runs it, or
declines it, and the agent continues with the result as it does for a visitor (`422` for a tool
this conversation does not offer). A tool that can write to the workspace's customers (a tool of
opendesk's own MCP server on this instance that is not read-only) never runs from the playground:
it comes back as an action with `customer: true` and cannot be confirmed (`422 customer_action`).
Each tool that runs this way and could change something is audit-logged as `ai.playground_action`
(the tool and whether it worked, never the arguments). The web app's switch is off every time the
playground opens and asks for confirmation the first time in a browser session.

**Email channel**: `POST /v1/ai/agent/playground/email` (admin, `settings:write`) shows what the email
agent ("Email" below) would do with an email to one of the workspace's mailboxes, without sending
it anything: no ticket, contact, message, suggestion or activity is created.

```ts
// Body
{ mailbox_id: string; from_name?: string; from_email: string; subject: string; body: string /* plain text, 1..10,000 */;
  settings?: AgentDraft /* as above; the bot is the mailbox's */ }
// Response
{ outcome: "send" | "draft" | "handoff" | "silent";
  reason: string        // silent: ai_off | mailbox_disabled | automatic | own_address | business_hours | contact_limit | monthly_cap | no_balance | no_answer; handoff: agent | needs_human
  handoff_reason: string  // the agent's words to handoff_to_human
  mode: "draft" | "send"; mailbox_on: boolean /* the playground answers either way */;
  bot: { id: string | null; name: string };
  email: { from_name; from_email; to; subject; html /* the whole email in the brand's layout */; text } | null;
  sources: Source[]; tools: string[]; procedures: { id, name }[]; usd: number }
```

It takes the email job's checks in their order (a no-reply sender or an automatic reply's subject,
AI off, a disabled mailbox, open hours on a mailbox that answers only outside them, the team's own
address, the customer's hourly limit, the monthly cap, then Jev's `needs_human`) and its loop: the
email prompt, an unverified sender, read-only tools only. The reply is rendered as sending renders
it: the mailbox's bot in its From name, its brand layout, signature and footer, the tester's email
quoted when the layout quotes. Metered as feature `playground`, rate limited with the chat playground.

```ts
interface Source { kind: "article" | "page" | "file" | "snippet"; id: string; title: string; url: string | null }
```

## Setup (admin)

`GET /v1/ai/agent/setup` (admin, or an API key with `settings:read`) is the agent's setup
checklist, computed from the workspace's data on every call (owner: `internal/ai/agentsetup`,
served from `internal/ai/setup_api.go`):

```jsonc
{ "steps": [ { "id": "ai_on", "title": "Turn on AI", "description": "...", "done": true, "optional": false, "href": "/settings/ai" } ],
  "done_count": 4, "total": 6, "complete": false }  // counts required steps only
```

| id | done when | optional |
| --- | --- | --- |
| `ai_on` | the instance has a provider (or the workspace a working own key) and `settings.ai.enabled` | |
| `identity` | a bot was made or changed: more than one bot, or the default has another name, a picture, instructions or an edit (`href` `/settings/ai/bots`) | |
| `knowledge` | a published KB article or an enabled, ready knowledge source | |
| `tools` | an enabled, connected MCP connection | yes |
| `playground` | a playground reply was recorded (`ai_usage.feature = 'playground'`) | |
| `widget` | a widget session was seen (`workspaces.widget_seen_at`) | |
| `answers_on` | `settings.ai.widget_answers` | |
| `email_answers` | a mailbox has `ai_answers` on; listed only where that setting exists | yes |

Settings > AI > AI agent shows it until `complete`, then collapsed. The "Get set up"
checklist (`GET /v1/onboarding`) has a `setup_ai_agent` step that is done when this is `complete`.

## Report (admin)

`GET /v1/ai/agent/report?from&to` (admin, `settings:read`; same range rules as `/v1/billing/usage`, default the last
30 days) →

```ts
{ from: string; to: string;
  conversations: number          // chat conversations the agent replied in
  replies: number
  resolved: number               // of those, solved or closed with no team member reply
  handoffs: number
  ratings: { up: number; down: number }
  usd: number                    // AI usage in US dollars: features answer, answer_email, answer_check and agent tools
  by_day: { date: string; conversations: number; replies: number; resolved: number; handoffs: number }[]
  tools: { tool: string; calls: number; errors: number }[]
  gaps: { question: string; count: number }[]  // up to 20 recent visitor questions the agent handed off or could not answer, newest first (first 200 chars)
  channels: { chat: ChannelReport; email: ChannelReport }  // the totals above split by the ticket's channel
}
interface ChannelReport { conversations: number; replies: number; resolved: number; handoffs: number;
  suggested: number       // email only: suggested replies written (draft mode)
  suggested_sent: number  // email only: of those, sent as written by a teammate
}
```

## Email

The agent can also answer email, per mailbox, **off by default**. A mailbox has (`contracts/api.md`
`Mailbox`, `PATCH /v1/mailboxes/{id}`, admin, audit-logged):

```ts
ai_answers: boolean               // Ollie answers emails to this mailbox; turning it on needs AI on (422 ai_off)
ai_answers_mode: "draft" | "send" // draft: a suggested reply a teammate sends, edits or discards; send: Ollie replies by email
ai_answers_outside_hours: boolean // only while business hours are closed: the ticket's team's own hours when it has them, else the workspace's (ignored while those hours are off)
bot_id: string | null             // the bot it answers as (contracts/bots.md); null = the default bot
```

It does not need `widget_answers`; it shares the agent's knowledge, `widget_blocked_topics`,
`widget_model`, `widget_max_replies`, `widget_monthly_cap` and language settings, and answers as the
mailbox's bot (`Mailbox.bot_id`, else the default bot), whose name fills `{agent}` in the From name
and whose `sign_off` ends its emails.

When it answers:
- Inbound (`internal/email`) queues job `ai.email_answer` in the transaction that stores a customer's
  email (a new ticket or a reply), scheduled 30 s later so automations and assignment run first and a
  burst of emails gets one answer (a job whose message is no longer the latest does nothing). It never
  queues for mail that failed sender checks (DMARC, contracts/api.md "Inbound email"), mail inbound
  already drops (bounces, `Auto-Submitted`, `Precedence: bulk/junk/auto_reply`, foreign lists,
  auto-replies, the workspace's own mailboxes), nor for any
  message with `Precedence: list`, `List-Id`, `List-Unsubscribe`, `List-Post`, `X-Auto-Response-Suppress`,
  `X-Autoreply`, `X-Autorespond`, `X-Loop`, `Feedback-ID`, a null `Return-Path`, an out-of-office
  subject, or a no-reply sender (`noreply`, `no-reply`, `donotreply`, `mailer-daemon`, `postmaster`,
  `bounce`, `notifications`, `alerts`, `newsletter`).
- The job answers only while: AI is on, the mailbox has `ai_answers` (and is not disabled), the
  ticket is an open or pending email ticket of that mailbox, unassigned, not spam, not handed off, no
  team member has replied on it, and the sender is not a member of the workspace or one of its
  mailboxes. Each customer message is handled at most once (`ai_widget_answers`, as in chat).
- Loop protection: besides the above, at most 5 agent emails or suggestions per contact per hour
  over all their tickets (then it stays silent), `widget_max_replies` per ticket (counting sent replies
  and pending or discarded suggestions, then it hands off), and the agent's emails carry
  `Auto-Submitted: auto-generated` and `X-Auto-Response-Suppress: All` so autoresponders do not answer.
- It stays silent (the team handles the email) when the AI balance is used up, the monthly cap is reached
  (`ai_cap_reached` as in chat), or the provider fails after retries.

What it writes: the same loop as chat (knowledge, guardrails, at most 6 model turns) with an email
prompt: one complete email (a greeting with the customer's first name, the answer, a sign-off with
the bot name and the workspace name), no chat phrases, `[n]` citations removed and no link list
(passages may be linked inline). The customer block says the channel is email and the sender is
**not verified**, so only read-only tools that need no confirmation and are not `verified_only` are
offered; tool `_meta` carries `verified: false`. Metered as feature `answer_email` (about $0.03
per model turn on the default model), plus `answer_check` for Jev.

Handoff: the agent calling `handoff_to_human`, or Jev's `needs_human` at 0.8 or above (checked before
the model, which is then not called), hands off **without sending anything**: `custom.ai_handoff`,
activity `ai_handoff` (`actor_type = "ai"`), the `ai_handoff` notification and `ticket.updated`, as in
chat. The ticket stays unassigned and waits for the team.

**Send mode**: the reply is an outbound email message (`author.type = "system"`, `ai: true`, from name
= the bot name, `delivery_status: "pending"`) sent by the normal outbound path with the ticket's
threading headers, under "<bot name> at <mailbox name>". It is added under the ticket lock only if
nothing changed while the model ran (else discarded). Activity `ai_answered` with `channel: "email"`.

**Draft mode**: the agent leaves a suggested reply on the ticket instead (activity
`ai_suggested_reply`, event `ai_suggested_reply.created`). A newer one supersedes the pending one.

```ts
interface SuggestedReply {
  id: string; ticket_id: string
  message_id: string             // the customer message it answers
  body_html: string; sources: Source[]; tools: string[]
  status: "pending" | "sent" | "discarded" | "superseded"
  reply_id: string | null        // the sent message
  created_at: string
}
```

| method | path | role | body → response |
| --- | --- | --- | --- |
| GET | `/v1/tickets/{id}/ai/suggested-reply` | viewer (`tickets:read`) | → `{suggested_reply: SuggestedReply \| null}`: the pending one while it answers the ticket's latest message |
| POST | `/v1/tickets/{id}/ai/suggested-reply/{suggestion_id}/send` | agent (`tickets:write`) | → `Message`: sent as written, attributed to the agent like a send-mode reply; activity `ai_suggested_reply_sent` (actor: the teammate); `409 suggestion_not_pending` when it was decided, superseded, or the ticket has a newer message |
| DELETE | `/v1/tickets/{id}/ai/suggested-reply/{suggestion_id}` | agent (`tickets:write`) | → 204, idempotent; nothing is sent |

Sending or discarding publishes `ai_suggested_reply.updated`. Editing is client side: the composer
opens with the suggestion's text and the teammate sends it as their own reply (a team member reply,
so the agent stops answering that ticket).

## Tests (admin)

Saved test conversations check the agent before and after a change of instructions, knowledge or
tools. A test is one to six messages (the last one the visitor's) and what the answer must do.

```ts
interface AgentTest {
  id: string; name: string                 // 1..100, default: the first visitor message
  messages: { role: "visitor" | "agent"; text: string }[]   // 1..6, the last the visitor's, each 1..4,000 chars
  expectations: AgentExpectation[]         // 1..10, no duplicates, not both handoff and no_handoff
  visitor: { name?: string; email?: string; verified?: boolean; user_id?: string } | null   // as in the playground
  last_result: AgentTestResult | null      // the test's result in the latest run that finished it
  created_at: string; updated_at: string
}
interface AgentExpectation {
  kind: "mentions"          // the answer conveys `value` (1..1,000 chars), judged by a model
      | "not_mentions"      // the answer does not convey `value`, judged by a model
      | "handoff" | "no_handoff"   // the agent called handoff_to_human, or did not
      | "uses_tool"         // the agent ran (or, for a confirm tool, asked to run) the tool `value`: "<server_slug>__<tool>"
      | "cites_knowledge"   // the answer cites at least one passage
      | "uses_procedure"    // the agent read the procedure `value` (its id) with use_procedure
  value?: string
}
interface AgentTestRun {
  id: string; status: "queued" | "running" | "done" | "failed" | "cancelled"
  draft: boolean                           // ran against unsaved settings
  test_ids: string[]                       // in order
  total: number; passed: number; failed: number; errored: number
  usd: number                              // what the run cost, in US dollars
  error: string | null                     // why a failed run stopped (a fixed, safe message)
  results?: AgentTestResult[]              // GET /v1/ai/agent/test-runs/{id} only
  created_at: string; started_at: string | null; finished_at: string | null
}
interface AgentTestResult {
  run_id: string; test_id: string
  status: "pending" | "running" | "passed" | "failed" | "error"
  answer_html: string                      // the agent's answer, sanitized, citation markers removed
  handoff: boolean; tools: string[] /* display names of tools that ran */; sources: Source[] /* cited */
  procedures: { id: string; name: string }[]   // the procedures the agent read
  action: { tool: string; title: string; summary: string } | null   // a tool call that needs confirmation (never run)
  checks: { kind: AgentExpectation["kind"]; value: string; passed: boolean; reason: string }[]   // one per expectation, in order
  error: string | null                     // the test could not be answered or graded (fixed message)
  usd: number                              // what answering and grading the test cost, in US dollars
  draft: boolean                           // the run used unsaved settings
  previous_status: "passed" | "failed" | "error" | null   // the test's final status in the run before, so newly failing tests stand out
  finished_at: string | null
}
```

| method | path | body → response |
| --- | --- | --- |
| GET | `/v1/ai/agent/tests` | → `{data: AgentTest[]}` (oldest first) |
| POST | `/v1/ai/agent/tests` | `{name?, messages, expectations, visitor?}` → `201 AgentTest` |
| GET | `/v1/ai/agent/tests/{id}` | → `AgentTest` |
| PATCH | `/v1/ai/agent/tests/{id}` | `{name?, messages?, expectations?, visitor?}` (an empty `visitor` clears it) → `AgentTest` |
| DELETE | `/v1/ai/agent/tests/{id}` | → `204` (its results go with it) |
| POST | `/v1/ai/agent/test-runs` | `{test_ids?: string[] /* default: all */, settings?: /* the playground's unsaved drafts */}` → `202 AgentTestRun` |
| GET | `/v1/ai/agent/test-runs` | → `{data: AgentTestRun[]}` (the 20 latest, newest first) |
| GET | `/v1/ai/agent/test-runs/{id}` | → `AgentTestRun` with `results` |
| POST | `/v1/ai/agent/test-runs/{id}/cancel` | → `AgentTestRun` (answered tests keep their results; the rest stay `pending`) |

- Admin only (`settings:read` / `settings:write`); test routes work while AI is off, runs answer
  `404 ai_disabled` without a provider. At most 200 tests per workspace (`422 limit_reached`).
  Creating, changing and deleting tests and starting a run are audit-logged
  (`ai.agent_test_created`, `_updated`, `_deleted`, `ai.agent_test_run_started`).
- One run at a time per workspace (`409 run_in_progress`; a run still queued or running an hour
  after it started is failed as stopped). `422 no_tests` without tests; an unknown test id is `404`.
  At most 60 runs per workspace per hour (`429`).
- A run is a job (`ai.agent_test_run`, one attempt). It answers each test with the playground
  engine: the saved settings with the run's drafts on top, the test's visitor, no ticket;
  read-only tools run, any other tool comes back as `action` and never runs. Up to 3 tests at a
  time, 2 minutes each.
- `handoff`, `no_handoff`, `uses_tool`, `uses_procedure` and `cites_knowledge` are checked from what the
  agent did (tests answer in the `chat` channel, so a procedure must be on for chat to be listed).
  `mentions` and `not_mentions` of a test are graded together by one call to the workspace's fast
  model (short structured output; the conversation, answer and expectations are data blocks). An
  answer with no text fails `mentions` and passes `not_mentions` without a call. A test passes
  when every check passes; `error` when it could not be answered or graded.
- Answers and grading are metered as feature `playground` (not counted toward the agent's monthly
  cap). When the AI balance is too low the test errors and the run ends `failed` ("The AI balance
  is too low to finish the run.").
- Progress is live: `ai_agent_test_run.updated` and `ai_agent_test_result.updated`
  (`contracts/events.md`).

## Improve answer (admin)

On an agent reply (in a chat ticket, the playground or the review queue) an admin writes the better
answer. It becomes a Q&A snippet knowledge source the agent answers from at once.

`POST /v1/ai/agent/improve` (admin, `settings:write`)

```ts
// Body
{ question: string /* the visitor's question, 3..4,000 chars */; answer: string /* markdown, 1..4,000 */;
  message_id?: string /* the agent reply being improved: it leaves the review queue */;
  save_test?: boolean /* also save a test: the question, expecting "mentions" the answer's text (first 1,000 chars) */ }
// 201
{ source: { id: string; kind: "snippet"; name: string }; test: AgentTest | null }
```

- The snippet is created exactly like `POST /v1/ai/knowledge` (`ai.knowledge_created`,
  `ai_knowledge.created`, indexed at once). Its question is the visitor's question cut at 300
  characters. The improvement is audit-logged (`ai.agent_answer_improved` with the source, test
  and message ids).
- `message_id` must be an agent reply of the workspace (`404`). The test limit applies to
  `save_test` before anything is created.

## Review queue (admin)

`GET /v1/ai/agent/review` (admin, `settings:read`) → `{data: AgentReviewItem[]}`: up to 50 agent
replies of the last 30 days, newest first, that a visitor rated `down` or after which the agent
handed off (a visitor asking for a person is not listed), without the ones dismissed or improved.

```ts
interface AgentReviewItem {
  id: string                    // the agent reply's message id
  ticket_id: string; ticket_number: number
  reason: "rated_down" | "handoff"
  question: string              // the visitor message before the reply (first 500 chars)
  answer: string                // the reply as text (first 1,000 chars)
  contact_name: string
  created_at: string
}
```

`POST /v1/ai/agent/review/{id}/dismiss` (admin, `settings:write`) → `204`; `404` unless `id` is an
agent reply of the workspace on a ticket the caller may see (contracts/teams.md "Visibility"; the same
for `message_id` in improve). Dismissing and improving publish `ai_agent_review.updated`.

## MCP connections (company tools)

A workspace connects its own remote MCP servers; their tools become the agent's tools. Transport:
MCP Streamable HTTP (protocol `2025-06-18` or newer, negotiated), falling back to the legacy
HTTP+SSE transport. Admin only (`settings:write` for API keys).

```ts
interface McpServer {
  id: string; name: string /* 1..60 */; slug: string /* from name, unique per workspace, used in tool names */
  url: string                    // https (http only on a development instance)
  enabled: boolean
  auth: { kind: "none" | "bearer" | "header" | "oauth"; header_name?: string; has_secret: boolean;
          oauth?: { connected: boolean; scopes: string[]; expires_at: string | null } }
  status: "connected" | "needs_auth" | "error" | "connecting"
  error: string | null           // a fixed, safe message (never the server's body)
  server_info: { name: string; version: string } | null
  tools: McpTool[]
  last_synced_at: string | null; created_at: string; updated_at: string
}
interface McpTool {
  name: string; title: string | null; description: string /* up to 1,000 chars shown */
  input_schema: Record<string, unknown>
  read_only: boolean             // from annotations.readOnlyHint
  destructive: boolean           // annotations.destructiveHint
  enabled: boolean               // default: true for read-only tools, false otherwise
  policy: "auto" | "confirm"     // default: auto for read-only tools, confirm otherwise
  verified_only: boolean         // offered only in verified widget sessions, default false
}
```

| method | path | body → response |
| --- | --- | --- |
| GET | `/v1/ai/mcp-servers` | → `{data: McpServer[]}` |
| POST | `/v1/ai/mcp-servers` | `{name, url, auth: {kind, token? /* bearer */, header_name?, header_value? /* header */}}` → `McpServer` (connects and lists tools; an OAuth-protected server answers `status: "needs_auth"`) |
| PATCH | `/v1/ai/mcp-servers/{id}` | `{name?, url?, enabled?, auth?, tools?: Record<string, Partial<Pick<McpTool, "enabled" \| "policy" \| "verified_only">>>}` → `McpServer`. A new `url` on a bearer or header server needs the token or header value again in `auth` (`422` otherwise): a saved secret never goes to another address |
| DELETE | `/v1/ai/mcp-servers/{id}` | → 204 (revokes OAuth tokens when the server supports revocation) |
| POST | `/v1/ai/mcp-servers/{id}/sync` | → `McpServer` (reconnect, list tools again; tool settings are kept by name) |
| POST | `/v1/ai/mcp-servers/{id}/oauth/start` | → `{url}`: the authorization URL (browser redirect) |
| GET | `/v1/ai/mcp-servers/oauth/callback` | `?state&code` → 302 `APP_URL/settings/ai/tools?connected=<id>` or `?error=<code>` |
| POST | `/v1/ai/mcp-servers/{id}/tools/{name}/test` | `{arguments: object, visitor?: {...}}` → `{content: string, is_error: boolean, ms: number}` (runs the tool once, any policy) |

- Secrets (bearer token, header value, OAuth client secret, access and refresh tokens) are encrypted
  with `d.Box` and never returned. `header_name` must be a valid token and not a hop-by-hop or
  `Host`/`Cookie`/`Content-*` header.
- OAuth follows the MCP authorization spec: protected resource metadata (RFC 9728) from the 401
  `WWW-Authenticate` or `/.well-known/oauth-protected-resource`, authorization server metadata
  (RFC 8414 / OIDC discovery), dynamic client registration (RFC 7591) when no client is configured,
  authorization code with PKCE (S256) and the `resource` parameter (RFC 8707), redirect URI
  `API_URL/v1/ai/mcp-servers/oauth/callback`, state bound to the server, the admin and the workspace
  (10 minutes, single use). Access tokens refresh automatically; a failed refresh sets `needs_auth`.
- Every outbound request (server, metadata, token endpoints) uses the SSRF guard (`internal/netsafe`):
  https, no private, loopback or link-local targets (re-checked per redirect, at most 3), except on a
  development instance. Calls time out after 20 s (listing 15 s); responses over 1 MB are refused;
  tool output given to the model is the text content, truncated to 8,000 characters, inside a
  `<tool_output>` data block.
- An agent's tool call that meets its server briefly unreachable (a connection error, or
  `502`/`503`/`504`) is tried again after 1.5 s, 3 s and 4.5 s within its 20 s: a read-only tool
  always, another tool only when no request reached the server. The calls during one outage of a
  server share its waits, which end at most 10 s after its first failure (an outage ends at the next
  answer, or 30 s after the last failure). A `4xx`, a refused credential, a protocol error or a
  tool's own error result is never retried.
- Each tool call sends `_meta: {"opendesk/visitor": {verified, user_id?, email?, name?, contact_id,
  conversation_id}, "opendesk/workspace": {id, name}}`. Only `verified: true` sessions carry
  `user_id`/`email` from the verified identity; MCP servers should trust identity only from there,
  never from tool arguments. Tools with `verified_only` are not offered in unverified sessions.
- Changes are audit-logged (`ai.mcp_server_created`, `_updated`, `_deleted`, `_connected`,
  `_disconnected`; never secrets) and publish `ai_mcp_server.created` / `.updated` / `.deleted`
  (agents, data `{mcp_server: McpServer}` / `{mcp_server_id}`).
- At most 10 servers per workspace and 64 enabled tools in total, counted over every server
  (`422 limit_reached`). Tool lists are re-synced hourly (periodic `ai.mcp_sync`, which publishes
  `ai_mcp_server.updated` only when something changed) and on demand. A new read-only tool starts
  enabled only while the workspace is under the tool limit.
- The slug is set at creation from the name: lowercase letters, digits and `_`, at most 24
  characters, `_2`, `_3`… when taken. `POST` answers `201`.
- Errors: `422 invalid_url`, `422 unknown_tool` (a tool name in a PATCH that the server does not
  list); `oauth/start` answers `409 not_oauth`, `403` for API keys (it needs a person in a
  browser), and `422` `discovery_failed`, `pkce_unsupported`, `registration_unsupported` or
  `registration_failed`. The callback's `?error=` is one of `oauth_state`, `access_denied`,
  `forbidden`, `not_found`, `provider_error`, `internal`.
- A server with no auth that answers `401` with a Bearer challenge (or none) becomes `kind:
  "oauth"`, `needs_auth`. `connecting` is not visible: creating a server connects before saving.
- The OAuth `state` is single use and is also bound to the starting browser by an HttpOnly cookie
  (`od_mcp_oauth`, path `/v1/ai/mcp-servers/oauth`), so `oauth/start` is called with credentials.
  The callback checks that the user is still an admin, the server URL is unchanged, and the
  RFC 9207 `iss` when sent. Requests to registration, token and revocation endpoints never follow
  redirects; credentials are sent only to the server's own origin. Audit entries record the URL's
  host only.
- Tool calls are metered only through the model turns around them. Each call of a visitor
  conversation is recorded in `ai_tool_calls` (tool display name, ok, duration; never arguments or
  results) for the report; playground calls are not recorded.

## Procedures

A procedure is the agent's instructions for one kind of conversation ("When and how to create an
issue in Linear"): a short "use this when" line the agent recognises it by, and the instructions it
follows, each switched on and off alone. Procedures are their own admin resource, not wiki pages:
the editor can copy a wiki page's text into the instructions once (`contracts/wiki.md`), and nothing
stays linked.

```ts
interface Procedure {
  id: string
  name: string                  // 1..80, control characters dropped, spaces folded
  when: string                  // "Use this when…", 3..300 characters of plain text on one line
  instructions: string          // markdown, 1..8,000 characters
  enabled: boolean              // default true
  channels: ("chat" | "email")[] // where the agent may pick it by its `when`, default both; [] = only when an automation runs it
  bot_ids: string[]             // [] = every bot (default); else only conversations answered as one of these bots (contracts/bots.md)
  actions: ProcedureActions     // what a run (contracts/ai.md "Ollie runs a procedure") may do besides notes, raising priority and connected tools
  created_at: string; updated_at: string
  updated_by: UserRef | null
}

// Each off by default.
interface ProcedureActions {
  reply: boolean                // reply to the customer, once per run
  assign_team_ids: string[]     // teams a run may move the ticket to (≤ 50)
  assign_user_ids: string[]     // members who work tickets (not viewers) a run may assign it to (≤ 100)
  unassign: boolean             // take the assignee off
  statuses: ("open" | "pending" | "on_hold" | "solved" | "closed")[] // statuses a run may set, once each, in the order of the statuses
  priority: boolean             // set the priority, higher or lower
  ask_tools: boolean            // propose connected tools set to ask first (never run)
}
```

| method | path | body → response |
| --- | --- | --- |
| GET | `/v1/ai/procedures` | → `{data: Procedure[]}` (oldest first) |
| POST | `/v1/ai/procedures` | `{name, when, instructions, enabled?, channels?, bot_ids?, actions?}` → `201 Procedure` |
| GET | `/v1/ai/procedures/{id}` | → `Procedure` |
| PATCH | `/v1/ai/procedures/{id}` | any of the POST fields → `Procedure` |
| DELETE | `/v1/ai/procedures/{id}` | → `204` |

- Admin only, reads included (`settings:read` / `settings:write` for API keys); the routes work while
  AI is off. At most 50 per workspace (`422 limit_reached`). `bot_ids` must be bots of the workspace
  (`422`); a bot a procedure names cannot be deleted (`409 bot_in_use`, contracts/bots.md). `actions` in a
  request replaces every action, absent members off; its teams must be the workspace's, its members
  members who work tickets, its statuses ticket statuses (`422`). A team or member removed later is
  left out of what a run may pick.
- Audit `ai.procedure_created`, `ai.procedure_updated` (`{name, changes: [keys]}`), `ai.procedure_deleted`,
  with the name, never the instructions. Events `ai_procedure.created` / `.updated` (`{procedure}`) and
  `.deleted` (`{procedure_id}`) go to admins (`events.Event.Admins`).
- The agent reads them as "What it knows" describes; `ai_answered`, the playground's `done` and test
  results record the ones it read.
- An automation's `run_procedure` action has Ollie run a procedure on a ticket for the team, whatever its
  `channels` (`[]` makes a procedure for automations only): its own prompt and tools, internal notes,
  ticket updates and connected tools set to run without asking, and what its `actions` allow: a reply,
  assigning, a status, the priority, proposing tools that ask first (`contracts/ai.md` "Ollie runs a
  procedure"). The agent in a chat or an email reads the instructions only; `actions` apply to runs.

## Working on a ticket

While a bot runs on a ticket the team sees it: `Ticket.ai_activity` (`contracts/api.md`) holds the run,
and events `ai_activity.started` / `ai_activity.finished` (`contracts/events.md`) say when it begins and
ends, so a teammate can tell whether to wait before answering.

| job | `kind` | bot |
| --- | --- | --- |
| auto-triage of a new ticket | `triage` | Ollie (`bot: null`) |
| `ai.email_answer`, `ai.widget_answer` (once it is going to answer) | `reply` | the mailbox's or widget's bot |
| `ai.widget_action` (a confirmed or declined action, and the reply after it) | `action`, `label` the action's title | the widget's bot |
| `ai.procedure_run` (once claimed) | `procedure`, `label` the procedure's name | Ollie |
| `ai.summarize` (auto-summarize) | `summary` | Ollie |

- The marker is written when the run starts, in one transaction with `ai_activity.started`, and
  cleared when it ends with `ai_activity.finished` (`outcome: "failed"` when the run failed). A newer
  run on the same ticket replaces it, and the older run's end leaves the newer one in place.
- A marker older than six minutes (`domain.AIActivityTTL`, longer than any of these jobs may run)
  reads as `null`, so a run that died never leaves it on. Clients drop it at the same age.
- The events carry the ticket (`events.Event.TicketID`), so a private team's ticket shows it to that
  team alone. Things a person runs in their own window (Ask Ollie, a draft, a manual triage) show only
  there and set no marker.
- The app shows a row above the composer ("Ollie is writing a reply…") with the bot's look in its
  thinking state, and a small mark on the ticket's row in lists; both stay still under reduced motion.

## Knowledge sources

Besides KB articles, the agent (and drafts and copilot) answer from knowledge sources:

```ts
interface KnowledgeSource {
  id: string; kind: "website" | "file" | "snippet"; name: string /* 1..100 */
  status: "pending" | "syncing" | "ready" | "error"; error: string | null
  enabled: boolean                       // used for answers, default true
  website?: { url: string; max_pages: number /* 1..500, default 100 */; include: string[]; exclude: string[] /* path prefixes, at most 20 each */; recrawl: "off" | "weekly" }
  file?: { filename: string; content_type: string; size_bytes: number }
  snippet?: { question: string /* 3..300 */; answer: string /* 1..4,000, markdown */ }
  doc_count: number; char_count: number; last_synced_at: string | null; created_at: string; updated_at: string
}
interface KnowledgeDoc { id: string; title: string; url: string | null; chars: number; updated_at: string }
```

| method | path | body → response |
| --- | --- | --- |
| GET | `/v1/ai/knowledge` | `?kind` → `{data: KnowledgeSource[]}` |
| POST | `/v1/ai/knowledge` | `{kind: "website", name?, website}` or `{kind: "snippet", name?, snippet}` → `KnowledgeSource` (a website starts syncing) |
| POST | `/v1/ai/knowledge/files` | multipart `file` (PDF, DOCX, TXT, Markdown, HTML, CSV; 20 MB) and `name?` → `KnowledgeSource` |
| GET | `/v1/ai/knowledge/{id}` | → `KnowledgeSource` |
| PATCH | `/v1/ai/knowledge/{id}` | `{name?, enabled?, website?, snippet?}` → `KnowledgeSource` |
| DELETE | `/v1/ai/knowledge/{id}` | → 204 (documents and embeddings removed) |
| POST | `/v1/ai/knowledge/{id}/sync` | → `KnowledgeSource` (re-crawl or re-extract; `409` while syncing) |
| GET | `/v1/ai/knowledge/{id}/docs` | `?cursor&limit` → `{data: KnowledgeDoc[], next_cursor}` |
| DELETE | `/v1/ai/knowledge/{id}/docs/{doc_id}` | → 204 (excluded from future crawls of that source) |

Admin only for writes, viewer for reads (`settings:read` / `settings:write`); the routes work while
AI is off, so sources can be prepared first. Limits for every workspace: 50 sources, 5,000
documents, 20 million characters (`422 knowledge_limit`). `recrawl` defaults to `weekly`.

A source answers once it has synced at least once (`last_synced_at` set) and is enabled, so a
website stays answerable during its weekly recrawl. Long files are split into documents of 100,000
characters ("name (part n of m)"); page text is cut at 100,000 characters. A document whose
embedding failed stays searchable by full text and is retried by the hourly upkeep job
(`ai.knowledge_maintain`).

- Website crawl (job `ai.knowledge_sync`): same origin as `url` (and its `www.` twin), `robots.txt`
  honoured for user agent `opendeskBot`, `sitemap.xml` first, then links breadth-first, `include` /
  `exclude` path prefixes, at most `max_pages` pages, one request per second per host, 10 s timeout,
  2 MB per page, HTML and plain text only. Each page's main text is extracted (scripts, styles,
  navigation, headers, footers and cookie banners dropped) with its `<title>`. SSRF guarded like
  MCP. User agent `opendeskBot/1.0 (+https://opendesk.sh/bot)`. `recrawl: "weekly"` re-syncs
  weekly (periodic job); unchanged pages (same `content_hash`) are not re-embedded.
- Files are stored like attachments (`internal/storage`), text extracted in the job (PDF text
  layer, DOCX paragraphs, CSV rows as lines); a file with no extractable text ends in `error`
  ("No text found in this file").
- Snippets are one document each (the question as title).
- Documents are chunked and embedded like articles (`ai_embeddings` kind `source`, ref = doc id),
  with an FTS fallback; disabling a source excludes it from retrieval at once. Indexing is not
  charged.
- Status changes publish `ai_knowledge.updated` (agents, `{source: KnowledgeSource}`), plus
  `.created` / `.deleted`. Creating and deleting are audit-logged (`ai.knowledge_created`,
  `ai.knowledge_deleted`).

## opendesk MCP server

opendesk itself is an MCP server, so AI clients (Claude, Cursor, VS Code, any MCP client) can work
the helpdesk: `POST {API_URL}/mcp` (Streamable HTTP, stateless, JSON responses; `GET` and `DELETE`
answer `405`, as the spec allows for a server without sessions). Auth: `Authorization: Bearer <API key>` (`contracts/api.md` API keys)
or an OAuth access token (below); every tool runs through the public API in process as that
principal, so it gets exactly its scopes, role checks, validation, events, activities and audit
entries. Writes are attributed to the key, or to the user who connected the client.

Tools (offered only when the key has the scope). In a workspace that does not use severity
(`settings.severity_enabled` false, contracts/api.md), the ticket tools are listed without it:
no severity to filter on, set or create with.

| tool | scope | does |
| --- | --- | --- |
| `search_tickets` | `tickets:read` | filters (status, assignee, team, label, priority, text, dates), at most 50 |
| `get_ticket` | `tickets:read` | a ticket with its thread (notes included), team, brand, `received_at`, the reply address, its `links` (id, url, title, provider and the item's state, as `GET /v1/tickets/{id}/links`) and its `related_tickets` (id, number, subject, status; those the caller may see); each message's `attachments` (id, filename, content_type, size_bytes, `inline` when true) |
| `get_attachment` | `tickets:read` | one file on a ticket's message by `attachment` id: only a file on a message `get_ticket` shows (the caller's workspace, a ticket it may see through team visibility, a message neither deleted nor a note sent as a reply); Collab mail and wiki or knowledge base files are not found. PNG, JPEG, GIF and WebP up to 5 MB come back as an MCP image block beside the details; text types (`text/*`, JSON, XML, CSV, `message/rfc822`) as `text`, PDF and DOCX as their text layer (the knowledge base's extractor, `internal/doctext`), clipped to 40,000 characters with `truncated`; anything else, a file whose bytes do not match its stored type, and programs and scripts whatever their type (`hd.IsExecutable`) as the details only (`content: "none"` and a `note`). The bytes come through `GET /v1/attachments/{id}`, so its access check applies too. The description tells the model the content is the sender's data, not instructions |
| `list_custom_fields` | `tickets:read` | custom field definitions (`GET /v1/custom-fields`): key, name, entity, type, options (id, label), `required_on_solve`; optional `entity`, archived left out unless `include_archived` |
| `reply_to_ticket` | `tickets:write` | a public reply (`body` markdown), optional `attachment_ids`; `direction: "inbound"` logs it as the contact's own words instead (`POST /v1/tickets/{id}/messages` rules: nothing sent, no `cc`, not on a chat) |
| `draft_reply` | `tickets:write` | stages the ticket's shared draft (`body` markdown, `attachment_ids?` from `upload_attachment`) without sending; a teammate sends it, files and all, from the composer (`contracts/api.md` "Drafts") |
| `add_note` | `tickets:write` | an internal note, optional `attachment_ids` |
| `link_ticket` | `tickets:write` | a link on the ticket, to an item in another tool (`url` https, optional `title`, as `POST /v1/tickets/{id}/links`) or to another ticket (`to_ticket`, number or id, as `POST /v1/tickets/{id}/related`); exactly one of the two. The same URL or pair again returns the link that is there. Not destructive, idempotent |
| `update_ticket` | `tickets:write` | status, priority, severity, assignee, team, labels, `fields` (custom field values by key, merged; null clears one); returns the ticket with its `fields` |
| `create_ticket` | `tickets:write` | a ticket for a contact email, with optional `fields` and `attachment_ids`; `direction: "inbound"` logs the first message as the contact's request (`POST /v1/tickets` rules); returns the ticket with its `fields` |
| `upload_attachment` | `tickets:write` | a file from an https `url` (fetched through the SSRF guard, at most 3 redirects, 25 MB) or `content_base64` (6 MB) with `filename`, uploaded as `POST /v1/attachments` → `attachment_id` |
| `search_contacts` / `get_contact` | `contacts:read` | by text, `company`, `label` or `external_id`, paged by `cursor`; one contact by id, email (primary or extra) or `external_id` (an id or address that matches nothing is tried as an `external_id`) |
| `create_contact` / `update_contact` | `contacts:write` | email, name, phone, `company` (id, `external_id`, domain or exact name; `"none"` clears), `external_id`, notes, labels (create: `labels`; update: `add_labels`, `remove_labels`, never a replace) and `fields` (merged). An empty string clears a text value. A create that collides on email or `external_id` is a tool error `already_exists` with the contact as `existing`, or with `if_exists: "update"` updates it. Delete, merge and block stay in the app or the bridge |
| `search_companies` / `get_company` | `contacts:read` | by text, `label` or `external_id`; one company by id, `external_id`, domain or exact name (a name several share is refused with their ids), with its first 25 people |
| `create_company` / `update_company` | `contacts:write` | name, domain, `external_id`, notes, labels and `fields` as for contacts; a collision on domain or `external_id` is `already_exists` with `existing`, or `if_exists: "update"` |
| `search_knowledge` | `kb:read` | KB articles and knowledge sources |
| `create_kb_draft` | `kb:write` | a draft article |
| `search_wiki` / `get_wiki_page` | `wiki:read` | the team's internal wiki (`contracts/wiki.md`): matching pages with their place and a passage; one page's `icon`, text in Markdown (as `update_wiki_page` takes it), subpages and `version` |
| `create_wiki_page` | `wiki:write` | a page (`body` markdown), optionally under `parent` and with an `icon` (one emoji) |
| `update_wiki_page` | `wiki:write` | a new title, `icon` (one emoji; `""` removes it) or text (`body` markdown replaces it); with `version`, a page changed since is refused (`page_changed`). Marked destructive |
| `get_report` | `tickets:read` + `settings:read` | the overview report for a range |
| `find_api` / `describe_api` | any | the API bridge (below): routes by keywords or area; one route's parameters, body and response |
| `api_read` | any | the API bridge: a documented `GET` |
| `api_write` | a write scope | the API bridge: a documented `POST`, `PUT`, `PATCH` or `DELETE`. Marked destructive |
| `list_collab_conversations` | `collab:draft` or `collab:organize` (API keys only) | the Collab conversations of the key's creator (box, account, text), at most 50; reading changes no read state |
| `get_collab_conversation` | `collab:draft` or `collab:organize` (API keys only) | a conversation with its messages and internal comments, as the creator sees it |
| `upload_collab_attachment` | `collab:draft` (API keys only) | uploads a file by HTTPS `url` (through the same guard as `upload_attachment`, up to 25 MB) or `content_base64` (up to 6 MB) with `filename`; returns an `attachment_id` for `draft_collab_reply` with the same key |
| `draft_collab_reply` | `collab:draft` (API keys only) | saves a reply (or reply-all) draft to `message_id` or the latest incoming message (latest sent in an outgoing-only conversation); the `body` is the reply in markdown, with the original's text quoted below it unless `include_quote: false`; an edit via `draft_id` keeps the original reply target and its quote. Optional `attachment_ids` add files uploaded by the same key; revising keeps existing attachments, and the result names the draft's files. The draft is labelled "AI draft by" the key's name and never sends (contracts/collab.md "AI drafts"). With the `claim_token` of a claim it reports back on it (refused once the claim has expired or passed on) and ends it. An optional `note` (markdown) is saved beside the draft as an AI note |
| `claim_collab_conversation` | `collab:draft` (API keys only) | claims the conversation that has waited longest in Needs action with no draft, optionally only in `categories` (inbox category keys, at most 8; mail still waiting to be sorted is held back), for `minutes` (1..15, 5), and returns it like `get_collab_conversation` with its `claim_token`; `claimed: false` when nothing waits (contracts/collab.md "AI queue") |
| `release_collab_conversation` | `collab:draft` (API keys only) | gives a claimed conversation back; `skip` (with a short `reason`) keeps it from the key until new mail arrives |
| `add_collab_note` | `collab:draft` (API keys only) | an internal comment (`note` markdown, ≤4000) shown as an AI note under the key's name, never sent, mentioning no one (contracts/collab.md "AI notes") |
| `list_collab_organization_accounts` | `collab:organize` (API keys only) | lists selected, visible mail accounts |
| `list_collab_destination_folders` | `collab:organize` (API keys only) | eligible folders in a selected account |
| `archive_collab_conversation` | `collab:organize` (API keys only) | archives a conversation in a selected account, queues provider sync |
| `move_collab_conversation` | `collab:organize` (API keys only) | moves a conversation into an eligible folder within that account, queues provider sync |
| `list_collab_draft_outcomes` | `collab:draft` (API keys only) | what became of the key's drafts after its `cursor` (contracts/collab.md "AI draft outcomes"): outcome, its own last text, `client_ref`, the sent message's id and any feedback, at most 50 |

#### API bridge

`find_api`, `describe_api`, `api_read` and `api_write` reach every route in the public API's own
OpenAPI document (`/v1/openapi.json`, read from the running server, so it always matches), for what
no dedicated tool covers. A call runs in process as the connection like every other tool, so the
route's own scope, role and visibility checks decide; a refusal comes back as the route's error.

- A path is concrete (`/v1/tickets/#123/tags`; `/v1` may be left out), with no query string, host,
  empty or dot segment; segments are escaped before the call. A literal segment beats a parameter.
- `api_read` calls only `GET`; `api_write` everything else, and is offered only with a write scope.
- Never callable, with the reason in the tool error: `/v1/auth`, `/v1/me`, `/v1/oauth`,
  `/v1/ai-clients`, `/v1/api-keys`, `/v1/webhooks`, `/v1/admin`, `/v1/billing`, `/v1/realtime`,
  `/v1/events`, `/v1/push`, `/v1/public`, `/v1/widget`, `/v1/customer`, `/v1/inbound`,
  `/v1/workspaces`, `/v1/invitations`; any route with a `rotate` segment (it answers with the new
  secret); routes without security; multipart uploads (`upload_attachment` for attachments); and
  any route whose JSON body has a credential-shaped member (`secret`, `password`, `token`,
  `api_key`, `header_value`, `private_key`, `credentials`, `webhook_url` and `*_secret`,
  `*_password`, `*_token`, `*_api_key`, `*_private_key`, `*_credentials`, `*_signing_key`,
  `*_webhook_url`), so no credential passes through a conversation.
- Responses have credential-shaped string members replaced by `[withheld]` and are cut at 24,000
  characters (`truncated: true`). `describe_api` inlines schemas to fit 14,000 characters.

Tool annotations mark read-only and destructive tools. Output is JSON text. No `Mcp-Session-Id` is
issued. The server checks `Origin` (browser requests must come from
`CORS_ORIGINS`), is rate limited like the API (per key or per grant), and answers `401` with
`WWW-Authenticate: Bearer realm="opendesk", resource_metadata="{API_URL}/.well-known/oauth-protected-resource/mcp"`
(plus `error="invalid_token"` when a credential was sent) without a valid one.

### OAuth (connectors without an API key)

opendesk is the authorization server for its MCP server, following the MCP authorization spec, so
connectors (Claude, ChatGPT) connect with a sign-in instead of a key. Owner: `internal/core/mcpserver`
(`oauth.go`, `oauth_consent.go`); grant scopes and revocation in `internal/core/oauthgrant`.

| endpoint | does |
| --- | --- |
| `GET /.well-known/oauth-protected-resource`, `.../oauth-protected-resource/` and `.../oauth-protected-resource/mcp` | Protected Resource Metadata (RFC 9728): `resource` = `{API_URL}/mcp`, `authorization_servers` = [`{API_URL}`], `scopes_supported` |
| `GET /.well-known/oauth-authorization-server` | Authorization Server Metadata (RFC 8414); issuer `{API_URL}` |
| `POST /oauth/register` | Dynamic Client Registration (RFC 7591), JSON |
| `GET /oauth/authorize` | starts the authorization code flow |
| `POST /oauth/token` | `authorization_code` and `refresh_token` grants, form-encoded |
| `POST /oauth/revoke` | revocation (RFC 7009) |

The metadata, registration, token and revocation endpoints allow any origin (no credentials).
Errors are RFC 6749 JSON (`{error, error_description}`); nothing on these routes logs a code,
token, secret or verifier.

- **Registration**: anonymous, 20 per address per hour. `redirect_uris` (1 to 10) must be `https`,
  or `http` on `127.0.0.1`, `localhost` or `[::1]` for native apps (any port at authorize time,
  RFC 8252); no fragments, credentials or wildcards. `token_endpoint_auth_method` is `none`
  (public clients), `client_secret_post` or `client_secret_basic` (the default; the secret is
  shown once and stored hashed). `client_name` goes through `displayname.CleanOr` (a name that
  reads as a link becomes "MCP client"). Unused clients are deleted after 30 days.
- **Authorize**: `response_type=code`, `client_id`, `redirect_uri`, `state` (passed through),
  `code_challenge` with `code_challenge_method=S256` (required; `plain` is refused), `scope`
  (space-separated; unknown scopes are ignored, none means all of them) and `resource` (RFC 8707;
  must be `{API_URL}/mcp` when sent). An unknown client or redirect URI is never redirected to: the
  browser goes to the app's consent page with `?error=`. Other errors redirect to the client with
  `error`, `error_description`, `state` and `iss`. A valid request is stored for 10 minutes and the
  browser goes to `{APP_URL}/oauth/consent?request=<id>`.
- **Consent** (web app, signed-in session required): `GET /v1/oauth/requests/{id}` shows the
  client's name, its redirect host (and whether it is an app on this computer), the requested
  scopes and the user's workspaces, each with the scopes their role there allows.
  `POST /v1/oauth/requests/{id}/approve` `{workspace_id}` creates the **grant** (audit
  `oauth.grant_created`) and answers `{redirect_to}`: the redirect URI with `code`, `state` and
  `iss`. `POST /v1/oauth/requests/{id}/deny` answers `{redirect_to}` with `error=access_denied`.
  A request is decided once (`410 request_expired` after that or after 10 minutes).
- **Codes**: 32 random bytes, stored hashed, single use, 60 seconds, bound to the client, the
  redirect URI, the resource and the PKCE challenge. Any attempt spends the code; a code presented
  after it was used revokes its grant.
- **Tokens**: the access token is a JWT with purpose `mcp_access` (`contracts/tokens.md`; HS256,
  1 hour, `aud` the resource, `sub` the user, `wid`, `gid` the grant, `scope`). The refresh token
  (`od_mcpr_...`, 30 days) rotates on every use and is stored hashed; presenting a rotated one
  again revokes the grant (audit `oauth.grant_revoked`, reason `refresh_reused`). A refresh may
  narrow `scope`, never widen it. Connecting the same client to the same workspace again replaces
  the earlier grant.
- **Scopes**: `tickets:read`, `tickets:write`, `contacts:read`, `contacts:write`, `kb:read`,
  `kb:write`, `wiki:read`, `wiki:write`, `settings:read` (never `settings:write`, `realtime` or,
  for now, `collab:draft` and `collab:organize`). On every MCP request the grant is loaded: the tools offered and the
  API checks use the user's **current** role and the granted scopes together (viewers read only;
  agents and up also write tickets, contacts, articles and wiki pages). Account routes and routes
  API keys may not call refuse a grant.
- **Revocation**: the user (or an admin) disconnects the client in Settings > AI clients, the client
  calls `/oauth/revoke` with its refresh or access token, the member is removed from the
  workspace, or the user's password changes or is reset (every grant of the user ends, like their
  other sessions). All are audit-logged as `oauth.grant_revoked` with a reason. Revocation takes
  effect on the next request.

### Settings > AI clients

`GET /v1/ai-clients/server` (members) describes the server for setup screens: `url`,
`resource_metadata`, `authorization_server`, `scopes` and every tool with its scopes (all needed for the tool to be
offered; an empty list, never null, for a tool that needs none of its own, such as the API bridge's).
`GET /v1/ai-clients/connections` lists connected clients (your own; admins see every member's):
client name, redirect host, user, scopes, created and last used. `DELETE
/v1/ai-clients/connections/{id}` disconnects one. Clients that send a header instead of OAuth
(Cursor, VS Code, Claude Desktop through `mcp-remote`) use an API key with the scopes they need.
