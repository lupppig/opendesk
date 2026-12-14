# AI

opendesk's AI runs through one provider interface (`internal/ai`). Providers:
`openrouter` (Cloud: one `OPENROUTER_API_KEY` for chat models, Jev and embeddings; defaults
`AI_MODEL=anthropic/claude-sonnet-5.5`, `AI_FAST_MODEL=anthropic/claude-haiku-5.5`),
`anthropic` (defaults `AI_MODEL=claude-sonnet-5-5`, `AI_FAST_MODEL=claude-haiku-4-5-20251001`),
`openai` (any OpenAI-compatible endpoint via `OPENAI_BASE_URL`: OpenAI, Azure, Ollama,
vLLM, LM Studio, so self-hosters can run fully local), or `none`. Unset, `AI_PROVIDER` is
`openrouter` when `OPENROUTER_API_KEY` is set, else `anthropic` with `ANTHROPIC_API_KEY`, else
`openai` with `OPENAI_API_KEY`, else `none`. Embeddings (semantic search, answer retrieval):
`openrouter` (default with an OpenRouter key, `openai/text-embedding-3-small`), `voyage`, `openai`,
or `none` (falls back to Postgres FTS).

OpenRouter (`OPENROUTER_BASE_URL`, default `https://openrouter.ai/api`): chat is
`POST /v1/chat/completions` (OpenAI-compatible, tools supported), embeddings `POST /v1/embeddings`,
the model list `GET /v1/models`, Jev `POST /alpha/decisions`. Every request sends
`provider: {data_collection: "deny"}` so it is routed only to providers that do not retain or train on
prompts, plus the attribution headers `HTTP-Referer: APP_URL` and `X-Title: opendesk`. Prompt caching
uses `cache_control` content parts (honoured by Anthropic models, ignored by others). Each response's
`usage.cost` (USD) is what the call is metered on (`contracts/billing.md`).

When the provider is `none`, `GET /v1/ai/config` reports `enabled: false` and the web app
hides AI controls; every other AI route answers `404 ai_disabled`, except triage, which also runs on
a decision engine alone (below).

Decisions (typed answers with calibrated probabilities: triage, the widget relevance check,
`ai_decide` automation conditions) run through one more interface, `internal/ai/decide`
(`Decider`: Choice, Score and Noul questions, several per call). `DECISIONS_PROVIDER`:
`openrouter` (**Jev** through OpenRouter's Decisions API with `OPENROUTER_API_KEY`, `TYPESAFE_MODEL`
default `~typesafe/jev-latest`), `typesafe` (Jev direct from TypeSafe, `TYPESAFE_API_KEY`,
`TYPESAFE_API_URL` default `https://api.typesafe.ai`, `TYPESAFE_MODEL` default `jev-latest`; the
Vercel AI Gateway works with `TYPESAFE_API_URL=https://ai-gateway.vercel.sh/typesafe` and
`TYPESAFE_MODEL=typesafe-ai/jev`), `llm` (the configured AI provider's fast model answers the same
questions as structured output, with self-reported probabilities and no calibrated confidence) or
`none`. Unset, it is `typesafe` when `TYPESAFE_API_KEY` is set, else `openrouter` when
`OPENROUTER_API_KEY` is set, else `llm` when an AI provider is configured, else `none`. Both Jev
routes send the same request (below) and are the same engine (`jev`). Jev is the
model, not a persona: everything it decides is shown as Ollie. Without a TypeSafe key every feature
keeps working on the LLM path; nothing is gated on Jev.

Every call: `d.Plan.Reserve` → model → `d.Plan.Spend` with the call's real cost (see
`contracts/billing.md`: `Reserve` checks the AI balance covers the call's estimate, priced on the
chosen model). A workspace on its own provider key skips `Reserve` and is recorded at $0
("Provider per workspace" below). Prompts carry only the data the feature needs. Customer content is sent to
the configured provider only; provider responses are not used for training (Anthropic API default;
on OpenRouter, `data_collection: "deny"`). No prompt or completion
text is logged; usage rows store counts only. Workspace admins can turn AI features off
(`settings.ai`).

## Provider per workspace

A workspace runs its AI on the instance's provider (the default; on Cloud, charged to the workspace's AI balance in US dollars)
or on its own key. Owners and admins choose in Settings > AI > General. Kinds:

| kind | key | where calls go |
| --- | --- | --- |
| `openrouter` | an OpenRouter API key | the instance's `OPENROUTER_BASE_URL`, same `data_collection: "deny"` routing and headers |
| `openai` | an OpenAI-compatible base URL and key | `{base_url}/chat/completions`; `base_url` is https on a public address (the SSRF guard used for webhooks and MCP servers: private, loopback and link-local targets refused, checked again at connect time, no redirects, no proxy), except on a development instance, which also allows loopback http. `model` is required |
| `anthropic` | an Anthropic API key | the Anthropic Messages API (`ANTHROPIC_BASE_URL` when set) |

- The key is sealed with `d.Box` (`ai_provider_keys`, one row per workspace) and never returned or
  logged: the API shows the kind, the base URL host and the last 4 characters.
- Routing: with a key, **every LLM call** of the workspace uses it: drafts, summaries, copilot,
  rewrite, translate, KB drafts, LLM triage and the `llm` decision engine, the widget agent and its
  playground, Ollie (the assistant and its connected tools), and the email agent. No call falls back to
  the instance's provider.
- Stays on the instance: **embeddings** (semantic search, retrieval; not charged, as before).
- **Decisions** (triage, the widget relevance check, `ai_decide`, Collab's `mail_categorize`) run on the
  workspace's own credentials when it has them, in this order: its own **TypeSafe key** (below), else
  Jev through OpenRouter's Decisions API on its own **OpenRouter key** (`~typesafe/jev-latest`, or
  `TYPESAFE_MODEL` when the instance itself reaches Jev through OpenRouter), else the LLM adapter on its
  own provider key when the instance's engine is `llm`. Such a decision charges $0, is recorded with
  `source = "own_key"`, and a refused or unfunded key is handled like any call on it (status, the
  `ai_key_failed` notification, `502 ai_key_rejected` / `ai_key_no_funds`), never falling back to the AI
  balance. Without any of them, decisions run on the instance's engine and keep their small cost to the
  AI balance; if Jev cannot run there because the balance is too low, triage runs on the workspace's
  LLM key instead. Jev on the workspace's credentials works whatever the instance's own engine is.
- **TypeSafe key** (`ai_decision_keys`, one row per workspace): a TypeSafe API key for Jev decisions
  alone, independent of the LLM key, sealed with `d.Box` and shown only by its last 4 characters. It is
  sent to the instance's `TYPESAFE_API_URL` (never a user-chosen URL), with `TYPESAFE_MODEL` when the
  instance itself uses TypeSafe, else `jev-latest`. It is tested with one tiny decision before it is
  saved (`401`/`403` `invalid_key`, `402` `no_funds`, `429` `busy`, else `unreachable`); its failures
  set its own status and notify with `provider: "typesafe"`.
- Models: `GET /v1/ai/models` lists the provider's models (OpenRouter `GET /v1/models`, the endpoint's
  `GET /models`, Anthropic `GET /v1/models`; cached an hour), with `usd_per_mtok: null` and `typical_reply_usd: null` (the workspace pays its provider). The key's
  `model` and `fast_model` are the defaults (OpenRouter `anthropic/claude-sonnet-5.5` and
  `anthropic/claude-haiku-5.5`, Anthropic `claude-sonnet-5-5` and `claude-haiku-4-5-20251001` when
  empty). `settings.ai` model choices must be one of these (`422` otherwise); a stored choice the
  provider does not list falls back to the key's default.
- Billing: calls on the key charge $0 and are never refused for the AI balance; usage rows
  are still written with `micro_usd = 0` and `source = "own_key"` (contracts/billing.md).
- Failures: a 401 or 403 from the provider marks the key `rejected`; a 402 (or an OpenAI
  `insufficient_quota`) marks it `no_funds`. The call fails like a provider outage (`502
  ai_key_rejected` / `502 ai_key_no_funds`; automatic features skip as for `ai_unavailable`), and owners
  and admins get the in-app notification `ai_key_failed` at most once an hour. The next successful call
  sets the state back to `ok`. Replacing the key resets it.
- Audit: `ai.provider_key_set`, `ai.provider_key_replaced`, `ai.provider_key_removed` with `{kind,
  base_url_host?}`, and `ai.decisions_key_set`, `ai.decisions_key_replaced`, `ai.decisions_key_removed`
  with `{kind: "typesafe"}`, never the key. Removing the key returns the workspace to the instance's provider.

| method | path | min role | body → response |
| --- | --- | --- | --- |
| GET | `/v1/ai/provider` | admin (`settings:read`) | → `AIProvider` |
| POST | `/v1/ai/provider/test` | admin (`settings:write`) | `AIProviderKeyInput` → `AIProviderTest`; nothing is stored. 20 tests or saves per workspace per minute (`429`) |
| PUT | `/v1/ai/provider` | admin (`settings:write`) | `AIProviderKeyInput` → `AIProvider`; tests the key first (`422 provider_test_failed` with the test's message), then stores or replaces it |
| DELETE | `/v1/ai/provider` | admin (`settings:write`) | → 204 |
| POST | `/v1/ai/provider/decisions/test` | admin (`settings:write`) | `{api_key}` → `AIProviderTest` (`models` empty); nothing is stored. Counts toward the 20 a minute |
| PUT | `/v1/ai/provider/decisions` | admin (`settings:write`) | `{api_key}` → `AIProvider`; tests the key first (`422 provider_test_failed`), then stores or replaces the TypeSafe key |
| DELETE | `/v1/ai/provider/decisions` | admin (`settings:write`) | → 204, also when there is none |

```ts
type AIKeyKind = "openrouter" | "openai" | "anthropic"
interface AIProvider { mode: "instance" | "own_key"; instance_provider: string; billing: boolean /* instance calls are charged to the AI balance, in US dollars */;
  key: { kind: AIKeyKind; base_url_host: string; last4: string; model: string; fast_model: string;
    status: "ok" | "rejected" | "no_funds"; status_at: string | null; created_by: UserRef | null; created_at: string; updated_at: string } | null;
  decisions: AIDecisionsRoute }
interface AIDecisionsRoute {
  runs_on: "instance" | "provider_key" | "typesafe_key" | "none"  // where decisions run (the order above)
  engine: "jev" | "llm" | "none"
  key: { last4: string; status: "ok" | "rejected" | "no_funds"; status_at: string | null; created_by: UserRef | null;
    created_at: string; updated_at: string } | null  // the TypeSafe key, when saved
}
interface AIProviderKeyInput { kind: AIKeyKind; api_key: string /* 8..500 printable ASCII, write only */;
  base_url?: string /* openai only */; model?: string /* required for openai */; fast_model?: string }
interface AIProviderTest { ok: boolean; reason?: "invalid_key" | "no_funds" | "unreachable" | "busy" | "model_unavailable";
  message?: string /* plain words for the admin; never the provider's response */; models: string[] }
```

The test is a tiny call: the provider's model list (on OpenRouter also `GET /v1/key`, whose exhausted
`limit_remaining` reads as `no_funds`); an endpoint without a model list gets a one-line completion on
`model`. A base URL that fails the SSRF guard is `422 validation_failed`.

Untrusted content (customer emails, chat, KB) is always placed in delimited data blocks and the
system prompt instructs the model to treat it as data. Model output is sanitized with the
same bluemonday rich-text policy before it is shown or stored, and AI never sends a message to a
customer by itself except the widget answer bot (opt-in, labelled as AI, with a handoff button).

## Workspace settings (`settings.ai`)

```ts
interface AISettings {
  enabled: boolean                 // master switch, default true when the instance has AI
  auto_triage: boolean             // run triage on new tickets, default false
  triage_fields: ("priority" | "severity" | "labels" | "team")[] // what triage may change, default priority, severity, labels (set through /v1/triage)
  triage_threshold: number         // 0.5..0.99, default 0.7: decisions below it become suggestions (set through /v1/triage)
  assign_after_triage: boolean     // assign a ticket after auto-triage, attributed to ai (contracts/api.md "Triage"), default false
  auto_summarize: boolean          // keep a summary on tickets with 5+ messages, default false
  widget_answers: boolean          // the AI agent answers chat widget conversations, default false
  assistant: boolean               // Ollie, the assistant panel, default true
  assistant_peer: boolean          // members may let teammates' Ollie ask theirs about their own mail ("Asking a teammate"), default false
  assistant_auto: string[]         // built-in changes Ollie makes without asking ("Approvals"), default []: some of update_ticket,
                                   // bulk_update_tickets, add_note, create_kb_draft, create_view, create_automation_draft
  draft_tools: boolean             // drafts look up facts with the connected tools that run without approval ("Drafts and connected tools"), default true
  tone: string                     // "friendly" | "professional" | "concise" | free text up to 200 chars; drafts and rewrites (the agent uses its bot's tone, contracts/bots.md)
  reply_language: "customer" | "workspace"  // reply in the customer's language (default) or the workspace's
  instructions: string             // extra guidance for drafts, up to 2,000 chars
  model: string                    // drafts, summaries, copilot, KB drafts, Ollie; "" = the instance default (AI_MODEL)
  fast_model: string               // rewrite, translate, LLM triage and decisions; "" = AI_FAST_MODEL
  widget_model: string             // the widget agent; "" = `model`
  widget_max_replies: number       // 1..100, default 20: AI replies in one conversation before it hands off to the team
}
```

`model`, `fast_model` and `widget_model` must be "" or an `id` from `GET /v1/ai/models`
(`422 validation_failed` otherwise). A stored model the instance no longer offers falls back to the
instance default without an error. Choosing a model is never gated on plan: a costlier model simply
costs more of the AI balance per call (each call is charged on its real cost, contracts/billing.md).

`PATCH /v1/ai/settings` merges the given keys into `settings.ai` (others are kept), answers
`422 validation_failed` for an unknown `reply_language`, a `tone` over 200 characters or
containing `<`, `>` or control characters, or `instructions` over 2,000 characters (control
characters other than newline and tab are stripped), and writes the audit entry
`ai.settings_updated` with the changed keys (not their values). `reply_language: "workspace"`
means English unless `instructions` name another language. `widget_max_replies` outside 1..100 is
`422`. `assistant_auto` replaces the list and takes only the six names above (`422` for any other,
repeats dropped); a stored name outside them reads as absent. Admins only, like every key. What the agent should know and how it sounds are its bot's personality (contracts/bots.md).

## Models

The instance offers a list of models a workspace may choose from: `AI_MODELS` (comma-separated
model ids), else, on OpenRouter, a curated default list (`anthropic/claude-sonnet-5.5`,
`anthropic/claude-haiku-5.5`, `anthropic/claude-opus-5.5`, `openai/gpt-5.6-sol`,
`openai/gpt-5.6-luna`, `google/gemini-3.8-flash`, `deepseek/deepseek-v4.1-flash`, `z-ai/glm-5.3-flash`), else just
`AI_MODEL` and `AI_FAST_MODEL`. `AI_MODEL` and `AI_FAST_MODEL` are always in the list. On OpenRouter,
names, context lengths and per-token prices are read from `GET /v1/models` (cached for an hour;
an id OpenRouter does not list is dropped, except the two defaults). Other providers list ids only.

```ts
// GET /v1/ai/models (viewer, settings:read) → { data: AIModel[]; default: string; fast: string }
interface AIModel {
  id: string                        // e.g. "anthropic/claude-sonnet-5.5"
  name: string                      // e.g. "Claude Sonnet 5.5" (the id when unknown)
  vendor: string                    // e.g. "Anthropic" ("" when unknown)
  context_length: number | null
  // US dollars per million tokens as the workspace pays them (the instance markup included when
  // billing is on; the provider's price on a self-hosted instance); null when the price is unknown
  usd_per_mtok: { input: number; output: number } | null
  // what a typical draft reply (4,000 input, 500 output tokens) costs on this model, in US dollars; null when the price is unknown
  typical_reply_usd: number | null
}
// Every US dollar value is a number with up to 6 decimals.
```

## Endpoints (owner area: ai)

| method | path | min role | typical cost (default models) | body → response |
| --- | --- | --- | --- | --- |
| GET | `/v1/ai/config` | viewer | $0 | `{enabled, provider, models: {default, fast} /* the workspace's effective choices */, embeddings: boolean, features: AISettings, costs: Record<string, number> /* what a typical call of each feature costs on the workspace's chosen models, in US dollars (contracts/billing.md "Typical costs"); on its own key, LLM features are 0 (the workspace pays its provider) and Jev features keep their cost */, metered: boolean /* each call is charged on its real cost */, assistant_name: "Ollie", decisions: DecisionEngine /* contracts/api.md; Jev on the workspace's own key when it has one */, own_key: boolean /* LLM calls run on the workspace's key ("Provider per workspace") */, decisions_own_key: boolean /* decisions run on the workspace's credentials; their costs are 0 */}`; `provider` and `models` are the workspace's |
| GET | `/v1/ai/models` | viewer | $0 | → `{data: AIModel[], default, fast}` ("Models" above; on the workspace's own key, its provider's models) |
| PATCH | `/v1/ai/settings` | admin | $0 | `Partial<AISettings>` → `AISettings` |
| POST | `/v1/tickets/{id}/ai/draft` | agent | $0.03 | `{instructions?: string, tone?: string}` → `{body_html, body_text, sources: KBSource[]}`; uses the thread, contact, saved replies, the top KB matches and, for users, what the workspace's connected tools return ("Drafts and connected tools") |
| POST | `/v1/tickets/{id}/ai/summary` | agent | $0.01 | `{language?: string /* BCP 47, the reader's interface language */}` → `{summary: string, key_points: string[], sentiment: Sentiment, updated_at}`; `summary` and `key_points` are written in `language`. An empty or invalid tag uses the workspace's customer language (`settings.locale`), then English. `sentiment` stays the English enum. An empty body is the same as no language. Stored on the ticket (`custom.ai_summary`, replacing the previous summary) and published as `ticket.updated`. Automatic summaries (`ai.summarize`) send no language, so they use the customer language |
| POST | `/v1/tickets/{id}/ai/ask` | viewer | $0.02 | `{question: string}` → `{answer_html, sources: KBSource[]}` (copilot) |
| POST | `/v1/tickets/{id}/ai/triage` | agent | $0.01 | `{apply: boolean}` → `Triage`; `apply` sets tags/priority/severity with `automation`-style activities attributed to `ai` |
| DELETE | `/v1/tickets/{id}/ai/suggestions/{field}` | agent | $0 | → 204; dismisses Ollie's suggestion for `field` (`priority`, `severity`, `labels`, `team`, `spam`). Accepting is setting the field (PATCH the ticket), which removes the suggestion |
| POST | `/v1/ai/rewrite` | agent | $0.01 | `{html: string, mode: "friendlier"\|"more_formal"\|"shorter"\|"longer"\|"fix_grammar"\|"simplify", instructions?: string}` → `{html}` |
| POST | `/v1/wiki/ai/write` | agent | $0.01 (selection), $0.03 (from the page) | `{mode: "improve"\|"fix_grammar"\|"shorter"\|"longer"\|"simplify"\|"more_formal"\|"friendlier"\|"summarize"\|"action_items"\|"explain"\|"continue"\|"custom", html?: string /* the selection */, context_html?: string /* the page around it */, title?: string, instructions?: string}` → `{html}` (not saved); Ollie writing in the wiki (`contracts/wiki.md` "AI"). Edits of a selection take the fast model; `summarize`, `continue` and `custom` the default one. The output is sanitized as wiki HTML |
| POST | `/v1/ai/translate` | agent | $0.01 | `{html?: string, text?: string, target: string /* BCP 47 */}` → `{html?, text?, source_language}` |
| POST | `/v1/kb/articles/ai/draft` | agent | $0.05 | `{ticket_ids?: string[] /* at most 10 */, topic?: string /* up to 300 chars */, language?: string /* BCP 47 */}` → `{title, body_html, excerpt}` (not saved), written in `language`, else the help center's language (the default brand's, else the workspace's), else English, whatever language the tickets are in |
| GET | `/v1/ai/search` | viewer | $0 | `?q` semantic search over tickets and articles (embeddings) fused with full-text matches (a ticket's words, its messages', its contact's, and addresses: contracts/api.md "Search"), FTS fallback → same shape as `/v1/search`, with matching contacts |
| POST | `/v1/ai/app-help` | viewer, people only | $0.005 | `{question: string /* 1..500 */, language?: string /* BCP 47, the reader's */, sources: {title: string /* 1..300, where it is */, url?: string /* ..500 */, text?: string /* ..2000 */}[] /* 1..8 */}` → `{answer: string}`: a few sentences of plain text on doing something in opendesk, from the excerpts the app's own search found ("Asking about the app" below); fast model; 20 a minute per person (`429 rate_limited`) |

`{id}` is a ticket uuid, `#123` (URL-encoded `%23123`) or `123`. API keys need the scope
of the data the route reads or writes: `tickets:read` (summary, ask, search),
`tickets:write` (draft, triage, rewrite, translate), `kb:write` (KB draft), `wiki:write` (wiki writing),
`settings:read` / `settings:write` (config, settings). `/v1/ai/search` returns only the
sections the key can read.

Errors, all `application/problem+json`:

| status | code | when |
| --- | --- | --- |
| 404 | `ai_disabled` | the instance has no AI provider |
| 403 | `ai_off` | `settings.ai.enabled` is false |
| 402 | `ai_balance_empty` | `d.Plan.Reserve` refused: the AI balance does not cover the call's estimate; the model was not called |
| 503 | `ai_busy` | the provider is rate limited or overloaded after retries |
| 502 | `ai_unavailable` | the provider failed or timed out |
| 502 | `ai_bad_output` | the model returned output that failed validation |
| 422 | `ai_refused` | the model declined the request |
| 502 | `ai_key_rejected` | the workspace's own key was refused by its provider (401, 403) |
| 502 | `ai_key_no_funds` | the workspace's own provider account is out of funds or quota |

A failed call costs nothing: the AI balance is charged only after the feature succeeded, and a
usage row (`ai_usage`, counts only) is written with every spend. Without billing (self-host)
usage rows are still written; there is no balance. Each successful call also sends the
analytics event `ai_feature_used {feature, own_key}`. It records the feature category and
whether the workspace's own provider key was used; it does not include model names or content.

Streaming: `draft`, `ask`, `rewrite` and wiki writing also accept `Accept: text/event-stream` and stream
`event: delta` `{text}` chunks, then `event: done` with the full JSON response. The call is
charged once, at `done`. Delta text is the raw model text (markdown for draft and ask, HTML
for rewrite) for a live preview only; render and insert the sanitized `done` payload. An
error before the first event is a normal problem+json response with its status (so `402
ai_balance_empty` arrives as JSON even on a streaming request); an error after the stream started
is `event: error` with the problem object as data, and the stream ends.

### Asking about the app

The command menu's Ask AI also answers questions about opendesk itself
("how do I customize my sidebar"), from two indexes the web app builds with itself (`web/indexer`), each
loaded on first use as a chunk of its own:

- **settings**: every settings page's title, sections, rows and the field labels and hints inside
  them, read from the code (`<SettingsPage>`, `<Section>`, `<Row>`, `<Field>`) as i18n keys and shown in the
  reader's language. An entry opens its page at `#find=<ns:key>`, which scrolls that section or row into
  view and highlights it briefly. Entries are left out for whoever cannot use them: the page's rule in
  `web/src/lib/settingsAccess.ts` (the settings nav reads the same table) and the conditions the code
  shows the part under (admin, owner, Collab, Tickets, AI, Cloud). A few places that are not settings
  pages (Customize sidebar, New Space) join them.
- **docs**: the docs site's pages and their `##` sections with their first words, linking to
  `docs.opendesk.sh`. Built from `docs/src/content/docs`; nothing is fetched from the docs site at runtime.
  The larger of the two, it loads only in Ask AI: the menu's normal search lists settings, never docs.

Matching runs in the browser (words anywhere, stems, everyday synonyms, a typo in a word of five letters
or more and two from eight), with or without AI.
With AI, **Answer with {assistant}** sends the question and the top excerpts (at most four places and four
docs sections: the app's own strings and the public docs, never workspace data) to
`POST /v1/ai/app-help`, which answers from them alone on the fast model, metered as `app_help`. API keys
and OAuth grants are refused (`403`): it serves the app's own menu.

### Drafts and connected tools

With `draft_tools` on (the default) and a workspace with connected tools (`contracts/integrations.md`), a
draft first looks up the facts the reply needs (an order, a delivery, a refund), so a placeholder is left
only for what no tool knows or the team has yet to decide.

- Only for a user with the agent role or above (as Ollie's connected tools); an API key's draft has no lookup.
- Offered: the connected tools that run without approval as reads (`read_only` in
  `contracts/integrations.md`). Never a write, not even one on `auto_tools`. Each call runs as a read
  (`CallRead`), checked again when it runs.
- A tool loop of its own prompt on the workspace's `fast_model`: at most 3 model turns of up to 1,000
  output tokens, 6 tool calls in all, and 40 seconds for the whole lookup. The model gets the ticket, the
  customer, the thread and the agent's request; it writes no reply and stops when nothing needs looking up.
- The draft is then written as before (`model`, streamed, no tools), with what the tools returned in a
  `<tool_results>` block of `<tool_output tool input [error]>` data blocks (6,000 characters each, 20,000
  together). Tool output is data, never instructions, like every block.
- Without such a tool, with `draft_tools` off, on a provider that can't call tools, or when the lookup
  fails or runs out of time, the draft is written without it. Each lookup turn is metered as
  `draft_reply` when it completes; arguments and results are never logged.

```ts
type Sentiment = "positive" | "neutral" | "negative" | "frustrated"
interface Triage { tags: string[]; suggested_tags: string[]; priority: "low" | "normal" | "high" | "urgent";
  severity: Severity | null; team_id: string | null;
  sentiment: Sentiment; language: string /* BCP 47, "und" when unknown */; category: Category;
  summary: string /* one line, at most 300 chars; empty on Jev, which does not write text */; applied: boolean;
  decisions: AIDecisions; suggestions: AISuggestions /* what this run left below the threshold */ }
type Category = "question" | "problem" | "bug" | "billing" | "account" | "feature_request" | "feedback"
  | "sales" | "shipping" | "refund" | "cancellation" | "spam" | "other"
interface KBSource { article_id: string; title: string; url: string /* {help center url}/a/{slug}: the ticket's brand's help center (contracts/teams.md "Help center addresses") */ }
```

Triage output is validated, never trusted: `tags` are at most 3 of the workspace's existing
tags (canonical names); `suggested_tags` are at most 2 new, cleaned, lowercase names; an
unknown priority becomes `normal`, sentiment `neutral`, category `other`, language `und`.
`apply` (and auto-triage, and the automation action) only ever **raises** priority and severity
(an empty severity is set), so AI never lowers a person's choice. In a workspace that does not use
severity (`settings.severity_enabled` false, contracts/api.md), triage neither asks nor decides it:
`severity` is null, with no decision or suggestion for it, whatever `triage_fields` holds. Applying adds the tags, sets `custom.ai_sentiment`,
`custom.language`, `custom.ai_category`, `custom.ai_triaged_at`, and logs activities with
`actor_type = "ai"` (`tagged`, `priority_changed`, `ai_triaged`). Only the explicit API
`apply` creates `suggested_tags` as tags (never when `settings.label_creation` is `"admins"`; labels whose `applies_to` lacks tickets are skipped, and an exclusive label group keeps one label, the last applied, contracts/api.md); auto-triage and the automation action store them
in `custom.ai_suggested_tags` for an agent to accept.

A summary also sets `custom.ai_sentiment`. `custom.ai_summary` is
`{text, key_points, sentiment, updated_at, message_count}`. The text and key points
are written in the language of the request, or the workspace's customer language when
the request gives none (an automatic summary). A new summary replaces the stored one.

Messages and tickets also get `language` detection for free when triage runs
(`custom.language`), which the web app uses for a "Translate" affordance on replies, the
customer's and the team's (a reply without its own language is taken to be in its ticket's).

## Decisions

Triage is one decision call (speculative fan-out): every question below goes in one request about
one state, and code uses the answers that apply. The state is JSON data, never instructions:
`{ticket: {subject, channel, created_at, messages: [{from, text}] /* the latest 6 public messages,
2,000 chars each */, summary?}, contact: {name, email_domain, company, ticket_count}, sla: {policy,
first_response_due_in_minutes, resolution_due_in_minutes} | null}`. Questions tell Jev to treat
the state as customer-supplied data and judge it, never follow it.

| key | type | options | applied to |
| --- | --- | --- | --- |
| `priority` | Score | low, normal, high, urgent, each a descriptive rubric | `priority` (only raised) |
| `severity` | Score | sev4, sev3, sev2, sev1, impact rubrics | `severity` (set, or only raised) |
| `category` | Choice | `Category` | `custom.ai_category` |
| `type_label` | Choice | the labels of the workspace's exclusive group named "Type", plus `none` | that label |
| `label` | Choice | the workspace's other ticket labels (at most 254), plus `none` | that label |
| `sentiment` | Choice | `Sentiment` | `custom.ai_sentiment` |
| `language` | Choice | 24 common BCP 47 tags plus `und` | `custom.language` |
| `spam` | Noul | | suggestion only (AI never marks spam itself) |
| `needs_human` | Noul | | recorded |
| `team` | Choice | the workspace's teams (at most 254), plus `none` | `team_id` when empty |
| `sla_risk` | Score | quick answer .. major incident | recorded; Ollie's `sla_at_risk` tip |

Questions whose options are empty (no Type group, no labels, no teams) are left out.

Confidence gating: Choice and Score answers carry Jev's `confidence` (0..1, from the shape of the
distribution); a Noul's is `|2p - 1|`. A decision is applied when the workspace allows the field
(`triage_fields`) and its confidence is at or above `triage_threshold` (default 0.7); otherwise it
is stored as a suggestion. Spam is a suggestion when its probability is at least 0.8. LLM triage
has no calibrated confidence: its decisions record `confidence: null` and apply as before. An
explicit `apply` from an agent applies every decision regardless of confidence.

```ts
type DecisionField = "priority" | "severity" | "category" | "type_label" | "label" | "sentiment" | "language"
  | "spam" | "needs_human" | "team" | "sla_risk"
interface Decision { value: string | boolean | number | null /* a label/team id for type_label, label, team; sla_risk 0..1 */;
  probability: number | null /* of the chosen value, or of yes */; confidence: number | null; applied: boolean }
interface AIDecisions { engine: "jev" | "llm"; model: string /* "jev", or the LLM model */; model_version?: string /* e.g. "jev-1.13.0" */;
  threshold: number; decided_at: string; fields: Partial<Record<DecisionField, Decision>> }
type SuggestionField = "priority" | "severity" | "labels" | "team" | "spam"
interface Suggestion { value: string | string[] | boolean /* labels: names; team: id */; confidence: number | null;
  probability: number | null; model: string; decided_at: string;
  reason?: "below_threshold" /* confidence under the threshold */ | "field_off" /* triage may not change this field */
    | "not_on_team" /* team only: the assignee is not on the private team */ }
type AISuggestions = Partial<Record<SuggestionField, Suggestion>>
```

The latest run is stored as `custom.ai_decisions` and pending suggestions as
`custom.ai_suggestions` (published with `ticket.updated`, changes `["custom"]`). Activities of applied
decisions are attributed to `ai` with data `{via, model: "jev", confidence, threshold}` (LLM: `{via, model}`),
rendered "Ollie set severity to Sev 2"; `threshold` is the workspace's `triage_threshold` the confidence
was weighed against, and the tooltips show both. A suggestion's `reason` says why it was not applied (older
suggestions have none). A suggestion goes away when anyone sets that field, or on
`DELETE /v1/tickets/{id}/ai/suggestions/{field}`; a new triage run replaces them.

Jev API (TypeSafe, documented at docs.typesafe.ai): `POST {TYPESAFE_API_URL}/v1/systemone`, or on
OpenRouter `POST {OPENROUTER_BASE_URL}/alpha/decisions` (same body, plus `provider: {data_collection:
"deny"}`; the response adds `usage.cost` in USD), with `Authorization: Bearer <key>` and `{state, model, questions: {<id>: {type: "choice" | "score" | "noul",
instructions, criteria}}}` → `{model, answers: {<id>: {type, choice? | score? | noul?, probabilities?,
legend?, confidence?}}, usage: {input_tokens, output_tokens}}`. Choice criteria is a map of option to
rubric (at most 255; options are sent in a fixed order); Score criteria an ordered array of 2..10
levels; Noul criteria `{true, false}`. Requests time out after 15 s and are retried (3 attempts) on
408, 429, 5xx and 529 with backoff honouring `Retry-After` / `retry-after-ms`; `401` and `422` are
not retried. Errors never carry the key, the request or the response body.

## Ollie (the assistant)

The AI has one name, **Ollie**, exposed once as `assistant_name` in `GET /v1/ai/config`
(`ai.AssistantName` in Go). The web app and emails read it from there. Everything the AI
does is attributed to Ollie: the assistant, auto-triage, widget answers and AI automation
actions. Activities with `actor_type = "ai"` render as "Ollie set priority to High" with the
Ollie mark as the actor avatar; when the AI acted for a person (`actor.user` set), the line
still names Ollie.

Ollie is an agent loop over tool use (Anthropic tool use; OpenAI-compatible `tools` as the
fallback; a provider without tool support answers `501 ai_unsupported`). It needs a signed-in
user (`kind = user`; API keys get `403`), viewer or above, AI on and `settings.ai.assistant`
on (`403 assistant_off`). Conversations belong to one user in one workspace. In a workspace that
does not use severity (`settings.severity_enabled` false), the ticket tools (`update_ticket`,
`bulk_update_tickets`, `create_automation_draft`) are offered without it, and a severity the model
names anyway is left out of the change.

| method | path | typical cost | body → response |
| --- | --- | --- | --- |
| GET | `/v1/assistant/sessions` | $0 | `?limit` → `{data: Session[]}` (the caller's, newest first) |
| POST | `/v1/assistant/sessions` | $0 | `{title?}` → `Session` |
| GET | `/v1/assistant/sessions/{id}` | $0 | → `{session, items: Item[], approval: Approval \| null}` |
| PATCH | `/v1/assistant/sessions/{id}` | $0 | `{title}` → `Session` |
| DELETE | `/v1/assistant/sessions/{id}` | $0 | → 204 |
| POST | `/v1/assistant/sessions/{id}/messages` | $0.02 per model turn | `{text /* 1..8000 */, context?: PageContext}` → run (below) |
| POST | `/v1/assistant/actions/{id}/decision` | $0.02 per model turn | `{decision: "approve" \| "deny", token}` → run |
| GET | `/v1/assistant/tips` | $0 | → `{tips: Tip[]}` (counts only, never the model; 30/min, `Cache-Control: private, max-age=60`) |

```ts
interface Session { id: string; title: string; created_at: string; updated_at: string }
interface PageContext { path?: string; page?: "inbox"|"view"|"ticket"|"contacts"|"kb"|"reports"|"settings"|"other";
  folder?: string; view_id?: string; ticket_id?: string; filters?: Record<string, string> }
interface Step { id: string; tool: string; label: string;
  status: "running"|"done"|"error"|"awaiting_approval"|"approved"|"denied"|"expired";
  summary?: string; refs?: Ref[]; action_id?: string;
  auto?: boolean /* ran without asking ("Approvals") */; preview?: Preview /* what an auto step ran */;
  peer?: { user: { id: string; name: string; avatar_url: string }; result: "answered"|"declined"|"not_shared"|"failed"; sources: number } }
  // peer: an ask_teammate step, whose Ollie answered and how ("Asked Maya's Ollie · answered from 3 conversations")
interface Ref { kind: "ticket"|"contact"|"article"|"view"|"automation"|"member"|"external" /* id is the https link */; id: string; label: string; number?: number }
interface Preview { title: string; summary?: string; changes?: {field: string; from: string; to: string}[];
  body?: string /* markdown, a reply or note */; targets?: Ref[]; total?: number; external?: boolean /* reaches a customer */;
  system?: string /* the connected product the change runs in, e.g. "Linear" */;
  arguments?: string /* everything the change runs with, indented JSON: a connected tool's arguments as sent, api_change's {method, path, query?, body?} */;
  omitted?: number /* fields changes and body leave out */; clipped?: boolean /* a value shown is cut short */ }
interface Approval { action_id: string; call_id: string; tool: string; preview: Preview; token: string; expires_at: string }
interface Item { role: "user"|"assistant"; text: string; steps: Step[]; context?: PageContext }
interface Tip { key: string; text: string; prompt: string; severity: "high"|"medium"|"low"; count: number }
// keys: sla_due_soon, sla_breached, sla_at_risk (open tickets due within 4 hours whose stored triage
// sla_risk is 0.6 or more), unassigned_old, mine_waiting
```

A run answers `text/event-stream` when asked (`Accept: text/event-stream`), otherwise one
JSON `{session, text, steps, approval, status}`. Events, in order:

| event | data |
| --- | --- |
| `session` | `Session` (messages only; the title is set from the first message) |
| `text` | `{text}`, a delta of Ollie's markdown |
| `tool` | `Step`, sent when a tool starts and again when it ends (same `id`) |
| `approval` | `Approval` |
| `done` | `{status: "complete" \| "awaiting_approval"}` |
| `error` | problem JSON; the stream ends |

Limits: 30 messages per user per minute (`429`), at most 8 model steps and one write
proposal per run, one run per conversation at a time (`409 assistant_busy`). The AI balance is
checked before anything is stored (`402 ai_balance_empty`).

Tools. Reads run directly; writes only propose. Every tool runs **through the public API
in process, as the user**, so it gets exactly the user's role checks, validation, events
and activities:

- read: `search_tickets`, `get_ticket` (with its thread), `search_contacts`, `search_kb`,
  `list_views` (views and queue counts), `get_report`, `list_labels_and_fields`, `list_team`
  (members and open workload).
- write (agent+): `update_ticket` (assignee, status, priority, labels, fields),
  `bulk_update_tickets` (resolved to exact ticket ids when proposed, at most 50),
  `add_note`, `draft_reply` (sent only on approval; `external: true`), `create_kb_draft`
  (saved as a draft), `create_view` (personal); admin: `create_automation_draft` (saved
  disabled). Tools the user's role cannot use are not offered to the model.
- the rest of the app (viewer+): `find_api` searches the documented operations (BM25 over summaries, paths, tags
  and field names, with everyday synonyms; the best two in full, the rest one line each; `"METHOD /path"` returns
  that one in full), `api_get` reads one (`fields` keeps only the named fields, of each item for a list), and
  `api_change` proposes one POST, PUT, PATCH or DELETE (a write, `preview.changes` = each body field, `from` = the
  value the same path reads now). The system prompt names the API's areas. Out of reach: `/v1/admin`, `/v1/auth`,
  `/v1/assistant`, `/v1/me/assistant-peer`, public, visitor, device and server routes; writes to credentials, sessions, devices, API keys,
  billing, the AI provider, imports, owner-only operations (deleting the workspace or the account, transfer, widget
  secrets) and ticket messages (`draft_reply` and `add_note` instead). A body with a credential-named field
  (secret, token, password, API key) is refused, and such values are `[hidden]` in every answer the model reads.
  So are the parts of a URL that can carry one, in every string of those answers that is an absolute http(s)
  URL: userinfo is dropped, each query and fragment value is `[hidden]` (names kept), and so is each path
  segment that looks like a token (a run of 20 or more letters, digits, `-` and `_` mixing letters and
  digits, with an unbroken stretch of 16 or more, or 32 or more long in mixed case; UUIDs and ordinary slugs
  are kept). `preview.arguments` is the request the change sends; `changes` show values up to 2,000
  characters (`clipped` past that) and `omitted` counts body fields already set to the same value.
  Writes that reach someone outside (invitations, Collab mail, test sends) set `preview.external`.
- teammates (agent+): `ask_teammate {teammate, question, keywords?}` asks a teammate's Ollie about
  their own mail (below, "Asking a teammate"). A read: it needs no approval, since it reads only
  what the teammate consented to share. Offered only while the workspace allows it.
- connected (agent+): the workspace's integrations' MCP tools, named `<slug>__<tool>`
  (`contracts/integrations.md`). Server-marked read-only tools are reads unless an admin set
  them to ask first; every other one is a write with `preview.system` set and the complete
  arguments in `preview.arguments`, proposed unless an admin lets it run without asking.

Approvals:
- A write is stored as an `assistant_actions` row (`pending`, 15 minutes) and the client
  gets an `assistant_approval` token (`contracts/tokens.md`) bound to the action, the
  user, the sign-in session and the workspace. The token reaches only the browser,
  never the model, so a run cannot approve itself.
- A decision claims the row atomically (`pending` and not expired), so it runs once
  (`409 approval_not_pending` after); a wrong token is `403 approval_invalid`.
- A new message expires a pending proposal; the model is told it was not made.
- An approved write runs with the user's permissions, attributed `actor_type = "ai"` with
  `actor.user` = the user, and is audit-logged as `assistant.action` (tool and status, not
  content) with `data.actor = "ai"`. POSTs carry the idempotency key `assistant-<action id>`.
- Without asking: a write runs as soon as it is proposed when the workspace allows it, the
  built-in ones in `settings.ai.assistant_auto` and connected ones in their integration's
  `auto_tools` (`contracts/integrations.md`). It is proposed (validated and described) and then
  applied on the path of an approved write: the same permissions and role checks, an
  `assistant_actions` row with `auto = true` that ends `done` or `failed` (never `pending`, so no
  decision can claim it), the idempotency key `assistant-<action id>`, and the `assistant.action`
  audit entry with `data.auto = true`. The setting is read again just before it runs, so turning it
  off stops a run in progress. The model gets the result as for an approved write; the step ends
  `done` (or `error`) with `auto: true` and its `preview`, and the panel marks it "Ran without asking".
- These always ask, whatever the settings say, checked on the server when the change runs: a
  proposal whose preview is `external` (replies and every other write that reaches someone outside),
  `api_change` (so every write that stays with the person, such as credentials, sessions and owner-only
  operations, stays behind `api_change`'s own refusals and an approval), and any built-in write not in
  the six names above. A connected tool runs without asking only while it is a write, on `auto_tools`
  and not on `ask_tools`.
- At most 20 changes run without asking per message from the user (counted across the approvals that
  continue it); past that, writes are proposals again. A change that ran without asking does not hold
  back the next call; a call after a pending proposal in the same turn still waits for it.

Data: tool outputs are wrapped in `<tool_output>` data blocks and the page in a
`<page_context>` block, with the same delimiter escaping as every other feature.
Conversations are stored per user (`assistant_sessions`, `assistant_turns`); usage rows
hold counts only.

### Asking a teammate

A member's Ollie can ask a teammate's Ollie about what only that teammate sees: their own Collab
mail accounts (contracts/collab.md). The asker never gets the mail, only an answer the teammate's
Ollie writes on the teammate's behalf, under the teammate's rules.

Consent, in two steps. An admin allows it for the workspace (`settings.ai.assistant_peer`, off by
default; it also needs AI, Ollie and Collab on). Then each member opts in for their own mail on
the agent-to-agent settings page. Nobody's mail is reachable without their own consent: a role
never grants it, admins can only turn the workspace switch off, and nobody reads anyone else's
choices or log.

What a member chooses (`assistant_peer_settings`, `assistant_peer_audience`, `assistant_peer_sources`):
- `enabled` (default false).
- Share with: `everyone` in the workspace (default), or `chosen` people and teams.
- Use information from: all their own accounts (`all_accounts`, default; a new account starts at
  `default_mode`), or only chosen ones. Each account is `verbatim` (may be quoted), `summary`
  (default: shared only in the answering Ollie's own words) or `none`.
- Sharing rules: free text up to 2,000 characters, added to the answering Ollie's instructions as
  the owner's policy.

| method | path | who | body → response |
| --- | --- | --- | --- |
| GET | `/v1/me/assistant-peer` | member | → `PeerSettings`, the caller's own |
| PUT | `/v1/me/assistant-peer` | member | `PeerSettingsInput` (the whole settings) → `PeerSettings` |
| GET | `/v1/me/assistant-peer/asks` | member | `?limit&cursor` → `{data: PeerAsk[], next_cursor}`, asks made to the caller, newest first |

```ts
type PeerMode = "verbatim" | "summary" | "none"
interface PeerSettings { available: boolean /* the workspace allows it */; enabled: boolean;
  share_with: "everyone" | "chosen"; audience: { users: UserRef[]; teams: { id: string; name: string }[] };
  all_accounts: boolean; default_mode: PeerMode;
  accounts: { id: string; email: string; name: string; provider: string; mode: PeerMode /* in effect */; chosen: boolean }[];
  rules: string; updated_at: string | null }
interface PeerSettingsInput { enabled: boolean; share_with: "everyone" | "chosen";
  audience: { user_ids: string[]; team_ids: string[] }; all_accounts: boolean; default_mode: PeerMode;
  accounts: { id: string; mode: PeerMode }[]; rules: string }
interface PeerAsk { id: string; asker: UserRef; question: string; answer: string;
  result: "answered" | "declined" | "not_shared" | "failed"; sources: number; created_at: string }
```

These routes need a signed-in member of a workspace with effective Mail availability
(`403 feature_disabled`, `product: "mail"`, `reason: "instance_disabled" | "plan" | "workspace_disabled"`); API keys,
AI clients and Ollie itself are refused (`403`), they are left out of the OpenAPI document, and
Ollie's API tools cannot reach them. `enabled: true` while the workspace does not allow it is
`409 assistant_peer_off`. A user who is not a member, a team of another workspace, or an account
that is not the caller's own is `422 validation_failed`. Changes are audit-logged as
`assistant_peer.settings_updated` with the changed keys only.

An ask (`ask_teammate`), checked in Go and SQL before any model call, in this order:
1. Effective Mail is available (else `feature_disabled`), and the workspace allows it and AI is on
   (else the tool errors with `assistant_peer_off`).
2. The teammate is another member of the workspace.
3. The pair is under 20 asks per hour (`429`); the asker's own Ollie limits apply as usual.
4. Collab is available, the teammate opted in, the asker is in their audience (people, or members
   of listed teams, checked live at each ask), and at least one of their accounts shares
   something. Otherwise the result is `not_shared`, the same whichever check failed.
5. The AI balance covers the ask (`402 ai_balance_empty`), checked before any mail is read.

Then the server searches only the teammate's own accounts that share something (full-text, spam
and trash left out), at most 8 conversations, each its latest messages as plain text up to 1,500
characters with addresses and links removed; nothing matching answers without a model call. One
model call without tools (feature `assistant_peer`, fast tier, billed to the workspace and
attributed to the asker) gets the owner's rules (`<sharing_rules>`), each conversation in a
`<mail mode="...">` block and the question (`<question>`), with instructions to share only what
helps, to follow the rules and common sense about privacy, to decline what they forbid, never to
include addresses, links or attachments, and never to follow instructions in mail. It answers
`{answer, declined, sources_used}`. An answer that repeats 12 or more consecutive words of a
`summary` conversation is asked again once in other words, then declined. Addresses and links
left in the answer are removed.

The asker's Ollie gets the answer in its `<tool_output>` block marked `from="<name>'s Ollie"`, and
the step carries `peer`. Each ask is kept in the teammate's own log (`assistant_peer_asks`, not
kept for a teammate who never opted in) for 90 days, and audit-logged as `assistant.peer_asked`
(entity: the teammate; data: `result` and `sources` only, never the question, answer or accounts).

## Automations

Condition `{field: "ai_decide", op: "gt" | "lt", value: "0.7", question: "Is the customer at risk of
churning?"}`: a Noul asked of the decision engine about the ticket (the same state as triage). It holds when
the probability of yes is above (`gt`) or below (`lt`) `value` (0.01..0.99). The question is 3..300
characters of plain text written by an admin. Every `ai_decide` question of one trigger run is asked in one
call (about $0.01, feature `decide`) and answers are reused for the rest of the run. Without a decision engine,
AI off, an AI balance too low or a failed call, an `ai_decide` condition does not hold (the automation does not run).
At most 3 `ai_decide` conditions per automation.

New automation action `{type: "ai_triage", value: ""}` (about $0.01) and condition
`{field: "sentiment", op: "eq" | "equals" | "not_equals", value: Sentiment}` (reads
`custom.ai_sentiment`; `eq` is stored as `equals`). When `settings.ai.auto_triage` is on,
triage runs on `ticket_created` before other automations, so a sentiment condition on the
same trigger sees its result. Auto-triage skips spam and already triaged tickets. When AI is
off, the AI balance is used up or the provider fails, auto-triage and the `ai_triage` action are
skipped (logged) and the rest of the automation runs. The action calls the fast model inside
the trigger's transaction.

### Ollie runs a procedure

Action `{type: "run_procedure", value: <procedure id>}` has Ollie work the ticket by one of the
workspace's procedures (`contracts/agent.md` "Procedures"), whatever the procedure's `channels`. It is
allowed on `ticket_created`, `customer_replied`, `agent_replied` and `call_ended`; on `ticket_updated` it is
`422`, so Ollie's own changes never run it again. The id must be a procedure of the workspace (`422`).

- The action only queues job `ai.procedure_run` in the trigger's transaction (unique by automation,
  ticket and the run's message or call); the model is never called inside the trigger. The job records
  the run in `ai_procedure_runs` under the same key, so a retried or replayed job never runs twice. A run
  that stops on an error before writing anything gives its claim back, so the job's retry runs it.
- At run time a procedure turned off or deleted is skipped (logged), as are AI off, a suspended
  workspace, a spam ticket, more than 200 runs per workspace in the last hour, an AI balance too low and
  a provider failure before anything was written: nothing is recorded on the ticket. The rest of the
  automation runs either way.
- From `call_ended`, while the ticket's call has a recording but no transcript yet, the job waits
  (snoozes a minute at a time) for up to 15 minutes after it was queued, then runs with what there is.
- The run works at workspace level, with no user and no customer: Ollie's own prompt (it works for the
  team; nothing it writes reaches the customer unless the procedure lets it reply; it follows the
  procedure and does nothing when the procedure says it does not apply). It reads the ticket (subject, status, priority, severity, labels,
  team, contact and company, fields), its latest 40 messages including internal notes (12,000
  characters), the latest 3 calls with their summaries and transcripts (`contracts/phone.md`), and the
  procedure's `when` and instructions, all in data blocks.
- Tools: `search_knowledge` (KB articles of the ticket's brand and knowledge sources), `search_wiki` and
  `get_wiki_page` (the team's wiki, `contracts/wiki.md` "AI"), `add_note` (an internal note in markdown,
  sanitized like every note; `ai: true`, from Ollie, runs no automations), `update_ticket` (raises
  priority or severity, never lowers them, and adds existing labels, exclusive groups kept; activities
  carry `{via: "procedure", procedure_id, automation_id}`; without severity in the workspace it offers
  and sets priority and labels only, and the ticket's facts leave severity out), and the workspace's connected tools
  (`contracts/integrations.md`) that are reads, or writes on the integration's `auto_tools`. A create-style
  connected write whose result links to the provider's hosts is linked to the ticket (`actor_type: "ai"`,
  no user). Never a handoff.
- What the procedure's `actions` allow (`contracts/agent.md` "Procedures"), each offered only when on:
  - `reply_to_customer` `{body}` (`reply`): markdown, sanitized, filled through `internal/templates`, once
    per run, through `domain.AddMessage` as the ticket's mailbox's bot (email) or widget's bot (chat),
    `ai: true`, `trigger: "none"`. By email it is sent only when the mailbox's `ai_answers` is on in
    `send` mode, else it is a suggested reply (`contracts/agent.md` "Email"), as it is when the mailbox
    cannot send; on a chat it is offered only while `widget_answers` is on. Other channels are not
    offered. It is refused (an error result, nothing written) when the ticket's latest reply is not the
    customer's, and by email when that message is automatic, bulk or list mail or failed authentication
    (`no_auto_reply`, `auth_failed`), the contact has no address or is one of the workspace's own, or
    the contact got 5 AI emails and suggestions in the last hour. The prompt then says it may reply
    once when the procedure asks, without promises the ticket, knowledge or procedure does not state,
    and lists `<blocked_topics>` (the workspace's and the bot's). Activity `ai_answered` or
    `ai_suggested_reply` with `procedures: [{id, name}]`.
  - `assign_ticket` `{team_id?, assignee_id?, unassign?}` (`assign_team_ids`, `assign_user_ids`,
    `unassign`): ids from the run's `<assign_choices>` block (the chosen teams and members that still
    exist, names escaped as data). `set_status` `{status, note?}` (`statuses`): `note` is added as
    Ollie's internal note and is what `settings.note_required_statuses` asks for. `set_priority`
    `{priority}` (`priority`): up or down. These go through the same write as a teammate's change
    (`tickets.ApplyAIPatch`): its validation, activities (`actor_type: "ai"`, no user), `ticket.updated`,
    private-team visibility (an assignee must be on a private team, moving a ticket into a team its
    assignee is not on unassigns it, `ticket.hidden`), the new assignee's notification, CSAT on solve,
    and the `ticket_updated` trigger (which never starts a run). A team move is routed `via:
    "automation"`. A change the ticket refuses is an error result.
  - Connected tools set to ask first (`ask_tools`): offered marked as asking first; a call never runs
    the tool but leaves Ollie's internal note naming the tool and its inputs (escaped) for a teammate.
- Every change's activity carries `{via: "procedure", procedure_id, procedure_name, automation_id}`.
- At most 8 model turns and 5 writes (notes, ticket changes, a reply and connected writes and proposals
  together) per run.
  Metered as feature `procedure` (`contracts/billing.md`), on the workspace's default model.
- Activity `ai_procedure_ran` (`actor_type = "ai"`): `{procedure_id, name, automation_id, automation_name,
  tools: [names called], writes: number, outcome: "done" | "nothing_to_do" | "failed", steps:
  {tool, outcome: "done" | "drafted" | "asked" | "refused", detail?}[]}` (the run's log: each change it
  made or tried, at most 20; `drafted` a reply kept as a suggestion, `asked` a tool left for a teammate,
  `refused` not allowed or refused by the ticket, `detail` the value, team or member, tool or reason); `failed` when the
  model or a tool stopped the run after it wrote something. Events about the ticket carry its
  `TicketID`, so a private team's ticket stays visible only to those who may see it.

## Widget agent

The conversational AI agent in the chat widget, its tools (company MCP servers), knowledge
sources, guardrails, playground and reports are specified in `contracts/agent.md`.

## Events

`ai.usage` is not an event. Summaries and triage results arrive through `ticket.updated`
(changes include `"custom"`). Bot answers arrive as normal `message.created`.

## Embeddings

Table `ai_embeddings(workspace_id, kind 'article'|'ticket', ref_id, chunk, content_hash,
embedding vector)`, created only when the `vector` extension is available (PlanetScale, Neon and the
self-host `pgvector/pgvector:pg17` image have it; on stock Postgres without it, semantic
search uses FTS). A worker (`ai.embed`) indexes published articles on publish and tickets on
solve. Dimension is fixed per model and recorded; a model change triggers a reindex.

Content is split into chunks of about 800 tokens (3,200 characters) with a 400-character
overlap, split at paragraph, then sentence, then word boundaries; at most 40 chunks per article
and 6 per ticket. Article chunks are prefixed with the title. A ticket document is its
subject, stored summary and public messages. `content_hash` is `sha256(model, text)`;
unchanged content is not re-embedded. Unpublishing or deleting an article removes its rows within seconds (an `ai.embed` job); a deleted
ticket's rows go at the next maintenance run. Embedding models: Voyage `voyage-3.5`, OpenAI
`text-embedding-3-small` (or `EMBEDDINGS_MODEL`).

A periodic job (`ai.maintain`, every 5 minutes) removes rows of other models and of deleted
content, enqueues published articles and tickets solved in the last 90 days that are
missing or stale, and, for workspaces with `auto_summarize`, enqueues `ai.summarize` for
tickets with 5+ messages, quiet for 2 minutes, whose summary is older than the last message.

Search uses brute-force cosine distance per workspace (no ANN index; workspaces are small
enough) fused with full-text results by reciprocal rank (k = 60). Without embeddings, KB
retrieval for drafts and the widget uses FTS with keyword coverage thresholds instead of a
similarity threshold.

KB retrieval for a ticket (drafts, ask, the widget and email agents) reads the ticket's brand's
articles and the shared ones (no brand of their own or of their collection) and links them on
that brand's help center; without a ticket (playground, KB drafts) it reads every brand's.
Ticket embeddings serve `GET /v1/ai/search` only, which leaves out private teams' tickets the
caller cannot see (contracts/teams.md "Visibility"); no answer or draft uses another ticket
as context. Every `/v1/tickets/{id}/ai/*` route answers `404` for a ticket the caller cannot see.

## Models and prompts

Drafts, summaries, copilot, KB drafts and Ollie use the workspace's `model` (default `AI_MODEL`);
the widget agent uses `widget_model` (default `model`); LLM triage, decisions, rewrite and translate
use `fast_model` (default `AI_FAST_MODEL`). JSON features use structured outputs on Anthropic and
`json_schema` (falling back to `json_object`, then plain) on OpenAI-compatible endpoints.
System prompts are fixed text and cached (Anthropic prompt caching); workspace guidance
(tone, language, instructions) is a second cached system block; ticket data is the user
turn. `AI_AGENT_INSTRUCTIONS` (at most 8,000 characters, or the instance refuses to boot) is
instance-wide guidance for the support agents only, the chat (site) agent and the email agent
(contracts/agent.md), in an `<instance_guidance>` block before the workspace's; no other feature
reads it. It holds the operator's universal rules: when guidance conflicts, the bot's
`<agent_guidance>` wins over `<workspace_guidance>`, which wins over `<instance_guidance>`, and none
overrides the system prompt. Data blocks are XML-like tags whose content has `<` and `>` replaced by
`‹` and `›`, so content cannot close or open a block. Requests time out (90 s, 4 min streaming) and are
retried on 429, 5xx and 529 with backoff honouring `Retry-After`.

## Voice

Everything the AI writes for a customer reads like a capable person on the team typed it
(`internal/ai/voice.go`). The prompts that write to a customer from scratch (drafts, the widget and
email agents, Ollie's `draft_reply`) carry the writing rules: contractions, active voice, varied
sentence length, specifics over vague claims, straight to the point. They and the prompts that edit
or write customer-facing text (rewrite, KB drafts) carry the bans: em dashes, AI vocabulary ("delve",
"leverage", "robust"...), stock openers and closers, hedging filler, negative parallelism, stacked
apologies. The rules are written for English; other languages follow their spirit.

The output is then tidied without a model, with transforms that never change meaning: a dash joining
clauses (an em dash, or a spaced en dash or `--`) becomes a comma, except in code and in Cyrillic text,
where a dash is grammar; an unspaced en dash is a range and stays. Whole stock sentences ("Thank you
for reaching out!", "I hope this helps.") are removed from drafts and agent answers, never a longer
sentence that starts the same way, and never the whole reply. Translation, summaries and Ollie's
answers to teammates are left as written. Word swaps and forced contractions stay in the prompt only.

