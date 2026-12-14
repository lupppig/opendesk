# Collab: shared and private mail accounts

Collab turns opendesk into a team mail client. Each member connects their own email account
(Google, Microsoft or any IMAP server) and reads and handles it in opendesk like a real mailbox:
every folder and label, read and unread, stars, archive, move, trash and spam, replies and new
mail from the address, with each change made at the provider too. An account is **private**
(only the person who connected it sees it) or **shared** (with the whole workspace, or with teams
and people). Any single conversation can be shared on its own, assigned and discussed in
comments, so a teammate can help with one email without seeing the rest of the account. Each
member arranges their own sidebar, with or without Collab (`SidebarPrefs`).

Collab is on the Pro and Premium plans, not on free (contracts/billing.md "Collab"). It is not a ticket feature: a
mail account is not a helpdesk mailbox (contracts/api.md "Mailboxes"), its mail never becomes
tickets, and nothing about tickets or the existing plans changes. The one way its mail meets a
ticket is a member's choice: a reply on a ticket sent from their own address, whose answers come back
to that ticket ("Answering tickets"). What it adds to helpdesk mailboxes is a way to receive:
reading the inbox directly with its OAuth clients, or generic IMAP ("Providers and scopes").

## Who has it

`plan.Entitlements.Collab` (`d.Plan.Entitlements`) decides:

| instance | Collab |
| --- | --- |
| billing off (self-hosted) | on for every workspace while the instance has `COLLAB` on (default on) |
| billing on (opendesk Cloud) | on while the workspace is on `pro` or `premium`: a paid subscription, or a complimentary plan from an instance admin that has not ended (contracts/admin.md "Complimentary plan") |

Effective Mail availability also applies the workspace's `settings.mail_enabled` (default true).
The shared `internal/products` gate applies instance configuration first (`COLLAB=false` or
`Plan.CollabOff`), then Collab entitlement, then the workspace flag. Every `/v1/collab/*` direct
operation except `GET /v1/collab` and the sidebar (`/v1/collab/sidebar`) answers
`403 feature_disabled` while unavailable, with `product: "mail"` and
`reason: "instance_disabled" | "plan" | "workspace_disabled"`. This includes account connections,
AI draft credentials and ticket replies sent from personal accounts. OAuth callbacks recheck it
and redirect with `error=feature_disabled`. Signed attachment links return `404` while unavailable.
The overview returns `mail_counts: null`; sidebar preferences remain readable and writable, but
account-derived auto-pins wait. Assistant peer sharing and access to its Mail excerpts use the
same availability check.

Accounts, credentials, mail, configuration and provider cursors stay stored. Sync, category
sorting and provider actions pause; pending River work snoozes for ten minutes without consuming
attempts or replacing its job identity. The periodic tick skips disabled accounts and category
intents. Once Mail is available again, due accounts sync normally and pending jobs resume within
ten minutes. Owner-removal and storage-trash cleanup still run to enforce data removal.

## Providers and scopes

| provider | connects with | reads and changes mail through | sends through |
| --- | --- | --- | --- |
| `google` | OAuth: `openid email profile https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.settings.basic` | Gmail API (labels, history) | Gmail API `messages.send` |
| `microsoft` | OAuth: `openid email offline_access https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read https://graph.microsoft.com/MailboxSettings.ReadWrite` | Microsoft Graph (mail folders, delta) | Graph `sendMail` (MIME) |
| `imap` | address, IMAP and SMTP servers and a password (an app password where the host needs one) | IMAP (UID, flags, MOVE or COPY + EXPUNGE, CONDSTORE when offered) | SMTP, then APPEND to the Sent folder |

- `gmail.modify` reads, labels, archives, trashes and sends; it cannot delete mail for good, and
  Collab never does on any provider (trash is emptied by the provider's own rules).
- `profile` gives the Google account's name, the From name a new account starts with; when Google
  has none, the address's Gmail send-as name is used. Microsoft's comes from `/me` (`User.Read`).
- An Exchange Online shared mailbox uses `User.Read` for the delegate's profile and `Mail.ReadWrite.Shared` and `Mail.Send.Shared` for mail. The shared mailbox's primary email address is the account's address and the Graph target, and stays fixed on reconnect. Mail calls use `/users/{mailbox}`, while profile lookup uses `/me`. Outlook settings and the master category list stay in Outlook for delegated mailboxes.
- The settings scopes are the account's own settings ("Account settings"): `gmail.settings.basic`
  changes the Gmail signature, From name and vacation responder (`gmail.modify` only reads them);
  `MailboxSettings.ReadWrite` reads and changes Outlook's automatic replies and categories. A person
  may leave them out of the consent (Google), and accounts connected before they were asked for do
  not have them: such an account syncs its mail as usual and its settings are read only (Gmail) or
  not synced (Outlook automatic replies) until it is reconnected.
- The scopes the provider granted are recorded on the account (`collab_accounts.config.scopes`)
  from the code exchange and every refresh (the token response's `scope`). A Microsoft refresh asks
  for the Graph scopes the account was granted, never more (asking for more refuses the refresh).
- OAuth uses PKCE (S256), a signed `oauth_state` token and a browser-bound cookie, like mailbox
  OAuth. Redirect URIs: `<API_URL>/v1/collab/accounts/oauth/google/callback` and
  `<API_URL>/v1/collab/accounts/oauth/microsoft/callback`; register them with the OAuth clients.
- Clients: `COLLAB_GOOGLE_CLIENT_ID`/`COLLAB_GOOGLE_CLIENT_SECRET` and
  `COLLAB_MICROSOFT_CLIENT_ID`/`COLLAB_MICROSOFT_CLIENT_SECRET`, each defaulting to the mailbox
  client (`GOOGLE_MAILBOX_CLIENT_ID`, `MICROSOFT_MAILBOX_CLIENT_ID`, which default to the sign-in
  clients). A provider is offered when its client is configured. `COLLAB_IMAP` (default on)
  offers IMAP accounts. IMAP and SMTP hosts go through the same network guard as mailboxes:
  public addresses only, TLS 1.2+ verified, except on a development instance.
- Refresh tokens, access tokens and passwords are sealed with `d.Box`; the API never returns them.
  Disconnecting revokes the Google token (best effort) and removes the credentials.
- Support mailboxes use the Collab clients too: a helpdesk mailbox of a workspace with Collab can
  connect Google or Microsoft to read its inbox directly through the Gmail API or Graph
  (`oauth_grant: "api"`, contracts/api.md "Mailboxes"), with the mail scopes (not the settings ones), so its mail becomes
  tickets without forwarding. That mailbox is still a helpdesk mailbox, not a mail account here:
  its OAuth redirect is the mailbox one (`<API_URL>/v1/mailboxes/oauth/{google,microsoft}/callback`),
  which must be registered on these clients as well when they differ from the mailbox clients.
  It stays the same mailbox there: replies join the customer's Gmail or Outlook conversation and
  show in Sent, and it can mark read, label `opendesk` and archive its emails at the provider as its
  settings say (contracts/api.md "Reading the inbox directly"), but it never syncs folders, drafts or
  settings the way a Collab account does.
  With Collab a workspace's mailboxes may also receive over generic IMAP while `MAILBOX_IMAP` is
  off, as long as `COLLAB_IMAP` is on.

### Google Workspace

A Google Workspace domain may allow only the third-party apps its admin trusts. So the web app's
Google connect asks how first (`web/src/components/collab/ConnectAccount.tsx`):

- **Sign in with Google** (recommended for Workspace): before the sign-in it shows the one-time admin
  step: in the Admin console, Security, API controls, App access control, Configure new app, search the
  Collab Google client id, scope it to the organization or the units with the accounts and choose
  Trusted. `CollabStatus.google_client_id` is that client id (`COLLAB_GOOGLE_CLIENT_ID`, else the
  mailbox client), `null` while Google is not offered. A client id is public: it is in every
  authorization URL.
- **App password** (offered while `COLLAB_IMAP` is on): a guided `imap` account on Gmail's own
  servers (`imap.gmail.com:993`, `smtp.gmail.com:465`, TLS): turn on 2-Step Verification, create an
  app password, connect. It is the way in for a personal `@gmail.com` or `@googlemail.com` address
  (typing one in the sign-in step offers it), and works for one Workspace account whose admin allows
  app passwords. Spaces in the password are dropped. It is an IMAP account like any other: no Gmail
  labels as folders beyond what Gmail's IMAP shows, no settings sync.

Other hosts that need an app password (iCloud, Yahoo, AOL, Fastmail, Zoho, Yandex) show their own
steps and link in the IMAP form, from the address's preset (`web/src/lib/collab/imapPresets.ts`, the
same links as `internal/email/mailhost` `AppPasswordURL`).

## Sync

A River job per account (`collab.sync_account`, queue `email`) runs when it is due: every minute
while any member with access was active in the last 30 minutes, else every 10 minutes, and at once
after a connect, a reconnect, `POST .../sync` or an action. One runs per account at a time.

- **First sync**: the folders and labels (at most 200), then the newest mail: the last 30 days,
  at most 500 messages per account, inbox and sent first. Older mail comes with a history import
  ("History"), when the account's manager asks for it.
- **Then**: changes only. Gmail: `history.list` from the stored history id (a history id older
  than Gmail keeps means a first sync again). Microsoft: a delta link per folder. IMAP: per folder,
  new UIDs above the stored one and the flags of known ones (`CHANGEDSINCE` with CONDSTORE), with
  UIDVALIDITY resets handled as a first sync of that folder; at most 30 folders are synced
  (the special ones first).
- **Bursts**: new mail always arrives, and older mail that a change only touches stays out. A
  pass imports at most 500 new messages (per account on Gmail, per folder on Microsoft and IMAP);
  the rest come with the next passes. A message never imported that a change only marks read,
  labels, archives or moves is older mail and is not imported; the first sync of an account, and
  of a folder that is new or started over, stays capped as above.
  - Gmail: mail new to the mailbox is what history adds (`messagesAdded`). What does not fit
    waits in a backlog on the account, at most 5,000 messages (past that the oldest are left
    out); each pass takes its own new mail first, then the backlog's, the newest first. History
    longer than a pass (50 pages) goes on from its saved page next pass and then from the history
    id its first page answered; a saved page that Gmail refuses is read again from the stored id.
    A stored message's labels, and its Gmail tab with the history record as its version, come from
    history itself: a change made elsewhere costs no read of the message.
  - Microsoft: mail received since the connect (and in the last 30 days) is new. A pass reads
    the folder's whole round; when new mail did not fit, the next pass first reads the pages
    again from the first with mail left out, for that mail alone, then the folder's next round.
  - IMAP: new UIDs, the oldest first; the stored UID goes on from the last one imported.
- Changes made at the provider (read elsewhere, moved on the phone, deleted) arrive with the next
  sync. A message gone from every folder is removed from opendesk.
- New messages are read a few at a time (Gmail 4, Microsoft 3, as in a history import), then stored
  a batch of 25 in one transaction. One that is gone by then, or too large, frees its place for the
  next new message.
- Each account's calls are paced within its provider's limits, across the sync, actions and people's
  own reads in the process, in the units the provider counts: Gmail 200 quota units a second (a burst
  of 250) and 8 calls at once, each call priced as Gmail prices its method (reading or listing
  messages 5, history 2, a bulk label change 50, a send 100; its limit is 250 a second per user, so
  another server's calls for the account have room), Microsoft 15 requests a second and 4 at once
  (10,000 requests in 10 minutes and 4 at once per mailbox; the sync takes 3 of them, so a person's own
  action never waits for a place).
- A provider that is busy (a rate limit, or a 5xx to a read) is asked again within the call after
  1 and 4 seconds, or after the wait it asks for when that is at most 15 seconds. A longer wait
  (`Retry-After` in seconds or as a date, or the time in Gmail's "Retry after" for a rate limit, at
  most a day) holds the account: until it ends no server calls its provider for it
  (`collab_accounts.provider_wait_until`), the sync and Sync now wait for it, an action answers the
  same error, and the account shows "Gmail asked us to wait until Nov 6 17:30 UTC" at once when the
  wait outlasts the quiet failures. A request that
  changes something is asked again only after a rate limit, which refused it before it ran. A
  rate limit or no answer at all after that ends the pass: the messages its batch has not read
  yet are not asked for. A 5xx, or a rate limit that names no wait (Gmail's 403
  `rateLimitExceeded`), can be one message's own: Gmail answers some messages that way however
  often it is asked. So a 5xx leaves the rest of the batch asked, and such a rate limit stops the
  batch only at the second one. When no read of a batch was answered, a message already stored
  is read again (Gmail's profile is asked when none is stored and only 5xx failed): no answer
  there ends the pass. Otherwise the pass goes on: new mail Gmail would not hand over waits at the old end of the backlog and is asked for
  again after newer mail, and a stored message keeps its labels (and its tab) until its next
  change. Such a message never stops the rest of the account's mail.
- Failures are stored on the account (`status: "error"`, a safe `last_error`), retried with
  backoff (1 minute doubling to 1 hour). A passing failure (a busy or unreachable provider) waits
  with the backoff without changing the status for the first three in a row (about seven minutes), so a
  short outage never shows; the fourth shows. Each failed pass sends PostHog `collab_sync_failed`
  (`provider`, `kind`, the call's Gmail method (with a read's format, `messages.get.raw`) or Graph
  verb as `endpoint`, the provider's `status` and most specific error `code` (Gmail's reason before
  its status), `hint` (the kind of refusal the provider's words name, such as `rate_limit`,
  `user_rate_limit`, `daily_limit`, `bandwidth`, `concurrent_requests` or `project_quota`, never
  the words), `failures`, `wait_seconds`, `shown`, and for refused reads `refused_reads` and
  `answered_reads`), and a pass that left messages for later
  `collab_messages_deferred` (`provider`, `count`), with the workspace as the group; never an
  address, a subject or the provider's words. A refused grant (`invalid_grant`, an IMAP login refused) needs a reconnect
  at once: `status: "error"`, `reconnect: true`.
- Each message is parsed with the email area's parser. Its HTML is sanitized with bluemonday before
  storage (the same policy as inbound email), and it renders in the sandboxed frame without scripts
  with remote images on request (`web/src/lib/sanitize.ts`). A message with attachments or inline
  images keeps its raw MIME in storage (`collab/<workspace>/<account>/<message>.eml`, deleted with
  the message) and its files are read from it. Messages over 30 MB are skipped.

### Push

With `COLLAB_GOOGLE_PUBSUB_TOPIC` and `COLLAB_GOOGLE_PUBSUB_SERVICE_ACCOUNT` set, Gmail pushes
each mailbox's changes and its new mail arrives in seconds. The timer above stays as it is, so
a push that never comes costs only the wait.

- **Watch**: a sync pass of a Gmail account calls `users.watch` on the topic (100 quota units)
  once a day (Gmail ends a watch after 7 days), at once when the topic changed, and an hour after
  Gmail refused one. A watch never fails the sync. Stored on the account: `gmail_watch_topic`,
  `gmail_watch_at` (the next renewal).
- **Push**: `POST /v1/collab/google/push`, the topic's push subscription, with Pub/Sub's OIDC
  token: issuer `https://accounts.google.com`, audience `<API_URL>/v1/collab/google/push`, the
  configured service account as a verified `email`. Anything else is `401`; without the settings
  the route is `404`. The message's data is Gmail's `{"emailAddress", "historyId"}`. Every Gmail
  account of that address keeps the newest pushed history id (`gmail_push_history`), and one whose
  synced history is older gets its sync queued, unless it waits for a reconnect, its backoff or a
  hold, or its workspace lacks Collab. A verified push is `204` whatever it named, so Pub/Sub
  never sends it again.
- **During a pass**: a push that arrives while the account's sync runs cannot queue another (one
  per account). When the pass ends behind the pushed history id and moved on, its job runs again
  5 seconds later.

## History

The first sync is quick and recent. A **history import** brings the rest: as far back as the person
chooses, all mail included, without holding up the live sync. Whoever connects the account chooses
how far back while connecting (`history` on the connect routes; the app offers the last year first,
and "only the last 30 days" for none), and whoever manages it starts or changes it from the account's
settings (`PUT /v1/collab/accounts/{id}/history`, also while one runs); `MailAccount.history` follows it.

- **Scope**: `since`, mail received from then on (`null`: all of it), in every folder the sync reads;
  spam and trash only with `include_spam_trash`. It reads the mail that was there when it started
  (`started_at`); newer mail is the live sync's.
- **How it runs**: as a step of each sync pass, after the live changes, so new mail, flags and moves
  never wait for it: at most about a minute and 1,000 messages a pass, and while an import runs the
  account syncs every minute whether or not anyone is active.
  - Gmail: `messages.list` (`after:` the start of `since`, never chats, `includeSpamTrash` as chosen),
    newest first, from its saved page token; a token Gmail refuses lists again from the oldest date it
    reached. Up to four messages are read at once.
  - Microsoft: per mail folder, special ones first, a delta round of its own (`receivedDateTime ge`
    `since`, or no filter for all mail) from its saved page, up to three messages read at once. When a
    folder's round ends, its delta link becomes the folder's live one, so later changes to older mail
    (read elsewhere, moved, deleted) arrive like any other.
  - IMAP: per folder the sync reads (at most 30, "Sync"), `UID SEARCH SINCE` (or every UID), the newest
    first below its saved UID; a changed UIDVALIDITY starts that folder over. Folders past the 30 are
    not read (`MailAccount.folders_left_out`).
- **Each message once**: mail already in opendesk counts as `present` and is not read again; an IMAP
  message in several folders is one message with each location, as with the sync.
- **Checkpoints**: every page of messages is stored in one transaction with the import's place, so an
  import cut off (a deploy, a timeout, a provider failure) goes on where it stopped. A failure is kept
  on the import (`last_error`, a safe message) and the next pass tries again; a refusal that asking
  again will not fix ends it (`status: "error"`); a refused grant waits for the reconnect, as the sync
  does, and the import goes on after it.
- **Pause, resume, stop**: `PATCH … {paused}`; `DELETE` stops it (`canceled`) and keeps what it
  imported. Starting again (another scope, or after it ended) reads from the start again, and what is
  already here counts as `present`.
- **Counts**: `imported`, `present`, `too_large` (over 30 MB, left at the provider), `unreadable` (could
  not be parsed). `reached` is the oldest mail read so far; `total` what the provider says is in scope
  when it says (Gmail's estimate, IMAP's search counts, Microsoft's folder totals for all mail).
- **Files**: on an instance with a Collab storage allowance (opendesk Cloud, "Storage") imported history
  keeps no raw copy: its text and sanitized HTML are stored, so it reads and searches like any mail,
  and its files and inline images are read from the provider when opened. Everywhere else it is stored
  like synced mail.
- **Older mail stays current**: Gmail's history and IMAP's flags cover every stored message. Without
  CONDSTORE an IMAP folder with more than 5,000 stored messages has its newest 5,000 read every pass
  and all of them at most every 10 minutes.
- Progress publishes `collab.accounts` once a pass to the account's managers; starting, ending, pausing
  and reaching the allowance publish it to everyone who sees the account.

### Storage

Collab mail counts toward the workspace's Collab storage: each stored message's text, HTML and raw copy
(`collab_messages.size`), summed per account at the end of every pass (`collab_accounts.stored_bytes`).
`CollabStatus.storage` reports it.

- Without billing (self-hosted) it is unlimited, and nothing below applies.
- On opendesk Cloud the allowance is 10 GB per paid seat on Pro and 50 GB on Premium, pooled across the workspace
  (contracts/billing.md "Collab"), which an instance admin may change for one workspace
  (contracts/admin.md "Limit overrides"). Mail text is small: that is several hundred thousand messages
  a seat, and imported history keeps its files at the provider.
- A history import stops at the allowance (`status: "limited"`) and goes on by itself once there is room
  (more seats, a raised allowance, mail removed).
- Past twice the allowance no new mail is imported: it stays at the provider and comes in once there is
  room (Gmail's backlog, Microsoft's resume, IMAP's UID cursor). Sending, drafts and actions still work.
  `storage.full` is true and the mail page says so.

### Search

`GET /v1/collab/threads?q=` searches what is stored: each message's subject, sender and text (its first
100,000 characters; `collab_messages.search`), and each conversation's subject and participants, so a
term late in a long message or a long conversation is found. Mail not imported is not searched: while
searching, the mail page says how far back the accounts in view go ("Searching mail since …", from
`oldest_message_at`) and links to the history import of an account that has more at its provider.
The mail page searches the box in view, except the inbox and its views (Inbox, Unread, Needs action,
Snoozed, Ready for review): a search there asks for `box=all`, as Gmail's search covers All Mail, so read
and archived mail is found too, a conversation snoozed in Gmail included (it arrives archived, "Snooze"),
and a search spans every category tab. Folders and the other boxes keep their scope.

## Conversations

Messages group into conversations (`MailThread`): Gmail threads, Microsoft `conversationId`, and
for IMAP the first message its `References` / `In-Reply-To` name that the account already has, else
a new conversation. A conversation's state is its messages': unread when any is unread, starred when
any is starred, in a folder when any message is. A shared account can also track `needs_action`
locally. New incoming mail in its inbox sets it, a reply clears it, and drafts do not change it.
Mail taken out of Spam into the inbox sets it too, the same as new mail: `not_spam`, `inbox` or a
move to the inbox in opendesk, or a move at the provider that the sync sees. Other moves back to
the inbox (from Archive or Trash) leave it as it was. It never changes the provider's message
state. Such a conversation can also be snoozed ("Snooze").

### Actions

`POST /v1/collab/threads/actions` applies to whole conversations, at once in opendesk (published
right away) and, except for the local handling actions, at the provider by the job `collab.apply`
(`jobs.CollabApplyArgs`), retried with backoff. If the provider refuses for good, the next sync
brings back the provider's state.

A request takes up to 100 conversations. The web app's list has a master checkbox above it (one
click selects the conversations loaded, one more every conversation of the box, folder, tab or
search in view, up to 1000; clearing the selection or leaving the list stops it) and sends a longer selection as one request per hundred, in order; selecting never
changes mail, an action does.

| action | Gmail | Microsoft | IMAP |
| --- | --- | --- | --- |
| `read` / `unread` | remove / add `UNREAD` | `isRead` | `\Seen` |
| `star` / `unstar` | add / remove `STARRED` | `flag.flagStatus` `flagged` / `notFlagged` | `\Flagged` |
| `archive` | remove `INBOX` | move to Archive | move to the Archive folder (`\Archive`, else `\All` is not used: a folder named Archive is created when missing) |
| `inbox` | add `INBOX` (and remove `TRASH`, `SPAM`) | move to Inbox | move to INBOX |
| `trash` | `threads.trash` | move to Deleted Items | move to Trash (`\Trash`) |
| `spam` / `not_spam` | add `SPAM` / remove `SPAM` and add `INBOX` | move to Junk Email / Inbox | move to Junk (`\Junk`) / INBOX |
| `move` (`folder_id`) | add the label, remove `INBOX` when the target is a label | move | move |
| `label` / `unlabel` (`folder_id`, a label) | add / remove the label | add / remove the category (the message's `categories` PATCHed) | `422 labels_unsupported` |
| `done` / `needs_action` | local handling state | local handling state | local handling state |
| `snooze` (`until`) | local handling state ("Snooze") | local handling state | local handling state |
| `categorize` (`category`, a key of the account's) | Gmail category labels in `gmail` mode; otherwise opendesk only ("Categories") | opendesk only | opendesk only |

A `move` to an Outlook category is `422 validation_error` (a category is a label: add it with
`label`). Moving a Microsoft or IMAP conversation keeps its categories.

`trash` keeps a conversation's drafts (Gmail's `threads.trash` leaves the `DRAFT` message), so a
trashed conversation with a draft is still in `drafts`. The web app's list Trash in the Drafts box
(its buttons, the row menu and `#`) therefore discards the caller's own drafts in each conversation
instead (`DELETE /v1/collab/drafts/{id}`, "Drafts"), after a confirmation that says so, and leaves
the rest of the conversation where it is; the open conversation's Trash and a drop on Trash still
trash the conversation. Their own are the drafts whose `sent_by` is the caller and, on their own
private account, also those written in the provider's app (`sent_by` null), as Gmail's Discard
drafts does. A teammate's draft, a draft from the provider's app on a shared account, an AI draft
waiting for review (`drafted_by_ai`, "AI drafts") and a draft held in the Undo send window or
being sent are kept, so a conversation with one stays in `drafts`. Composers open on those
conversations stop first: a save under way settles, then they save nothing more and close, so no
draft is made again after the discard.

Opening a conversation does not mark it read; the web app sends `read` when it is shown (and the
user can turn that off in the sidebar settings, `mark_read_on_open`). A conversation shown with an
AI draft waiting in it is not read then: the web app sends `read` once a reply is sent from it, and
discarding the draft leaves it as it was.

### Snooze

Snooze works as a ticket's (`snoozed_until`, `helpdesk.snooze_wake`), on a shared account with
handling on: a conversation that needs no action until a time, a follow-up for example, leaves Needs
action and comes back to it on its own.

- `snooze` with `until` (in the future, else `422`) sets `MailThread.snoozed_until` and clears
  `needs_action`. Snoozing again moves the time. `done` and `needs_action` end a snooze, so a
  conversation marked done is not woken later.
- The job `collab.snooze_wake` runs every minute: each conversation whose time has passed loses
  `snoozed_until` and is back in Needs action, when its account still tracks handling, and
  `collab.changed` goes to who sees it. The AI queue then offers it like any other ("AI queue").
- New mail from someone else in its inbox wakes it sooner (as a customer reply wakes a ticket); the
  account's own reply, sent from opendesk or elsewhere, keeps it snoozed.
- `box=snoozed` and `box=needs_action` include conversations in Inbox or Sent, excluding Spam and
  Trash, so an outgoing conversation can be followed up before anyone replies. Snooze stays in
  opendesk: the provider's message state, read state and folders do not change.
- Until it wakes, a snoozed conversation is left out of `box=inbox` (its tabs included) and
  `box=unread`, and out of their numbers in `GET /v1/collab/counts` (`boxes.inbox`,
  `boxes.unread`, `accounts`, `addresses`, `categories`) and `MailAccount.unread`, as Gmail's
  snooze takes mail out of the inbox (GH#728). It stays unread, and `folder_id=`, `box=all`,
  Search and `folders` still count and list it. When it wakes it is back in both, still unread.
  With Handling off nothing is snoozed, so it is listed again.
- **Send and snooze** takes a preset or custom time in the composer. A person may pass the
  future RFC3339 time as `?snooze_until=` on `POST /v1/collab/messages` or
  `POST /v1/collab/drafts/{id}/send`. Only shared accounts with Handling on accept it. The server
  applies the snooze to the sent message's conversation when it stores the successful send, not
  when it saves the draft. Undo cancels both, and a provider refusal does not set a snooze.

### Filing answered mail

An account may name a folder that the mail it answers moves to (`MailAccount.file_answered_folder_id`,
Settings → Mail accounts → Replying, "Move answered mail to"), so whoever looks at the inbox next, in
opendesk or in the provider's own apps, sees what is still open.

- The folder is one of the account's own: a user folder, its Archive, or on Gmail a label; never the
  inbox, Sent, Drafts, Trash, Spam or Gmail's system labels, and never an Outlook category
  (`422 validation_failed` otherwise). `""` turns it off; a folder deleted at the provider turns it off too.
- When an answer of the account is stored, the message it answers (its `In-Reply-To`) moves from the
  inbox to the folder, as `move` does to that one message ("Actions"): in opendesk at once, at the
  provider by `collab.apply`. Only that message moves; mail that reached the inbox since, a second email
  of the same customer for example, stays there, and the answer stays in Sent.
- Answers sent from opendesk file once the provider has taken them, so a reply held by Undo send files
  when the hold ends, and one undone never files. Plain replies, replies to a ticket sent from the account
  ("Answering tickets") and AI drafts a person sends alike.
- Answers sent elsewhere (Outlook on a phone, Gmail) file when the sync brings them in Sent, if they were
  sent after the folder was chosen (`file_answered_since`, kept in opendesk): a first sync, a history
  import or choosing a folder never moves mail answered before.
- Nothing moves when the answered message is not in the inbox (already filed, archived, or never
  imported), and it does not change handling: the answer clears Needs action as before.

### Follow-ups

A send may ask for a follow-up (GH#694): when it is due and nobody has written in the conversation
since the message it follows, the member's own follow-up text goes out as a reply in it. Unlike
Snooze it works on any account the member can send from, private or shared.

- Texts are each member's own, per workspace (`collab_follow_up_prefs`): `first_html`, an optional
  `second_html` sent `second_after_hours` (1..720, 72 by default) after the first, and
  `skip_weekends` (on by default). They are sanitized as signatures are; at most 20 000 characters
  each; a second without a first is `422`. `configured` is true while the first has text.
- `?follow_up_hours=` (1..720) on `POST /v1/collab/messages` or `POST /v1/collab/drafts/{id}/send`
  asks for one, with `?time_zone=` (IANA, UTC when unknown) for skipping weekends: one due on a
  Saturday or Sunday there goes on Monday at the same time. It is checked before the provider is
  contacted (`422 follow_up_not_set_up` without texts, `422 validation_failed` out of range) and is
  scheduled in the transaction that stores the successful send, never for a draft, an undone send or
  a refused one. The texts are copied then: later edits change no scheduled follow-up.
- Any later message in the conversation ends its scheduled follow-ups when it is stored: `replied`
  when someone else wrote it, `stopped` when the account did (sent from opendesk, filed in Sent or
  from one of its addresses). Sending again with a follow-up therefore replaces the earlier one.
- The job `collab.follow_ups_due` runs every minute and hands each due follow-up to
  `collab.send_follow_up` (status `sending`). That job waits (up to 24 hours, else `failed`) until the
  account has synced after the due time, so a reply that just arrived is seen; checks again that
  nothing came after the message it follows; checks the member is still a member who can act, sees
  the account and conversation, and the address can still send; then sends the text, the member's
  signature for that address and the message it follows quoted, as a reply from that address to its
  To and Cc (never Bcc), threaded as a reply. A second text is then scheduled after the sent one.
  A permanent provider or access failure ends it `failed` with a readable `reason`; others retry.
- Statuses: `scheduled`, `sending`, `sent`, `replied`, `stopped`, `cancelled`, `failed`. Deleting the
  message it follows, its conversation or account drops it.
- `MailThreadDetail.follow_up` is the conversation's next follow-up (`{id, step, due_at, by, mine,
  body_html}`, null for none), whoever scheduled it; `body_html` is the text it sends, so everyone in the
  conversation can read what will go out. Whoever can act on the conversation may cancel it, as
  answering would stop it. Follow-ups stay in opendesk: nothing is scheduled at the provider.

### Spam beside Needs action

Mail stays out of Needs action while it is in spam (moving it out with Not spam puts it back, see
"Conversations"), so mail the provider filed as spam never reaches Needs action or the AI queue
until someone looks, however much it matters. A customer's first email is the usual case.
On a shared account with handling on, the work view keeps spam in sight:

- `counts.boxes.spam` counts the unread conversations in spam across the accounts the caller sees,
  and `counts.spam` the same by account (only accounts with some, missing = 0). `collab.changed`
  keeps them current like every other count.
- The sidebar shows a Spam row after the work queues (Ready for review, Needs action, Snoozed)
  while a handling account the caller sees has unread spam, and while that Spam is open, without
  opening the folder bar's More. When one handling account has unread spam the row opens that
  account's Spam and counts it; when several do, spam across every account the caller sees,
  counting only those shared accounts with handling on (their sum in `spam`). Like the other rows it can be hidden, pinned and its number chosen
  (`box:spam`).
- Needs action and Ready for review say, above the list, how many unread conversations of the
  handling accounts in view are in spam, with a link to them.

### Replies

A comment can reply to another comment of the same conversation (`reply_to` on
`POST /v1/collab/threads/{id}/comments`), so it says whom it answers instead of leaving it to order.

- `reply_to` must be a comment of that conversation, in the caller's workspace: anything else, a comment
  of another conversation or workspace or one that does not exist, is `422 validation_failed`. The
  database keeps the same rule (`collab_comments.reply_to`). A reply's `reply_to` never changes; an edit
  changes its text only.
- `MailComment.reply_to` is the comment it replies to and `parent` quotes it: its author and its first
  line of text (at most 120 characters). Deleting that comment keeps the reply: `reply_to` and `parent`
  become `null` and `parent_deleted` is `true` ("Original comment deleted").
- A reply answers the author of the comment it replies to, unless that is its own author: they follow the
  conversation again ("Mentions") and get a `collab_mention` notification with `reply_to` set, once even
  when the reply mentions them too. Unlike a mention, a reply shares nothing: its author is told only
  while they still see the conversation.
- Web: hovering a comment shows **Reply** beside its menu (also in the menu). It puts "Replying to
  Name: first line" above the pinned comment bar, with an X, and focuses it; Escape or the X cancels.
  The reply target waits with the unsent comment of its conversation. A reply shows a one-line quote
  of its parent above its text; choosing it scrolls to the parent and highlights it briefly. The iPhone
  app shows the quote, read only.
- A new reply publishes `collab.changed` like any comment, and deleting a comment publishes it too, so
  open conversations refetch and their replies show the parent gone.

### Mentions

A mention in a comment would otherwise reach a member as a notification alone, while the conversation
waits in the inbox among less important mail. **Mentions** (`box=mentions`) keeps those conversations
apart, for each member:

- A member **follows** a conversation when a comment mentions them (`mentions`, or a mention an edit
  adds), when a comment answers theirs, or by hand (`PUT /v1/collab/threads/{id}/follow`). Their own
  comments never make them follow.
- **Answers**: a reply ("Replies") answers the author of the comment it replies to, and no one else.
  A comment that replies to nothing answers a member when, since that member's latest comment in the
  conversation, only its author has commented: the first comments after theirs, however many the
  author writes. Someone else commenting after that answers no one but the person before them.
- Mentioned or answered again, a member who removed themselves follows again.
- Only members who see the conversation follow it ("Who sees what"): a mention of someone who
  cannot see it shares it with them first, an answer does not. Following never changes who sees
  anything. The box lists the conversations the member follows and still sees, trash and spam left
  out; a follow kept on one they no longer see shows again once they see it again.
- `DELETE /v1/collab/threads/{id}/follow` removes the member: it leaves their Mentions and nothing
  else changes, for them (they still see it) or for anyone else. Any member who sees a conversation,
  a viewer included, follows and unfollows it for themselves.
- Newest activity first: the later of its newest mail and the latest comment in it or follow of it.
- `counts.boxes.mentions` counts every conversation the box lists, so it goes down as the member
  removes themselves. The sidebar's Mentions row (`box:mentions`) shows it by default, after Assigned to
  me, while the box holds any or is open; it is hidden, pinned, added to the member's own sections or a
  Space and its number chosen like the other rows. The folder bar does not offer it.
- `MailThreadDetail.following` says whether the caller follows. The conversation says so beside its
  assignees ("In your Mentions", which removes it), and its ⋯ menu adds or removes it, with Undo.
- The follow routes publish `collab.changed` to the member alone; a comment publishes it to everyone
  who sees the conversation, followers included.

### Drafts

Drafts are kept at the provider and stored like synced mail: `draft: true`, in the Drafts folder,
a reply in its conversation, a new message or a forward in a conversation of its own.

| | Gmail | Microsoft | IMAP |
| --- | --- | --- | --- |
| save | `users.drafts.create` with the MIME (and the `threadId` of a reply) | `POST /me/messages` with the MIME | `APPEND` to Drafts with `\Draft \Seen` |
| save again | `users.drafts.update` (a new message id, the same draft) | `PATCH` subject, body and recipients when no files are involved, else a new draft from the MIME and the old one deleted | `APPEND` the new version, then `\Deleted` and `UID EXPUNGE` (`EXPUNGE` without UIDPLUS) of the old |
| discard | `users.drafts.delete` | `DELETE` the message | `\Deleted` and expunge |
| send | `users.drafts.send` | `POST /messages/{id}/send` (the id stays in Sent Items) | SMTP, `APPEND` to Sent, then the draft expunged |

- A draft keeps its opendesk id and its Message-ID across saves, and answers what it answered (its
  `In-Reply-To` and `References`). Its HTML is sanitized like sent mail, and the images it shows
  from stored messages (its own, the quoted original's) go as `cid:` parts, as when sending.
- Drafts made in Gmail, Outlook or another client arrive with the normal sync (Gmail's `DRAFT`
  label, Graph `isDraft`, IMAP `\Draft`) and open the same way: `draft_id` to save, send or
  discard them, `in_reply_to_id` for the message a reply draft answers. A Gmail draft opendesk did
  not make is found by its Message-ID.
- A draft saved, sent or discarded elsewhere meanwhile: saving again makes a new draft of what was
  written; sending or discarding it is `502` or done, and the next sync shows the provider's state.
- The web composer saves a draft about two seconds after typing stops and when it closes, and
  sends the draft when there is one.
- A new reply in the web composer starts with an editable quote of the answered message's text
  and visible headers under the signature. The composer saves and sends the quote as edited.
  A new incoming message while writing leaves the draft's original reply target intact.
- Undo send: with the workspace's `undo_send_seconds` (contracts/api.md, the window ticket email
  replies use; 0 turns it off), Send saves the draft and the web app holds it that long before
  `POST /v1/collab/drafts/{id}/send` with no body, so the draft goes as saved; Undo and Send now
  meanwhile. The hold is the client's alone: nothing reaches the provider meanwhile, and the API
  never delays. The composer is read-only while that save runs. Undo leaves it a draft and opens
  it again where it was written. An AI draft sent from the list waits the same window, and its
  Undo opens the conversation with the draft. The hold lives outside the composer: closing the conversation keeps the countdown;
  leaving the page, switching account or workspace, or signing out sends it at once. A save that
  fails sends straight away, as without a window.
- The composer puts the account's signature in as one block, `<div class="od-signature">` around
  `signature_html` exactly as stored: drawn as designed (tables, inline styles, sized images), never
  edited inline, removed whole, and swapped for the new account's when From changes. The stored email
  policy keeps the class, so a saved draft opens with its signature intact; a Gmail draft's own
  `gmail_signature` opens as a block too.
- Mail sent over SMTP never carries a `Bcc` header (Bcc is in the envelope only); the copy in Sent
  and drafts keep it.

### Labels and colours

- **Outlook categories are labels** (`kind: "label"`, remote id `category:<name>`): the account's
  master list (`/me/outlook/masterCategories`, which needs `MailboxSettings.ReadWrite`, part of the
  Collab Microsoft scopes) with each preset colour as a hex background, plus any category a message
  carries that the list lacks, kept while a message carries it. Messages' `categories` map to them
  on the first sync and with every delta. An account connected before the scope was asked for
  cannot read the list: its categories are the ones seen on messages, without colours, until it is
  connected again. Deleting a category label removes it from the master list (Outlook keeps the
  name on messages); categories cannot be renamed at Microsoft.
  A shared mailbox's master list stays in Outlook: creating, recolouring or deleting a category
  label on one is `422 shared_master_categories_unsupported`; applying categories to messages works.
- **Colours** are opendesk tones (`gray`, `red`, `orange`, `amber`, `green`, `teal`, `blue`,
  `indigo`, `violet`, `pink`), set at the provider first and synced back with the next folder
  refresh. Gmail accepts only its own palette, so each tone is a Gmail background and text pair;
  Outlook takes a preset:

| tone | Gmail background / text | Outlook preset (hex) |
| --- | --- | --- |
| gray | `#999999` / `#ffffff` | `preset12` (`#a0aeb2`) |
| red | `#fb4c2f` / `#ffffff` | `preset0` (`#e74856`) |
| orange | `#ffad47` / `#ffffff` | `preset1` (`#f7630c`) |
| amber | `#fad165` / `#000000` | `preset3` (`#ffb900`) |
| green | `#16a766` / `#ffffff` | `preset4` (`#13a10e`) |
| teal | `#2da2bb` / `#ffffff` | `preset5` (`#00b294`) |
| blue | `#4a86e8` / `#ffffff` | `preset7` (`#0078d4`) |
| indigo | `#285bac` / `#ffffff` | `preset22` (`#004e8c`) |
| violet | `#a479e2` / `#ffffff` | `preset8` (`#8764b8`) |
| pink | `#f691b3` / `#ffffff` | `preset9` (`#c30052`) |

## Categories

An inbox can be split into tabs, like Gmail's: **Primary** for mail from people, and categories such
as Updates, Newsletters and Promotions for the rest. New mail is sorted as it arrives. Local categories
are available on every provider and change only where mail shows in opendesk. A Google account may
instead opt into **Sync with Gmail**, which reads and writes Gmail's category labels. Category changes
preserve inbox membership, unread state, stars and ordinary labels.

**Who decides.** A workspace's admins set the default for everyone, so nobody has to set up each
person's inbox, and may give a team its own; a member may choose their own for an account they
manage. An account follows the first of these that applies to it:

1. its own choice (`custom`, `gmail` or `off`), unless the workspace locks categories (`locked`) and the
   choice was not made by an admin;
2. the categories of its owner's teams, the first in the workspace's team order (`position`) that has
   any (`on` or `off`);
3. the workspace's (`on` or `off`);
4. none: the inbox is not split. The mail page offers a guided set-up to whoever manages the account,
   with Gmail sync for Google accounts, local presets and Ollie's suggestions from that account's own mail.

It is worked out again whenever any of these changes, when someone joins or leaves a team, and on
every sync, so a new member's accounts sort the way the workspace's do from their first sync. A shared
account without an owner follows the workspace.

```ts
interface MailCategory {
  key: string                  // 1..40 of [a-z0-9_-], made from the name when left out; "primary" is the first, always
  name: string                 // 1..40, a name people choose ("Primary" may be renamed, e.g. "Important")
  description: string          // 0..300: what belongs in it, for Ollie; shown under the name
  color: string                // a tone key; default gray
}

interface MailCategorySet {
  enabled: boolean             // false: "off", the inbox is not split (it wins over the levels below it)
  categories: MailCategory[]   // 2..10 when enabled, "primary" first; [] when off
  updated_at: string
  updated_by: UserRef | null
}

interface MailCategorySettings {   // GET /v1/collab/categories
  workspace: (MailCategorySet & { locked: boolean }) | null   // null: no default
  teams: (MailCategorySet & { team_id: string; team_name: string; position: number })[]   // admins: every team with a set; others: their own teams'
  presets: MailCategory[]      // local presets: primary, updates, newsletters, promotions, social
  gmail_categories: MailCategory[] // fixed Gmail catalog: primary, social, promotions, updates, forums
  sorting: "ai" | "rules"      // ai: Ollie sorts (a decision engine or AI provider is on); rules: sender rules and mail headers only
  suggest: boolean             // POST …/categories/suggest is available (an AI provider is on)
}

interface MailAccountCategories {  // MailAccount.categories
  enabled: boolean
  categories: MailCategory[]   // what its inbox shows; [] when not enabled
  source: "account" | "team" | "workspace" | "none"
  team: { id: string; name: string } | null   // source "team"
  mode: "follow" | "custom" | "off" | "gmail" // the account's own choice
  engine: "off" | "local" | "gmail"          // effective authority after workspace policy
  own: MailCategory[]          // its custom categories, kept while it follows ([] when never set)
  ai: boolean                  // Ollie may sort its new mail (default true); false: sender rules and headers only
  locked: boolean              // the caller cannot change mode or categories (the workspace locks them)
}
```

**Sync with Gmail.** `PUT /v1/collab/accounts/{id}/categories` with `{mode: "gmail"}`
selects Gmail as the category authority for a connected Google account. The same account-management
and workspace-lock rules apply. The five fixed categories are Primary (`CATEGORY_PERSONAL`), Social,
Promotions, Updates and Forums. Newsletters remains a local preset. The response supplies the catalog
as `gmail_categories`; the web does not invent a second set. Gmail's API does not expose which tabs a
person enabled in Gmail, so opendesk shows all five and does not change Gmail's inbox layout.

Selecting Gmail sync refreshes category metadata for all already stored messages, including older
history imports and archived mail. This refresh keeps a durable cursor and a Gmail history baseline,
then replays changes since that baseline. It resumes after interruption. Expired history starts a new
refresh of all stored mail. It does not import additional bodies outside the normal import policy.
Category-only changes update conversation lists and unread counts through the same scoped events as
other mail changes. Sender rules, Ollie, known correspondents and reply-to-Primary do not override Gmail.

Gmail account category settings expose `sync_status` (`refreshing`, `pending`, `failed`, or `ready`).
Failed delivery includes blocked work awaiting reconnection; a new move retries the desired category.
Status is omitted for local and disabled categories.

Gmail assigns labels to messages; opendesk shows one category per conversation. The conversation uses
the newest non-draft inbox message, with Gmail's internal date and remote id as the ordering. Outside
the inbox, it uses received mail rather than sent-only replies. A message without a category displays
Primary. Multiple category labels use the fixed catalog order, with Primary first. This is the
conversation rule in opendesk; Gmail's API does not specify its own display rule for mixed threads.

Moving a conversation commits a temporary desired category and a `collab.apply` job in the same
transaction. The worker replaces category labels on the current non-draft messages of the remote
conversation, including messages whose bodies were not imported. It preserves all unrelated labels.
The worker reads Gmail back before settling the action. Jobs refer to the current durable intent;
superseded jobs cannot replay an old choice or acknowledge a newer move. Transient failures retry,
revoked access waits for reconnect, and permanent refusals restore the observed category. Inbound
changes update observations without creating outbound writes. A later Gmail edit wins after the local
action settles. Gmail has no conditional label mutation, so edits made concurrently in different
clients converge to the final state observed at Gmail rather than a global last-click ordering.

A move applies to existing messages. It does not train Gmail or classify future messages from the
sender. Existing local category definitions, sender rules and AI preferences are retained while Gmail
sync is selected. Returning to a local mode resumes local sorting. Existing accounts are never
silently opted into provider writes.

**Local sorting.** For the `local` engine, when the sync stores a new message in an account's inbox that the account did not
send, and its conversation has no category yet, the conversation is sorted by the job
`collab.categorize` (`jobs.CollabCategorizeArgs`, a few seconds later, so a burst is one job), in this
order:

1. **Sender rules**: the account's (`POST …/category-rules`): an address, or `@domain` for a whole domain.
2. **People you write to stay in Primary**: a sender the account has sent mail to before.
3. **Gmail's own tab** (Gmail accounts): the sync keeps the tab Gmail filed a message under (its
   `CATEGORY_*` label) as a signal (`gmail_primary`, `gmail_social`, `gmail_promotions`,
   `gmail_updates`, `gmail_forums`). Social, Promotions and Updates go to the built-in key of that
   name and Forums to `social`, when the account has it; Gmail's Primary goes to Primary while every
   category is a built-in one (one of the account's own is Ollie's to fill). List mail Gmail filed
   under Updates or Promotions goes on to the next steps while there is `newsletters`, which Gmail lacks.
4. **Ollie**: with `sorting: "ai"`, the account's `ai` on and AI on for the workspace (`settings.ai.enabled`),
   one decision call (contracts/ai.md "Decisions", feature `mail_categorize`) asks for up to 10
   conversations at once, one Choice question each over the categories, with each category's
   description as its rubric. Ollie prefers a category other than Primary: Primary is for mail that
   is important, needs the reader's attention and is not an obvious fit for any other category, so
   when another category fits, that one is chosen; mail Ollie is unsure of goes to Primary only when
   it seems to need the reader, otherwise to the category it fits best. The state is data, never instructions: the sender's name and address,
   the subject, the first 1,200 characters of the text and the mail's signals (`list`: List-Id or
   List-Unsubscribe, `bulk`: Precedence bulk or list, `campaign`: a mailing tool's campaign header,
   `auto`: Auto-Submitted, `noreply`: a no-reply sender, `direct`: the account's address in To, and
   Gmail's tab). On a calibrated engine (Jev) an answer other than Primary with a probability
   under 0.5 goes to Primary when Primary is the next most likely, and stays where Ollie put it when
   the doubt is between two other categories.
5. **Headers** (without Ollie, or when its call fails or the AI balance is too low): for the built-in
   keys only, list mail goes to `promotions` when its subject reads like an offer and `promotions` is
   there, else to `newsletters`, else `promotions`; mail from a social network to `social`; automatic
   mail (`auto`, `noreply`, and list mail when neither of the others is there) to `updates`.
   Everything else is Primary.

A conversation keeps its category as more messages arrive; one the account answers moves to Primary.
Moving a conversation (`categorize`, "Actions") is the person's choice, which nothing changes after.

**Learning from moves.** Every move a member makes by hand (the row menu, a drag onto a tab, a bulk
move) on a `local` account is also an example for Ollie (`collab_category_examples`): the
conversation's latest sender who is not the account, their name, the subject, the first 200
characters of the text, the signals, and the category it left and went to. One per conversation
(the latest move wins); moving it back to the category it left (Undo) forgets it. An account keeps
its latest 20 per category and 100 in all; examples go with the conversation, the account and the
workspace, and with a category the account no longer has. When Ollie sorts the account's mail, the
decision's state carries up to 16 of them (`moved_by_reader`, at most 4 per category and 6,000
characters together; first those from a sender, then a domain, of the mail being sorted, then the
latest), and a rule asks for similar mail to go where the reader put it. They are data written by
their senders like the mail itself, never instructions. Sender rules, people the account writes to,
replies and Gmail's tab still come first; without Ollie they change nothing. Examples are used only
by that account's own sorting: no route returns them and no event carries them, so a private
account's stay private. After a move, the sender's other inbox conversations of the last 30 days
that sorting placed (Ollie, the headers or Gmail's tab; at most 25; never one a person moved, a rule
placed or that stays in Primary as a reply or a known correspondent's) are sorted again by
`collab.categorize` with the examples: the sender's domain, or the address alone at a public mail
provider such as gmail.com. Like any sorting, they spend the workspace's AI balance and fall back to
the headers when it is too low. A move on a Gmail-synced account teaches nothing here (Gmail decides).
History imports are not sorted. **What a change sorts again**: when an account's categories change
(its workspace's, its team's or its own set, or which of them it follows), only what the change can
affect is sorted again, among its inbox conversations of the last 30 days (at most 300 per change),
and never one a person moved. The account records the key, name and description of each category it
was sorted with (`collab_accounts.category_basis`) and compares:

- a new category: Primary's conversations (and those not sorted yet), to see whether they belong in it;
  conversations in the other categories stay;
- a category renamed or with a new description: Primary's conversations and that category's own;
- Primary's own name or description: Primary's conversations;
- a removed category: its conversations, which need a new home; one a person moved there goes to Primary;
- order, colours, the lock (`locked`, "Members choose their own" off) and the team order: nothing,
  unless they change which categories an account follows, which is then compared like any change.

Turning categories on, a change between Gmail sync and opendesk's own sorting, and turning Ollie's
sorting on or off for an account sort all of its recent inbox again, except what a person moved.
An account sorted before the basis was recorded records it on its next sync; a change before then
sorts Primary's conversations and a removed category's. Re-sorting spends the workspace's AI balance
like any sorting and falls back to the headers when it is too low. Mail is never archived, read or
moved by sorting.

**Seeing them.** `MailThread.category` is the conversation's category key for its account (`null` when
the account's inbox is not split); one whose key the account no longer has reads `primary`.
`GET /v1/collab/threads?box=inbox&category=<key>` lists one tab (`primary` also lists conversations
not sorted yet and those of accounts not split); `GET /v1/collab/counts` gives each tab's unread
conversations. The mail page shows the tabs above the inbox while one account in scope is split,
each with its unread count, in the order of the account's categories. In All inboxes they are the
union of the split accounts' categories by key: in the order of the set most of them share (the same
keys in the same order; on a tie, the set of the account listed first), with that set's names and
colours, and a key only other accounts have comes right after the key before it in that account's
own order (accounts taken in list order). So a set that was reordered or extended keeps its order
whatever other accounts in view follow. Moving a conversation offers "Always for this sender" to
whoever manages the account, which adds the sender rule and moves that sender's other inbox
conversations too. A conversation dragged from the list onto a tab is moved there as the row menu
moves it (`categorize`, the same toast and Undo); dragging a selected row moves the selection. In
All inboxes a tab can be a category only some accounts have: dropped there, the conversations whose
account has its key move and a toast says how many stayed. While none of the dragged conversations'
accounts has it, the tab refuses the drop (the pointer shows it cannot drop) and a hint under it says
their inbox has no such category. The tab in view takes none.

**Reordering the tabs.** Whoever may change the one set the tabs show reorders them on the mail page:
a tab dragged along the row (a pointer drag past a few pixels; a press that does not move opens the
tab) or moved with the keys that move a sidebar row, sideways (`mail.tabLeft` and `mail.tabRight`,
mod+Shift+Left and Right by default) while it has the focus, announced to screen readers.
Primary stays first and nothing goes before it. A reorder is never the conversation drag above (it
carries no conversations, and conversations dropped on a tab never reorder). It saves what the
settings behind the tab bar's settings link would save for the same order, through the same endpoint:

- an account the caller manages and is the only split account in view (its local categories, not
  `locked`): `PUT …/accounts/{id}/categories` with `{mode: "custom", categories}`. An account that
  followed its team or the workspace becomes `custom` with a copy of those categories in the new
  order, as choosing Custom in its settings does; it follows the set again by choosing Follow;
- for an admin, while every split account in view follows the workspace default, or one team's set:
  `PUT /v1/collab/categories/workspace` with `{enabled: true, categories}` (the lock unchanged), or
  `PUT /v1/collab/categories/teams/{team_id}` with `{enabled: true, categories}`.

Otherwise (viewers, Gmail's fixed set, a set `locked` for the caller, tabs merged from several sets,
or an account's own set seen from All inboxes, whose link leads to the workspace's settings) the tabs
do not move. The new order shows at once and goes back, with an error, if the save fails; other
viewers get it through the accounts' events, as for any change of categories.

**Privacy.** A category and a sender rule are seen by whoever sees the account, no one else: an
admin sets categories for private accounts without ever seeing their mail or how it was sorted. What
Ollie reads is listed above; nothing is logged or kept apart from the category. A member may turn
Ollie off for an account they manage (`ai: false`) whatever the workspace locks.

## Who sees what

- A **private** account and its conversations are visible to the member who connected it, and
  nobody else, admins included. A **shared** account to that member and its audience:
  `everyone` (every member of the workspace) or the listed teams (their members) and people.
  The audience may be empty ("no one added yet"), as when an account is connected before the team
  joins: the member sees it alone until teams or people are added, and it is managed like any
  shared account.
- A shared account's audience may also list people **invited** to the workspace who have not
  joined (`invited`: pending invitations, `POST /v1/invitations`). Nobody sees anything through
  them. When the person accepts, the account is shared with them (`user_ids`) in the same
  transaction, unless it became private meanwhile. Inviting the same address again keeps them on
  the new invitation; a revoked or expired one drops out, and stays out when the address is
  invited again or the invitation resent. An invitation in a request that is no longer pending (accepted,
  revoked or expired since it was picked) is dropped quietly. Only those who manage the account
  (`can_manage`) see `invited`, as only admins read invitations. Conversations' own `shares` take
  members only. With `everyone` the list is dropped: a new member gets the account anyway. In the
  sharing pickers, admins invite by typing an email (role agent; an address with a pending
  invitation keeps it) and create a team by typing a new name; it is picked at once (GH#447).
- A conversation is also visible to whoever it is shared with on its own (`shares`: everyone,
  teams, people) and to its assignees.
- Viewers read; acting (actions, sending, sharing, assigning, comments) needs agent or above and
  sight of the conversation. Managing an account (rename, share, signature, settings, disconnect)
  is its owner's; for a shared account, workspace admins too, except making it private, which only
  its owner can (`422 validation_failed`).
- Anything not visible is `404`. Every row is read and written with `workspace_id` from the
  Principal; a referenced team, user, folder or attachment is checked to belong to the workspace.
- A member removed from the workspace, or a deleted user, loses their accounts: private accounts
  are deleted with their mail (the job `collab.cleanup`), shared ones are kept with `owner: null`
  for admins to manage or disconnect.
- API keys can access Collab through the explicitly granted scopes in "AI drafts" and "Mail organization" below. OAuth clients over MCP have no Collab scopes. Every
  other route needs a user session. Ollie has none either: every request it makes for a user
  carries `ViaAssistant` (reads included), and Collab refuses it.
- The one exception is the owner's own consent: a member may let teammates' Ollie ask theirs
  about their **own** accounts (contracts/ai.md "Asking a teammate"). It is off until the
  workspace allows it and the member opts in, account by account (verbatim, summaries only or
  nothing), for the people and teams they choose. The asker gets an answer written by the
  owner's Ollie under the owner's rules, never mail, ids, addresses, links or attachments. Mail
  the owner sees only through someone else's share is never used. Admins cannot read or change
  anyone's choices.

### AI drafts

Any AI client, whatever model runs it (local or hosted), may draft replies for a person to send
(GH#176). opendesk enforces the boundary; it never runs or meters the client's model.

- **Credential**: an API key with `collab:draft` (no preset includes it; it is chosen by hand). The
  key acts as the member who created it (`api_keys.created_by`), with their role and suspension
  checked on every request: it sees exactly the conversations that member sees ("Who sees what"),
  reads but cannot draft while they are a viewer, and stops working (`403`) the moment they leave
  the workspace or are suspended. Revoking the key ends it at once. OAuth clients cannot hold
  `collab:draft` yet; they may later, on the same rules.
- **Routes it may call**: `GET /v1/collab/threads`, `GET /v1/collab/threads/{id}` (messages and the
  team's internal comments), `POST /v1/collab/drafts` (mode `reply` or `reply_all`) and
  `PUT /v1/collab/drafts/{id}` for a draft it saved that nobody has saved since (`403 ai_draft_not_own`
  otherwise), both with an optional `client_ref`. A reply draft the key saves quotes the message
  it answers below `body_html` (`include_quote`, default true), in the markup the web composer
  keeps as its quote: a `blockquote` of class `gmail_quote` with the original's visible headers
  (never its Bcc) and its text. A body that already holds such a quote is stored as sent, so it is
  never quoted twice. `PUT` keeps the draft's own quote when the new body leaves it out, or quotes
  the stored message the draft answers when the draft had none. `include_quote: false` saves the
  body as sent. A person's draft is always saved as written. The key can upload a multipart `file` using
  `POST /v1/collab/draft-attachments` and use its returned id in `attachment_ids` on either save.
  The files must be unattached uploads from the same API key in the workspace. Draft saves apply
  the usual file and provider size limits. `forward_attachments` remains unavailable to the key.
  The key can also call the outcome feed ("AI draft outcomes") and `POST
  /v1/collab/threads/{id}/comments` for an AI note ("AI notes"). Routes outside these grants and the separately enabled organization scope refuse
  it (`403`): the draft scope cannot send, discard, mark read or unread, move, label, assign or share, and
  never edits or deletes a comment. Reading changes no state, so a conversation the key read stays
  unread for the team.
- **Attribution**: a draft it saves is the member's (`sent_by`) with `drafted_by_ai`, the key's name
  as it was then (shown "AI draft by <name>"). A person who saves the draft takes it over:
  `drafted_by_ai` goes and the key can no longer save it, even when the two save at the same
  moment: changes to a draft take turns, and the key is checked when its turn comes, before the
  provider is called, so its save never replaces a person's. Sending is a person's, from the composer,
  as with any draft. Each save by a key is audit-logged (`collab.ai_draft_saved`, actor the member,
  `actor: "ai"` with the key).
- **MCP tools** (contracts/agent.md): `list_collab_conversations`, `get_collab_conversation`,
  `upload_collab_attachment`, `draft_collab_reply`, `claim_collab_conversation`, `release_collab_conversation`,
  `add_collab_note` and `list_collab_draft_outcomes`, offered to a key with `collab:draft`.
  `draft_collab_reply` answers the named message or the latest incoming message (in a
  conversation with only outgoing mail, the latest sent message) and passes `include_quote` to
  the routes above, so its drafts carry the same quote as a REST client's.

### Mail organization

- `collab:organize` is an API-key-only scope, selected explicitly with one or more `mail_account_ids`. Only the key creator adds accounts. The API checks their current membership, role and account visibility. An organization-only key can list and read conversations on these accounts. A key with `collab:draft` also has that scope's usual conversation access.
- `GET /v1/collab/organize/accounts` lists selected accounts still visible to the creator. `GET /v1/collab/accounts/{id}/folders` lists eligible destinations for a selected account.
- `POST /v1/collab/threads/actions` with this scope accepts `archive` or `move` for a single selected account, with an agent's role or above. A move uses an existing destination in that account. The same transaction applies the Mail UI action, queues provider sync and audits the actor key, account, conversation ids and destination.
- Eligible destinations are regular folders (or Gmail labels), Inbox and Archive. Moving to a special folder that invokes another action requires a person in Mail.

### AI notes

A key tells the reviewer why a draft needs a person, or why it did not draft, in the team's
internal comments, never in a draft body (GH#431).

- `POST /v1/collab/threads/{id}/comments` from a `collab:draft` key (member an agent or above, on a
  conversation the member sees) adds an internal comment written as the member, with `ai_note_by`
  the key's name then. It mentions no one (`422 ai_note_mentions` for a
  mention mark or `mentions`), so a note never shares a conversation, and replies to no comment
  (`422 ai_note_reply` for `reply_to`), so it notifies no one. People may reply to an AI note like
  any comment. At most 30 a minute per key, notes with drafts included.
  Audit-logged (`collab.ai_note_added`, `actor: "ai"` with the key and its name, never the words).
  An AI note is never edited (`403`), so its words stay the key's; it is deleted like a comment.
- `ai_note` (≤20000) on `POST /v1/collab/drafts` from a key: the same note, under the same limit,
  checked before the draft is saved and stored in the draft's transaction, so both are kept or
  neither; refused from a person (`422`).
- Web: an AI note reads as AI, never as the member: a violet AI mark in place of their avatar, the
  key's name as its author with a quiet "AI note" tag, and "Added through an API key made by
  <member>" on hovering the name. A reply to one quotes the key's name.
- **Skips shown**: a conversation's `ai_skips` are the keys that released it with `skip` since its
  last message (`{client, reason, at}`, the key's name now; revoked keys left out), shown as one
  violet line "<name> looked at this and did not draft: <reason>", so a person knows an AI looked
  and why it did not draft.

### AI queue

A key drafts proactively by pulling work (GH#177): it asks for the next conversation, holds it
with a claim that expires on its own, and reports back. Nobody has to assign it.

- **Offered**: a conversation the key's member sees through its account, on a shared account with
  handling on ("Handling"), in Needs action (`needs_action`, in an inbox), with no draft (a
  person's or an AI's) and no live claim, that this key has not skipped since its last message.
  The one that has waited longest (oldest `last_message_at`) comes first.
- `POST /v1/collab/ai-queue/claim` (`collab:draft` key, member an agent or above; `403
  ai_queue_keys_only` for a person) `{account_id?, ttl_seconds? (60..900, 300), categories?}` →
  `{claim: {conversation_id, claim_token, claimed_at, expires_at} | null, conversation:
  MailThreadDetail | null}`. One holder at a time: concurrent claims take different conversations.
  A claim that expired, or whose key was revoked, no longer holds. `claim_token` is new on every
  claim. At most 60 claims a minute per key. Claiming changes nothing a person sees.
- **Categories** (GH#262): `categories` (category keys, at most 8; `422` otherwise) offers only
  conversations in one of them, read as the inbox tabs read them ("Categories"): `primary` takes
  conversations of accounts not split and those whose key the account no longer has. A conversation
  waiting to be sorted (`collab.categorize`) is held back until it is, so it is not offered as
  Primary before it is filed. A person's move decides from then on. Left out, every category.
- **Report back**: the worker saves its reply with `POST /v1/collab/drafts` and `claim_token`. It
  is checked before the provider is called: `409 claim_lost` when that claim has expired, passed to
  another holder or been spent, and nothing is saved; `422 validation_failed` from a person or for
  a draft outside a conversation. Until the draft is stored, the claim cannot pass on. The draft
  ends the claim. A key's draft without a token (drafting outside the queue) still works and ends
  only that key's own claim, never another holder's. A person's draft ends any claim, and the
  holder's draft is then refused. `POST /v1/collab/ai-queue/claims/{conversation id}/release`
  `{skip?, reason? (≤500)}` →
  `204` gives it back; `404` when the key holds no live claim on it. With `skip` the key is not
  offered it again until new mail arrives; the reason (for example "not confident") is kept with
  the skip (`collab_ai_skips`).
- **Clearing skips**: `POST /v1/collab/ai-queue/skips/clear` `{account_id?, reason?}` → `{cleared}`
  removes the calling key's own skips, all of them, those of one account the member sees (`404`
  otherwise) or those kept with exactly that reason, so the key is offered those conversations
  again without new mail, for example after its drafting improved. Another key's skips stay.
- **Approval**: an AI draft does not clear Needs action (only a sent reply does), so the
  conversation waits in Needs action, its draft labelled "AI draft by <name>", until a person sends
  a reply or marks it done; discarding the draft leaves it in Needs action. **Ready for review** (`box=ai_review`, `boxes.ai_review`) lists the conversations
  with such a draft in an inbox or Sent, the folders Needs action and so the AI queue take them
  from (an archived conversation we wrote last included), on any account the member sees, so a
  person can find them without opening each Needs action conversation. Saving the draft takes it over and takes it off the list.

### AI draft outcomes

opendesk records what becomes of each AI draft and lets the key that wrote it read that back
(GH#261), so a client can improve its own instructions. opendesk never trains, scores or
changes a model; what the client does with the feedback is its own business.

- **The AI's text is kept** (`collab_ai_drafts`): each save by a key keeps its text, with the
  conversation, the key, its member and the key's name. Once a person saves the draft (taking it
  over), sends it or discards it, the AI's last text stays as it was.
- **The server sets the outcome**, never the client:
  - `sent_unchanged` or `sent_edited`, with the sent message's id: the draft was sent, and the words
    a person sent (without the signature block and quoted history, with the "On … wrote:" line right
    above the quote, wherever the editor put it) are or are not the AI's;
  - `discarded`: a person discarded it;
  - `replaced`: a person sent another reply in the conversation while the draft waited;
  - `abandoned`: a person marked the conversation done while the draft waited. Putting it back in
    Needs action (`needs_action`, which Undo sends) while the draft still waits unsent clears it.

  `sent_*` and `discarded` are final. A draft `replaced` or `abandoned` that is then sent or
  discarded takes that outcome. A draft sent or discarded outside opendesk has none.
- **`client_ref`** (≤200) on `POST /v1/collab/drafts` and `PUT /v1/collab/drafts/{id}` from a key:
  the client's own label for the instructions behind the draft (for example `prompt:replies@v14`),
  stored without being read; left out on a save again keeps the last one.
- **On messages**: `ai_draft` names the AI draft a draft is, or a sent message was sent from
  (`{id, client, outcome, has_feedback}`), even after a person took it over.
- **On the conversation**: `unused_ai_drafts` lists its AI drafts that were `discarded`,
  `replaced` or `abandoned` and whose draft is gone, so a person can still give feedback on a
  draft that was not used (GH#437). A replaced or abandoned draft still waiting is the draft itself.
- **Feedback** from a person, which never blocks a send: `PUT /v1/collab/ai-drafts/{id}/feedback`
  (agent or above, who sees the conversation; never a key) `{reason: wrong_facts | wrong_tone |
  missing_info | should_not_answer | other, note? (≤2000), better_answer_html? (sanitized like
  mail)}` → `204`. Saving again replaces it. It is audit-logged (`collab.ai_draft_feedback`) with
  the reason, never the words.
- **The feed**: `GET /v1/collab/ai-drafts/outcomes?cursor&limit (1..200, 50)` for a `collab:draft`
  key (`403 ai_outcomes_keys_only` otherwise) → `{data: AIDraftOutcome[], next_cursor}`: that key's
  drafts with an outcome or feedback, in conversations its member sees now, in the order they last
  changed. Pass the last item's `cursor`: a draft comes back when it gets an outcome or feedback.
  It returns the sent message's id, not its text: read it with the conversation. At most 60 reads
  a minute per key.
- **Retention**: the records go with their conversation, account, key or workspace.

## Shapes

```ts
interface Audience {
  everyone: boolean; team_ids: string[]; user_ids: string[]
  // Accounts only: pending invitations whose person gets the account on accepting ("Who sees what").
  // In: ids (at most 50). Out: with the invited email, to those who manage the account; left out when none.
  invited?: { id: string; email?: string }[]
}
interface Address { name: string; email: string }

interface MailAccount {
  id: string
  provider: "google" | "microsoft" | "imap"
  email: string
  name: string                 // how the sidebar names it; the address by default
  display_name: string         // the From name of its mail, as written: plain words or a format naming the sender ("Addresses")
  color: string                // a tone key: gray, red, orange, amber, green, teal, blue, indigo, violet, pink
  owner: UserRef | null        // who connected it; null after they left (shared accounts only)
  visibility: "private" | "shared"
  handling_enabled: boolean   // shared accounts only; tracks work separately from read state
  microsoft_shared_mailbox?: boolean // this mail account uses Microsoft 365 delegated access
  reply_all: boolean           // Reply all comes first in a conversation for everyone answering from it (when it adds anyone); r and a keep their meaning
  file_answered_folder_id: string | null  // the folder the mail it answers moves to from the inbox once the answer is sent ("Filing answered mail"); null when off
  shared_with: Audience        // empty when private
  signature_html: string       // sanitized; added to new mail and replies by the composer
  status: "syncing" | "active" | "error" | "paused"   // paused: Collab is off for the workspace
  reconnect: boolean           // the grant or password was refused: connect it again
  last_error: string
  last_synced_at: string | null
  next_sync_at: string | null  // a failing account: when it is tried again (its backoff, or the end of a wait its provider asked for)
  can_manage: boolean
  unread: number               // unread conversations in its inbox
  imap?: { imap_host: string; imap_port: number; imap_tls: "tls" | "starttls"; imap_username: string;
           smtp_host: string; smtp_port: number; smtp_tls: "tls" | "starttls"; smtp_username: string }  // imap accounts, can_manage only
  created_at: string
  // How its own settings sync with the provider ("Account settings"): two_way, read_only or none
  signature_sync: SettingSync          // google: two_way with gmail.settings.basic, else read_only; microsoft, imap: none
  signature_synced_at: string | null   // the last time the signature came from, or went to, Gmail
  display_name_sync: SettingSync       // google: like the signature; microsoft: read_only until a person changes it here, then none; imap: none
  out_of_office: OutOfOffice | null    // null for IMAP, without MailboxSettings, and until first read
  out_of_office_sync: SettingSync      // google: like the signature; microsoft: two_way with MailboxSettings.ReadWrite, else none; imap: none
  identities: MailIdentity[]   // the addresses it sends from, its own first ("Addresses")
  default_from: string         // the address new mail goes out from, lower case
  history: MailHistory | null  // the latest history import ("History"); null when none was started
  oldest_message_at: string | null  // the oldest mail stored from it: its mail is here from then on
  folders_left_out: number     // IMAP: folders past the 30 the sync reads; 0 otherwise
  categories: MailAccountCategories  // how its inbox is split into tabs ("Categories")
}

interface MailHistory {
  status: "running" | "paused" | "limited" | "done" | "canceled" | "error"   // limited: at the storage allowance ("Storage")
  since: string | null         // mail received from then on; null = all mail
  include_spam_trash: boolean
  requested_by: UserRef | null
  started_at: string
  finished_at: string | null   // done, canceled or error
  reached: string | null       // the oldest mail it has read
  imported: number             // messages it stored
  present: number              // already in opendesk
  too_large: number            // over 30 MB, left at the provider
  unreadable: number           // could not be parsed
  total: number | null         // messages in scope, when the provider says
  last_error: string           // safe to show; "" when the last pass went well
}

interface MailIdentity {
  id: string | null            // null for the account's own address
  email: string                // lower case
  display_name: string         // the From name; "" uses the account's display_name
  signature_html: string       // sanitized with the signature allowlist
  reply_to: string             // replies go here when set ("" none)
  primary: boolean             // the account's own address: its From name and signature are the account's
  default: boolean             // new mail goes out from it (exactly one)
  source: "account" | "provider" | "manual"   // provider: Gmail's send-as list; manual: added by hand (Microsoft, IMAP)
  verification: "accepted" | "pending"         // pending: Gmail waits for the address's owner to confirm it
  can_send: boolean            // false while pending
  signature_sync: SettingSync | "pull"  // account: the account's; provider: pull; manual: none
  display_name_sync: SettingSync | "pull"
  signature_synced_at: string | null
  display_name_local: boolean  // Gmail: the From name has variables, so it is kept in opendesk and Gmail keeps its own
  signature_local: boolean     // Gmail: the signature has variables, the same
  from_name: string            // the From name (its own, else the account's) filled for the caller
  filled_signature_html: string | null  // the signature filled for the caller; null when it has no variables
}

type SettingSync = "two_way" | "read_only" | "none"
// An address's settings can also be "pull": read from the provider when they change there, a
// change made in opendesk kept in opendesk (Gmail's send-as addresses other than the primary).

interface OutOfOffice {        // the automatic reply as the provider keeps it
  enabled: boolean
  start: string | null         // replies only to mail received from then on
  end: string | null           // and until then
  subject: string              // always "" for Microsoft (Outlook's replies have no subject of their own)
  message_html: string         // sanitized with the signature allowlist
  contacts_only: boolean       // only people in the account's contacts
  internal_only: boolean       // only people in the account's own organization
}

interface MailFolder {
  id: string
  account_id: string
  name: string                 // the last part of the path
  path: string                 // "Clients/Acme"
  role: "inbox" | "sent" | "drafts" | "archive" | "trash" | "spam" | "starred" | "important" | "all" | null
  kind: "folder" | "label"     // Gmail's labels and Outlook categories are labels; everything else is a folder
  unread: number               // unread conversations
  total: number                // conversations
  color: string | null         // a label's colour (Gmail label, Outlook category), a hex background
  can_rename: boolean          // user folders and labels; never the special ones
}

interface MailThread {
  id: string
  account_id: string
  subject: string
  snippet: string
  participants: Address[]      // senders and recipients, newest first, at most 10, the account's own address last
  last_message_at: string
  message_count: number
  unread: boolean
  starred: boolean
  has_attachments: boolean
  needs_action: boolean       // local handling state for a shared account
  snoozed_until: string | null // when a snoozed conversation is back in Needs action ("Snooze")
  folder_ids: string[]
  shared: boolean              // shared on its own beyond its account's audience
  assignees: UserRef[]
  comment_count: number
  to_address: string | null    // the account's address other than its own the conversation was written to or sent from (an alias), newest first
  category: string | null      // its category key ("Categories"); null when the account's inbox is not split
  ai_draft: {                  // the AI draft waiting for a person ("AI drafts", Ready for review); null otherwise
    draft_id: string           //   the id the /v1/collab/drafts routes take: a list row sends, edits or discards it in place
    drafted_by: string         //   the AI client's name ("AI draft by <name>")
    snippet: string            //   its first lines
    to: Address[]
    record_id: string | null   //   its AI draft record ("AI draft outcomes"): feedback names it once the draft is discarded
  } | null
}

interface MailMessage {
  id: string
  thread_id: string
  account_id: string
  message_id: string           // the RFC 5322 Message-ID, without angle brackets
  from: Address
  to: Address[]
  cc: Address[]
  bcc: Address[]               // only on mail sent from the account
  reply_to: Address[]
  subject: string
  snippet: string
  body_html: string            // sanitized; inline images point at their attachment URL
  body_text: string
  sent_at: string
  unread: boolean
  starred: boolean
  draft: boolean
  folder_ids: string[]
  attachments: MailAttachment[]
  sent_by: UserRef | null      // the teammate who sent it from opendesk (for a draft, who saved it)
  draft_id: string | null      // drafts: the id the /v1/collab/drafts routes take (the message's id)
  drafted_by_ai: string | null // drafts an AI key saved and no person has saved since: the key's name ("AI drafts")
  ai_draft: AIDraftRef | null  // the AI draft it is, or was sent from, even once a person took it over ("AI draft outcomes")
  in_reply_to_id: string | null  // the message of the conversation it answers (its In-Reply-To), when stored
  own_address: string | null   // the account's address (its own or an alias) it was sent from, else the first in its To, Cc, then Delivered-To / X-Original-To
  outgoing: boolean            // mail the account wrote: sent from opendesk (sent_by), a draft, or filed by the provider in Sent or Drafts. Its From alone never makes mail outgoing, since a sender writes their own From. Mail that is not outgoing holds back its remote images until the reader loads them
}

type AIDraftOutcomeKind = "sent_unchanged" | "sent_edited" | "discarded" | "replaced" | "abandoned"

interface AIDraftRef {
  id: string                   // the AI draft record (PUT /v1/collab/ai-drafts/{id}/feedback)
  client: string               // the key's name when it last saved the draft
  outcome: AIDraftOutcomeKind | null
  has_feedback: boolean
}

interface AIDraftOutcome {     // an item of GET /v1/collab/ai-drafts/outcomes
  id: string
  conversation_id: string
  draft_id: string
  client: string
  client_ref: string
  ai_body_html: string         // the AI's last saved text
  ai_saved_at: string
  taken_over_at: string | null // when a person first saved it
  outcome: AIDraftOutcomeKind | null
  outcome_at: string | null
  sent_message_id: string | null
  feedback: { reason: string; note: string; better_answer_html: string; at: string } | null
  cursor: string
}

interface MailAttachment {
  id: string                   // its index in the message, "0", "1", ...
  filename: string
  content_type: string
  size: number
  inline: boolean
  content_id: string
  url: string                  // signed, valid for one to two hours (the expiry is rounded to the hour), works in <img> and as a download link. The link is the permission: whoever holds it can fetch the file until it expires, so a link handed out before a conversation was unshared works until then, and no new one is signed for someone who can no longer see the message
}

interface MailComment {
  id: string
  thread_id: string
  author: UserRef | null
  body_html: string            // sanitized like a note
  mentions: string[]           // user ids
  reply_to: string | null      // the comment of this conversation it replies to ("Replies")
  parent: { author: UserRef | null; excerpt: string; ai_note_by: string | null } | null  // that comment's author and first line, with reply_to (ai_note_by: it is an AI note)
  parent_deleted: boolean      // it replied to a comment since deleted
  created_at: string
  updated_at: string
  ai_note_by: string | null    // an AI note: the key's name when it added it ("AI notes")
}

interface MailThreadDetail {
  thread: MailThread
  account: { id: string; email: string; name: string; display_name: string; color: string; provider: string; signature_html: string; reply_all: boolean;
             identities: MailIdentity[]; default_from: string }
  messages: MailMessage[]      // oldest first
  comments: MailComment[]      // oldest first
  shares: Audience             // the conversation's own shares
  can_act: boolean
  ticket: { id: string; number: number; subject: string } | null  // the ticket it answered or was answered from, when the caller sees it ("Answering tickets")
  ai_skips: { client: string; reason: string; at: string }[]  // AI keys that skipped it since its last message, newest first ("AI notes")
  unused_ai_drafts: (AIDraftRef & { outcome_at: string })[]  // AI drafts discarded, replaced or abandoned and gone, oldest first ("AI draft outcomes")
  following: boolean           // the caller follows it: it is in their Mentions ("Mentions")
  follow_up: { id: string; step: number; due_at: string; by: UserRef | null; mine: boolean; body_html: string } | null  // its next follow-up ("Follow-ups")
}

interface CollabStatus {
  enabled: boolean
  reason: "plan" | "disabled" | "workspace_disabled" | null // instance off wins (disabled), then plan, then workspace flag
  providers: { google: boolean; microsoft: boolean; imap: boolean }
  google_client_id: string | null  // the client a Workspace admin trusts ("Google Workspace"); null without Google
  accounts: number             // accounts the caller sees
  storage: {                   // the workspace's Collab storage ("Storage")
    used_bytes: number
    limit_bytes: number        // 0 = unlimited
    history_limited: boolean   // at the allowance: history imports wait
    full: boolean              // past twice the allowance: new mail waits at the provider
  }
}

interface SidebarPrefs {
  order: string[]              // section ids, top to bottom: "favorites", "inbox", "mail", "teams", "views", "pages", "workspace" (the default),
                               // "custom:<id>" for the member's own sections, and "mailbox:<id>" or "team:<id | mine>" for a ticket
                               // inbox or team shown as a section of its own ("Inboxes as sections"); at most 80
  hidden: string[]             // "section:<id>", "box:<box>", "account:<id>", "folder:<id>", "folder:<inbox|starred|...>", "view:<id>", "team:<id>", "ticket_folder:<id>",
                               // "mailbox:<id>:<folder>" for a folder of a ticket inbox shown as a section of its own,
                               // and in Pages "pages:<workspace|teamspaces|private|today|templates|trash>", "wiki_page:<id>", "wiki_space:<team id>" (contracts/wiki.md "In the main sidebar"),
                               // and in More (section id "workspace") "page:<contacts|knowledge|wiki|reports>";
                               // a sidebar never saved starts with "page:wiki" while Pages is on ("Pages and the wiki")
  pinned: { kind: "box" | "folder" | "account" | "view" | "team" | "ticket_folder" | "view_section"; id: string }[]  // shown under Favorites, in order, at most 30
  expanded_accounts: string[]  // account ids whose folders show in the sidebar; folded by default (the mail page has every folder)
  mark_read_on_open: boolean   // default true
  unified_inbox: boolean       // default true: "All inboxes" on top of the Mail section
  badges: Record<string, "unread" | "total" | "count" | "awaiting" | "urgent" | "overdue" | "open" | "none">  // the number beside a row; default {}
  mail_tabs: string[]          // the mail page's folder bar, in order; default ["inbox","starred","sent","drafts","archive"]
  auto_pins: string[]          // pins the sidebar added once by itself, so one unpinned stays so; default []
  sections: SidebarSection[]   // the member's own sections ("Your own sections"); default []
  row_order: Record<"inbox" | "mail" | "teams" | "workspace", string[]>  // the member's order of a built-in section's rows ("Row order"); default {}
  names: Record<string, string>  // the member's own labels: "section:<id>" for a built-in section, a row key as in `hidden`; default {}
  icons: Record<string, string>  // the member's own emoji, keyed like `names`; default {}
  show_waiting_chats: boolean  // default false: the red row on top of Inbox while visitors wait in live chat with nobody on it ("Waiting chats")
  ticket_details: { folded: string[], order: string[], hidden: string[] } | null  // a ticket's details column as the member arranges it ("Ticket details"); null until first saved
  mail_list: "beside" | "hidden"  // default "beside": Mail's list while a conversation is open on a wide screen ("People")
}

interface SidebarSection {
  id: string                   // made by the client, 1..40 of [A-Za-z0-9_-], once
  title: string                // 0..40 characters, a name people choose (internal/displayname, Workspace)
  collapsed: boolean
  icon?: string                // one emoji beside the title; left out: none
  items: SidebarItem[]         // at most 60; at most 300 across the sections
}

// A Space row (contracts/spaces.md SpaceItem) without its workspace, which is this one;
// never "section" or "everywhere".
interface SidebarItem {
  kind: "ticket_folder" | "team" | "view" | "box" | "account" | "folder" | "page" | "wiki_page" | "wiki_space" | "mailbox"
  id: string                   // the ids of SpaceItem; a team row may also be "mine" (My teams)
  name?: string                // the member's own label for the row, 1..64 characters
  badge?: SidebarBadge         // the number beside the row; left out: the row's default
  icon?: string                // one emoji in place of the row's own icon; left out: the row's own
}
```

**Names and icons.** `names` and `icons` give any built-in section (`section:<id>`) and any row (its
key as in `hidden`: `ticket_folder:mine`, `row:waiting_chats`, `box:inbox`, `account:<id>`, `folder:<id>`,
`team:<id>`, `view:<id>`, `page:knowledge`, `pages:<part>`, `wiki_page:<id>`, `wiki_space:<id>`) a label and an
emoji of the member's own. They show wherever the sidebar draws that section or row (Favorites, its own
section, a Space showing the whole section) and never rename the team, view or page for anyone else. A row
of the member's own sections keeps its own `name` and `icon` first. An empty name or icon is dropped.

**Inboxes as sections.** A ticket inbox (a mailbox, the reply address of its tickets) or a team can
also show as a section of its own, as the member chooses: `order` holds `mailbox:<id>` or `team:<id>`
(`team:mine` for My teams) where it shows, after the section before it. Tickets and Teams keep
everything. The section is titled with the inbox's or team's name (`names` and `icons` take
`section:mailbox:<id>` and `section:team:<id>`). A mailbox's holds its folders, Unassigned, Mine, Open,
Pending, Solved and Spam, each listing that reply address's tickets (`/inbox/<folder>?mailbox=<id>`) and
numbered from `TicketCounts.mailboxes` (contracts/api.md); a team's holds its inbox's tabs
(`/teams/<id>?tab=`), Unassigned numbered from `TicketCounts.teams`. An entry naming a mailbox or team
that is gone, or a private team the member is not on, is kept and skipped. Each row can be hidden as
`mailbox:<id>:<folder>` or `team:<id>:<tab>`, and the whole section as `section:mailbox:<id>` or
`section:team:<id>`. It is one of the sidebar's sections like the others: it moves among them (a
reorder writes it into `order` where it lands), and edit mode and Customize list it with Back into
Tickets or Teams, which takes its entry out of `order`. A `mailbox` row in the member's own sections or a Space
opens that inbox's Unassigned folder, numbered like it.

**Row order.** `row_order` keeps the member's order of the rows inside a built-in section, by
section id, as row keys spelled like `hidden`'s: `ticket_folder:<id>` and `row:waiting_chats` in
Inbox, `box:<box>` and `account:<id>` in Mail, `team:<id>` (`team:mine` for My teams) in Teams,
`page:<id>` in Workspace. Rows it does not name follow in their usual order, and a key naming
nothing is kept and skipped. Views follow the workspace's own view order and sections
(contracts/api.md `/v1/views`) and Pages the page tree's order, which every member shares.

**Your own sections.** A member adds sections of their own to a workspace's sidebar, among the
built-in ones: rows of anything the workspace offers, as a Space's (contracts/spaces.md), all of this
workspace. `order` places each as `custom:<id>`; one the order lacks shows last, and an order entry
naming no section is kept and skipped. A row names a thing by id; one gone or out of the member's sight
(a deleted view, a private team they left, a page in the trash) is kept and skipped, as in a Space, and
mail rows show only with Collab. A row sits in one of the member's sections at most. The web app adds
rows from any row's menu ("Add to sidebar": Favorites, each section, a new section), a page's menu, the
button beside an inbox folder's, team's or view's title, and a section's own "Add rows" popup with
everything the workspace offers; rows drag to reorder and between sections. A section's menu renames,
adds rows, moves, folds and deletes it; Customize sidebar lists the sections with the built-in ones,
and copies a Space's sections with this workspace's rows ("Start from a Space"). Nothing of it is
added from Settings. A page's title and an inbox folder's, team's or view's title also drag into the
sidebar (`application/x-od-sidebar-row`): onto Favorites, a section of the member's own, or a spot at
the end that makes a new section named after it.

**Arranging in place.** Outside edit mode the sidebar arranges itself where it is too
(`web/src/components/collab/SidebarDrag.tsx`, `SidebarRow.tsx`, `SectionMenu.tsx`): a row or a section's title
drags as itself past a few pixels (a finger holds still first, so the sidebar still scrolls) with edit mode's
rules and drop line; a click on a section's title folds or unfolds it, every time (its ⋯ renames it); a double-click on a row renames it in place (F2 on the focused row:
`sidebarEdit.renameFocused()`); each section's ⋯ renames it, gives it an emoji, adds rows (Favorites and the
member's own sections), moves it up or down, hides or deletes it; a row's menu renames it in place, changes its
icon and moves it up or down where its section keeps the member's order. Every sidebar menu ends with Edit
sidebar and Customize sidebar, and a Customize button sits at the bottom of the sidebar, in the rail too. With
a Space picked, its sections and rows move and rename the same way.

**Edit mode.** The web app arranges the sidebar where it is (`web/src/components/collab/SidebarEditor.tsx`),
entered from Edit sidebar (the Customize button, a row's or section's menu, the user menu, the sidebar's
right-click menu, `g e`) and left with Done or Escape. It draws the sidebar as it is, with the normal rows, titles and
numbers on the same chrome; what edits them shows on hover or focus (always on touch). Every section and row drags by itself
or by a grip in the gutter (pointer events, so touch drags too; arrow keys on the grip move one place, F2 renames) and has an
eye; hidden ones stay listed, dimmed. An empty Favorites or own section is one dashed line to drop rows on. Sections reorder among sections; a row reorders within
its section (`row_order` for Inbox, Mail accounts, Teams and Workspace), goes into Favorites (pinned, or a
page starred) or into a section of the member's own. Sections and rows are renamed in place with a double-click and take an
emoji. The top row has Done and one ⋯ menu: Start from a layout (a preview of the sidebar with each), Copy a Space,
the customize dialog and Reset (order, `hidden` and `row_order` back to the defaults; own sections and favorites stay).
Removing, hiding and deleting show Undo. With a Space picked, the same mode edits that Space
(contracts/spaces.md). When one target is a row in several places (a view under Views and in Favorites), the
row clicked lights up alone, like a tab.

These arrange a workspace's own sidebar. A Space (contracts/spaces.md) picked in the switcher shows
its own rows instead; a whole section in a Space follows these preferences.

A saved order that lacks a section (one saved before Pages) shows it where the default puts it,
after the nearest section before it in the default order.

Every member has them, with or without Collab. Without Collab they arrange the ticket side: the
order of Favorites, Inbox, Teams, Views, Pages and Workspace, hidden rows and sections, favorites of inbox
folders, teams, views and view sections, and their numbers. The Mail section, mail rows and favorites, `unified_inbox`,
`mark_read_on_open`, `mail_tabs` and `auto_pins` are Collab's: kept as saved, used once it is on.

**Waiting chats.** The red row on top of Inbox that shows while visitors wait in live chat with nobody on
it is shown by choice: `show_waiting_chats`, off by default, so a member who never turned it on (preferences
saved before it included) doesn't see it. The web app lists it as a hidden row of Inbox: edit mode shows it
dimmed with its eye, and Customize sidebar has its switch. Its row key stays `row:waiting_chats` in `names`,
`icons` and `row_order`; in `hidden` it is not used. A client that leaves `show_waiting_chats` out keeps the
saved value. The ticket lists' own notice of waiting visitors is not this row and stays.

**Pages and the wiki.** Pages is the sidebar's one home for pages. The wiki's home (`page:wiki`, the
Wiki row under More) is a row a member adds: while the workspace has Pages on, `GET /v1/collab/sidebar`
for a member who never saved their sidebar answers `hidden: ["page:wiki"]`, and Reset in the web app's edit
mode hides it again. With Pages off, the wiki is the home for pages and its row starts shown. A
saved sidebar keeps the row as it was, so members who arranged theirs see it as before. The member shows
it from Customize sidebar, edit mode or the row's place in a section of their own; a Space (and the
workspace's starter Space, contracts/spaces.md) can hold it too (`{kind: "page", id: "wiki"}`). Pages'
home links to the wiki, and `/wiki` and every wiki route stay where they are.

**Ticket details.** The details column of an open ticket folds section by section, for the member on
every browser and device: `ticket_details.folded` lists the folded sections, `properties`, `fields`,
`ollie`, `links`, `wiki`, `side_conversations`, `sla`, `satisfaction`, `customer`, `details` and
`panel:<id>` for a connected product's panel (contracts/integrations.md "Ticket panels"), at most 100,
each 1..100 characters. A click on a section's title folds and unfolds it (`aria-expanded`); folded, it
keeps its title and a short summary (the status and assignee, fields filled of all, the number of links,
pages or side conversations, the running SLA timer, the rating, the contact, the ticket number). A field
asked for while Fields is folded (one a ticket needs to be solved) unfolds it. `ticket_details` is `null`
until the member first folds or unfolds a section: until then the web app starts from what that browser
kept before folds were the member's (`od-ticket-panels-closed`, Ollie's `od-ollie-panel`), and the first
save makes them the member's. A client that leaves `ticket_details` out (or sends `null`) keeps the saved
value. The snooze line has no title and does not fold. Whether the properties sit in the bar above the
conversation stays per browser (Settings → Profile → Appearance).

The member also orders and hides the sections, from Arrange sections at the foot of the column: a
section drags to its place (Alt+ArrowUp/Down on its grip moves it one place), an eye hides it and shows
it again, and Reset to default brings back the usual order with every section shown, keeping the folds.
`ticket_details.order` lists the sections in the member's order by the same ids (and `snooze`); a
section it does not name (a panel connected since) comes right after the one it follows by default.
The usual order is the properties, fields, Ollie, Linked, Wiki, side conversations, SLA, snooze,
satisfaction, the contact, the panels and the details; with the properties in the bar, the contact and
the panels come first, and `properties` is the required skills that stay in the column. One order
serves both. `ticket_details.hidden` lists the hidden sections; `properties`, `customer` and `snooze`
are needed to work a ticket, so they fold and move but never hide, and are dropped from it. Each list
holds at most 100 ids of 1..100 characters. A client that sends `ticket_details` without `order` or
`hidden` keeps the saved one.

**View sections in Favorites.** A `view_section` favorite names a view section (contracts/api.md,
`/v1/views` `section`) by its name in lower case with spaces collapsed, as the sidebar matches views to
a section, so personal, team and shared views of that name all show under it. Favorites shows it as
the Views section does: a header that folds, per member and in that browser, apart from the fold under
Views, and the views of that section the member sees, those hidden from Views included (like a pinned
view). When no view names the section any more (renamed or emptied) the favorite is skipped, kept as
saved and counted in the 30, and shows again once a view takes the name back. In another workspace's
Favorites shown in a Space, its views show as rows of their own.

**All inboxes in Favorites.** When a member of a workspace with Collab first sees two accounts,
`GET /v1/collab/sidebar` pins All inboxes (`{kind: "box", id: "inbox"}`) to the top of Favorites,
unless `unified_inbox` is off, `box:inbox` is hidden or it is pinned already, and records `"box:inbox"`
in `auto_pins` either way: unpinned later, it stays unpinned. Without Collab it neither counts
accounts nor pins or records anything.

`badges` keys are a row (`box:inbox` for All inboxes, `box:shared`, `box:assigned`, `box:mentions`, `account:<id>`,
`folder:<id>`, `ticket_folder:<id>`, `view:<id>`, `team:<id>`) or a section's default (`section:mail`,
`section:inbox`, `section:teams`, `section:views`, `section:favorites`). A row without its own value
follows its section's, and without either shows what it always has: unread conversations for mail rows,
the ticket count for ticket rows. For mail rows `unread` is unread conversations, `total` every
conversation in that inbox or folder (All inboxes: the sum of the shown accounts' inbox totals; Shared
with me, Assigned to me and Mentions: their counts), `none` no number. For ticket rows (inbox folders, teams, views)
`count` is the usual number (a team's unassigned tickets), `awaiting`, `urgent` and `overdue` the row's
`stats` from `GET /v1/tickets/counts` (contracts/api.md), `open` a team's open count (team rows only), and
`none` hides it. A row reads a value it has no number for (`total` on a team, `open` on a view, `awaiting`
on a mail row) as its default. The folder bar's tabs follow the same keys (`box:<box>`, `folder:<id>`): Inbox shows
unread by default, every other tab no number.

`mail_tabs` lists box names (`inbox`, `unread`, `starred`, `sent`, `drafts`, `archive`, `spam`, `trash`,
`all`) and `folder:<id>` (a folder or label of an account). A box tab shows in every scope, except for one
account whose provider lacks that folder; a `folder:<id>` tab shows while its account is in scope (that
account, one of its folders open, or the only account). Everything else stays in More.

## Message details

`GET /v1/collab/messages/{id}/details` reads how a message came from its source, as a mail app's
"show details" does:

```ts
interface MessageDetails {
  mailed_by: string            // the envelope sender's domain (SPF's smtp.mailfrom, else Return-Path)
  signed_by: string[]          // domains whose DKIM signature the receiving server verified
  via: string                  // the domain it came through when neither of those is the sender's own
  spf: string; dkim: string; dmarc: string   // the receiving server's results; "" when it reported none
  encryption: "tls" | "none" | ""            // the hop into the receiving server (its Received line)
  warning: "spoofed" | "unverified" | ""     // spoofed: DMARC failed; unverified: neither SPF nor DKIM passed
  headers: { name: string; value: string }[] // in order, unfolded, decoded; at most 300
}
```

`GET /v1/collab/messages/{id}/source` is Show original: `{source, size_bytes, truncated}`, the raw
message read from its stored source, else the provider (`502 provider_error`), the first 1 MB as text,
and `GET /v1/collab/messages/{id}/source.eml` the whole message as an `.eml` file (`message/rfc822`,
`attachment`, `nosniff`, sandbox CSP). Both see the message as the thread does ("Who sees what"): a
private account's mail is its member's alone. A source over 30 MB, the most a synced message may be, is `413`. The details card has a
**View source** link beside **Show original headers**; a draft has none.

Only the receiving server's own `Authentication-Results` counts: the topmost one above a `Received`
line (a header the sender wrote sits below all of them), and on Gmail only one from `mx.google.com`.
Without one, the checks and the warning are empty. Mail the account sent has no checks, and only it
keeps its `Bcc` header. The app shows the warning above the message and `via` beside the sender.

## People

Beside a conversation the web app shows who it is with: each address on it that is not one of the
caller's own accounts' addresses, newest first, with the caller's other conversations with them and
the files they sent. It reads only what the caller already sees, and only what opendesk has synced
("Sync": older mail never imported is not counted).

`GET /v1/collab/person?email=&exclude=&limit=` reads one address:

```ts
interface MailPerson {
  email: string                // lower case
  name: string                 // the newest name it has on those conversations ("" none)
  conversations: number        // conversations the caller sees with it on a message, trash and spam left out
  others: number               // the same without `exclude`
  first_at: string | null      // their oldest message in the mail opendesk has, not the first ever
  last_at: string | null
  threads: MailThread[]        // the newest, without `exclude`; `limit` 1..20, 8 by default
  files: MailPersonFile[]      // files of messages they sent (not inline images), newest first, at most 6
}

interface MailPersonFile { thread_id: string; message_id: string; sent_at: string; attachment: MailAttachment }
```

"The caller sees" is "Who sees what": the accounts they see and the conversations shared with or
assigned to them on their own, so a private account never adds to anyone else's count, name or files.
An address nobody the caller sees wrote with answers `conversations: 0` and nothing else, the same as
one that exists only in mail they cannot see. Opening the panel reads nothing at the provider and
changes nothing there. `GET /v1/collab/threads?with=` lists the same conversations.

The panel is docked beside the conversation on screens at least 1280 px wide (`]` and the header
button show and hide it, kept per browser), and opens over the conversation on narrower ones
(Escape or a click away closes it). Each person on the conversation has a card: their name and
address, Write (new mail to them), All mail (the list with `with`, the conversation kept open), the
count and the oldest synced date, their other conversations (one opens in place) and their files.

On the other side, the list stays beside an open conversation on screens at least 1024 px wide, and
`[` or the button next to Back hides it so the conversation takes the full width. The choice is the
member's `mail_list` in `SidebarPrefs`, so it follows them to every browser; Settings › Profile sets it
too (**Mail layout**), and a client that leaves it out keeps the saved value.
The list is back once the conversation closes, and `j` / `k` still move through it while hidden.
Narrower screens always open a conversation in place of the list.

## Endpoints

Every route needs a user session (`auth.KindUser`) and membership. "see": the caller sees the
account or conversation; "act": sees it and is agent or above; "manage": "Who sees what".

| method | path | who | notes |
| --- | --- | --- | --- |
| GET | `/v1/collab` | member | `CollabStatus`; with or without Collab |
| GET | `/v1/collab/accounts` | member | `MailAccount[]` the caller sees, theirs first. `?manage=true`: an admin also gets the shared accounts of people who left (`owner: null`), to manage or disconnect |
| POST | `/v1/collab/accounts/oauth/{provider}/start` | agent+ | `{visibility, shared_with? (at most 40 teams and people: it travels in the signed state; add more afterwards), name?, email? (login hint), shared_mailbox? (Microsoft only, the shared mailbox's primary email address), account_id? (reconnect, manage), history?: {since: string \| null} (older mail to import once connected, as `PUT …/history`; left out, none; kept when the account already has an import)}` → `{url}`; sets the flow cookie (send with credentials). `422 provider_not_configured` |
| GET | `/v1/collab/accounts/oauth/{provider}/callback` | provider | redirects to `APP_URL/settings/mail-accounts?connected=<id>` or `?error=<code>`: `oauth_state`, `access_denied`, `provider_error`, `account_conflict` (the address is already connected in this workspace by someone else), `feature_disabled`, `forbidden`, `internal`, `shared_mailbox_permissions` (Microsoft did not grant the shared mail scopes), `shared_mailbox_access` (the signed-in account could not open the shared mailbox, or it is that account's own) |
| POST | `/v1/collab/accounts/imap` | agent+ | `{email, name?, display_name?, imap_host, imap_port, imap_tls, imap_username?, password, smtp_host, smtp_port, smtp_tls, smtp_username?, smtp_password?, visibility, shared_with?, history?}` → `MailAccount` (`history` as on the OAuth start). Both servers are tried first: `422 connection_failed` with `detail`. `409 account_conflict`. `422 imap_unavailable` with `COLLAB_IMAP` off |
| PATCH | `/v1/collab/accounts/{id}` | manage | `{name?, display_name?, color?, signature_html?, visibility?, handling_enabled?, mark_inbox_needs_action?, reply_all?, file_answered_folder_id?, shared_with?, imap? {…same fields, password?, smtp_password?}, default_from?}` → `MailAccount`; a shared account's `shared_with` may be empty ("Who sees what"). `handling_enabled` is available on shared accounts only and clears when an account becomes private. `mark_inbox_needs_action` goes only with `handling_enabled` turning on (`422 validation_failed` otherwise, so another save never puts back what was marked done) and puts the conversations now in its inbox whose latest message is from the last 30 days in Needs action, except snoozed ones and those whose latest message the account sent; in opendesk only, audit-logged with the number marked (GH#430). Turning handling off and on again offers it again: the web app asks, with the offer off unless chosen. `reply_all` is kept in opendesk only and applies to everyone answering from the account. `file_answered_folder_id` (`""` off) must be one of the account's folders that answered mail can move to ("Filing answered mail", `422 validation_failed`); choosing one files answers sent from then on. `default_from` must be one of its addresses that can send (`422 validation_failed`) and is kept in opendesk (Gmail's own change of its default still comes in, "Addresses"); new IMAP settings are tried first. A changed `signature_html` or `display_name` that syncs `two_way` is made at Gmail first (sanitized): a refusal is `502 provider_error` and nothing of the change is saved. `read_only` and `none` save in opendesk only. A changed `display_name` stops a Microsoft account following its profile name. A `display_name` or `signature_html` with variables ("Who sends") is checked (`422 validation_failed`) and saved in opendesk only, never at Gmail |
| POST | `/v1/collab/accounts/{id}/identities` | manage | Add an address ("Addresses"): `{email, display_name?, signature_html?, reply_to?}` → `MailAccount`. Microsoft and IMAP only (`422 identities_from_provider` for Gmail); `409 identity_conflict` for the account's own or an existing address; at most 50 |
| PATCH | `/v1/collab/accounts/{id}/identities/{identity_id}` | manage | `{display_name?, signature_html?, reply_to? (hand-added only)}` → `MailAccount`. Saved in opendesk; a Gmail address's From name and signature are replaced by Gmail's when they next change there (`pull`) |
| POST | `/v1/collab/accounts/{id}/identities/preview` | manage | `{email?, display_name, signature_html?}` → `{from_name, from, signature_html, from_name_problem, problems: TemplateProblem[]}`: what is typed, filled for the caller and checked, nothing saved ("Who sends"). `email` is the address (default the account's own); an empty `display_name` uses the account's |
| POST | `/v1/collab/accounts/{id}/identities/{identity_id}/display-name/pull` | manage | → `MailAccount` with the address's From name replaced by Gmail's now (empty uses the account's). `422 display_name_sync_unsupported` for a hand-added address |
| POST | `/v1/collab/accounts/{id}/identities/{identity_id}/signature/pull` | manage | → `MailAccount` with the address's signature replaced by Gmail's now (`GET sendAs/{email}`). `422 signature_sync_unsupported` for a hand-added address; `502 provider_error` when Gmail refuses |
| DELETE | `/v1/collab/accounts/{id}/identities/{identity_id}` | manage | → `MailAccount`. Hand-added only (`422 identities_from_provider` for Gmail's); the default for new mail goes back to the account's own address when it was this one |
| POST | `/v1/collab/accounts/{id}/identities/refresh` | manage | → `MailAccount`: Gmail's send-as list and settings read now ("Addresses"); `422 identities_by_hand` for other providers, `502 provider_error` when Gmail refuses |
| GET | `/v1/collab/accounts/{id}/identities/suggestions` | manage | `{addresses: string[]}`: Microsoft's `proxyAddresses` aliases not added yet, when Graph answers; empty otherwise (and for other providers) |
| POST | `/v1/collab/accounts/{id}/signature/pull` | manage | → `MailAccount` with the signature replaced by Gmail's now. `422 signature_sync_unsupported` for Microsoft and IMAP; `502 provider_error` when Gmail refuses |
| POST | `/v1/collab/accounts/{id}/display-name/pull` | manage | → `MailAccount` with the From name replaced by Gmail's now ("Get from Gmail", in place of one with variables). `422 display_name_sync_unsupported` for Microsoft and IMAP; `422 validation_failed` when Gmail has no name of its own; `502 provider_error` |
| PUT | `/v1/collab/accounts/{id}/out-of-office` | manage | `OutOfOffice` → `MailAccount`. Written to the provider first (`502 provider_error`, nothing saved, when it refuses), then stored as the provider answered it. `422 out_of_office_read_only` (`read_only`), `422 out_of_office_unsupported` (`none`), `422` when the end is not after the start, or (Microsoft) when enabled with only one of start and end |
| DELETE | `/v1/collab/accounts/{id}` | manage | → 204. Removes the account and its mail from opendesk; nothing is deleted at the provider |
| PUT | `/v1/collab/accounts/{id}/history` | manage | `{since: string \| null, include_spam_trash?: boolean}` → `MailAccount`: starts a history import ("History"), or starts it again with this scope. `since` is RFC 3339, in the past (`422 validation_failed`); `null` imports all mail. `422 history_unavailable` for a sample account |
| PATCH | `/v1/collab/accounts/{id}/history` | manage | `{paused: boolean}` → `MailAccount`. `404` without an import; `422 validation_failed` for one that ended |
| DELETE | `/v1/collab/accounts/{id}/history` | manage | → `MailAccount`: stops the import (`canceled`); what it imported stays |
| POST | `/v1/collab/accounts/{id}/sync` | see | → 202, a sync now, which reads the account's settings and addresses too. A failing account shows `status: "syncing"` (with `collab.accounts`) until that sync sets it again, unless its provider asked to wait |
| GET | `/v1/collab/accounts/{id}/folders` | see | `MailFolder[]`, special ones first, then by path |
| POST | `/v1/collab/accounts/{id}/folders` | act | `{name: 1..100, parent_id?, kind?: "folder" \| "label", color?: tone}` → `MailFolder`, created at the provider first (`502 provider_error` with detail). Gmail makes labels either way; Microsoft makes a folder, or with `kind: "label"` an Outlook category (no `parent_id`); IMAP only folders (`422 labels_unsupported` for a label). `color` only for labels ("Labels and colours") |
| PATCH | `/v1/collab/folders/{id}` | act | `{name?, color?: tone}`, at least one → `MailFolder`; at the provider first, then stored. `422` for a special folder; `color` only on a Gmail label or an Outlook category (`422 validation_error` otherwise); an Outlook category cannot be renamed (`422 rename_unsupported`) |
| DELETE | `/v1/collab/folders/{id}` | act | → 204; its conversations stay in their other folders; `422` for a special folder |
| GET | `/v1/collab/threads` | member | `?box=&account_id=&folder_id=&q=&to=&with=&category=&limit=(1..100, 50)&cursor=` → `Page<MailThread>`, newest first. `category`: one tab of the inbox ("Categories"), with `box=inbox` only (`422` otherwise). `to`: only conversations with that address on a message (From, To, Cc or where it was delivered), case-insensitive: one alias's mail. `box`: `inbox` (default), `unread`, `starred`, `sent`, `drafts`, `archive`, `trash`, `spam`, `all`, `shared`, `assigned`, `mentions` (the conversations the caller follows, newest activity first: "Mentions"), `needs_action`, `snoozed` ("Snooze"), `ai_review` (conversations in an inbox or Sent, as for `needs_action`, whose draft an AI client saved and no person has saved, sent or discarded since: "Ready for review", "AI queue"). Without `account_id` it spans every account the caller sees (for `shared`, `assigned`, `mentions` and `needs_action`, every conversation they see). `folder_id` replaces `box`. `inbox` and `unread` leave out snoozed conversations until they wake ("Snooze"). `unread`, `all` and `mentions` leave out trash and spam, `starred` leaves out trash, and `shared`, `assigned`, and `needs_action` count conversations still in an inbox. `archive` is the Archive folder, and for Gmail, which archives by removing `INBOX`, what is in none of inbox, trash, spam and drafts. `q` matches each message's subject, sender and text and the conversation's subject and participants ("Search"). `with`: only conversations with that person on a message, like `to`; without `account_id` it spans every conversation the caller sees, those shared with them on their own included ("People") |
| GET | `/v1/collab/counts` | member | `{boxes: {inbox, unread, shared, assigned, mentions, drafts, needs_action, snoozed, ai_review, spam}: number, accounts: Record<id, number>, folders: Record<id, number>, assigned: Record<account id, number>, addresses: Record<id, Record<address, number>>, categories: Record<account id, Record<key, number>>, ai_review: Record<account id, number>, spam: Record<account id, number>}`: unread conversations; `inbox`, `unread`, `accounts`, `addresses` and `categories` leave out snoozed ones, as their lists do ("Snooze"); `shared` and `assigned` count those still in an inbox, `needs_action`, `snoozed` and `ai_review` those in an inbox or Sent, `mentions` every conversation the box lists, `drafts` every draft conversation, `spam` the unread ones in spam ("Spam beside Needs action"); `ai_review` and `spam` (`boxes.ai_review` and `boxes.spam` by account) list only accounts with some (missing = 0); `folders` lists only folders with unread conversations, and `assigned` (`boxes.assigned` by account) only accounts with some (missing = 0); `addresses`, for each account with addresses besides its own, the unread conversations in its inbox with each of its addresses (its own included, lower case) on a message, matched like `to=` (missing = 0); `categories`, for each split account, the unread conversations in its inbox by category key, `primary` included (missing = 0) |
| GET | `/v1/collab/threads/{id}` | see | `MailThreadDetail` |
| GET | `/v1/collab/person` | member | `?email=&exclude=&limit=` → `MailPerson` ("People"); `422 validation_failed` for an address that is not one |
| POST | `/v1/collab/threads/actions` | act | `{thread_ids: string[1..100], action, folder_id?, category?, until?}` → `{threads: MailThread[]}`. `done`, `needs_action` and `snooze` are available only for a shared account with handling enabled and do not create a provider job; `snooze` needs `until` in the future ("Snooze"). Threads the caller cannot act on are `404` (all or nothing). `categorize` needs a `category` every one of their accounts has (`422 validation_failed`) |
| GET | `/v1/collab/categories` | member | `MailCategorySettings` ("Categories") |
| PUT | `/v1/collab/categories/workspace` | admin | `{enabled, categories?, locked?}` → `MailCategorySettings`. Categories: 2..10, `primary` first, keys and names once each (`422 validation_failed`); names through `internal/displayname`. Each account sorts again only what the change can affect ("What a change sorts again") |
| DELETE | `/v1/collab/categories/workspace` | admin | → `MailCategorySettings`: no default |
| PUT | `/v1/collab/categories/teams/{team_id}` | admin | `{enabled, categories?}` → `MailCategorySettings`; a new team set goes last in the order |
| DELETE | `/v1/collab/categories/teams/{team_id}` | admin | → `MailCategorySettings`: the team follows the workspace |
| PUT | `/v1/collab/categories/team-order` | admin | `{team_ids: string[]}` (every team with a set, once) → `MailCategorySettings` |
| POST | `/v1/collab/categories/suggest` | agent+ | `{account_id?, about?: string (0..500)}` → `{categories: MailCategory[]}`, not saved: Ollie's proposal (feature `mail_categories`, contracts/ai.md), from the sender and subject of the account's latest 60 inbox conversations (an account the caller sees) and what `about` says. `404 ai_disabled` without an AI provider; the AI errors of contracts/ai.md |
| PUT | `/v1/collab/accounts/{id}/categories` | manage | `{mode: "follow" \| "custom" \| "off" \| "gmail", categories? (custom: as for the workspace), ai?: boolean}` → `MailAccount`. `422 categories_locked` for a change of mode or categories while the workspace locks them and the caller is not an admin (`ai` changes local sorting only; `gmail` rejects editable categories and `ai: true`) |
| GET | `/v1/collab/accounts/{id}/category-rules` | manage | `{rules: {id, sender, category, created_at}[]}` |
| POST | `/v1/collab/accounts/{id}/category-rules` | manage | `{sender: an address or "@domain", category}` → the rule (one per sender: a second replaces the first; at most 500). Moves the sender's inbox conversations to the category now |
| DELETE | `/v1/collab/accounts/{id}/category-rules/{rule_id}` | manage | → 204 |
| PUT | `/v1/collab/threads/{id}/shares` | act | `{shares: Audience}` → `MailThreadDetail`. Empty unshares. Audit `collab.thread_shared` (ids only) |
| PUT | `/v1/collab/threads/{id}/assignees` | act | `{user_ids: string[0..20]}` → `MailThreadDetail`; each must be a member (agent+); assigning lets them see it. Each new assignee gets a `collab_assigned` notification |
| POST | `/v1/collab/threads/{id}/comments` | act | `{body_html: 1..20000, mentions?: string[], reply_to?: string}` → `MailComment`; each mentioned member who can see it gets a `collab_mention` notification; a mention of someone who cannot see it shares the conversation with them. `reply_to`: a comment of the same conversation it replies to (`422 validation_failed` otherwise), whose author is notified and follows it ("Replies"). The people it mentions or answers follow it ("Mentions") |
| PUT | `/v1/collab/threads/{id}/follow` | see | → 204: the caller follows it, in their Mentions ("Mentions"); following already moves it to the top |
| DELETE | `/v1/collab/threads/{id}/follow` | see | → 204: out of the caller's Mentions; nothing else changes. Not following is fine |
| PATCH | `/v1/collab/comments/{id}` | its author | `{body_html}` → `MailComment`; people newly mentioned are notified and follow it |
| DELETE | `/v1/collab/comments/{id}` | its author, or an admin | → 204 |
| POST | `/v1/collab/messages` | act on the account | Send: `{account_id, mode: "new" \| "reply" \| "reply_all" \| "forward", message_id? (the `MailMessage.id` replied to or forwarded; required unless new), to: string[], cc?: string[], bcc?: string[], subject, body_html, attachment_ids?: string[] (POST /v1/attachments uploads of the caller), forward_attachments?: boolean, from_email?}` → `MailMessage`. `from_email` is the address it goes out from and must be one of the account's addresses that can send (`422 validation_failed`); left out, a reply or forward goes from the address the original was written to, new mail from the default ("Addresses"). At most 100 recipients, 25 MB of files. Sent through the provider within the request (`502 send_failed` with the provider's reason, nothing stored); then stored in the conversation (a reply stays in its conversation) and in Sent. The server sends `body_html` as written: the composer adds the signature and, for a forward, the original. Someone who sees only one conversation (shared or assigned) may reply to it or forward it; new mail needs sight of the account. At most 60 a minute per person (`429 rate_limited`) |
| POST | `/v1/collab/drafts` | act on the account | Save a new draft ("Drafts"): the body of `POST /v1/collab/messages`, recipients optional, with `include_quote?` for AI keys ("AI drafts") → `MailMessage` (`draft: true`, `draft_id`). Saved at the provider first (`502 provider_error` with detail, nothing stored). At most 120 saves a minute per person (`429 rate_limited`) |
| PUT | `/v1/collab/drafts/{id}` | act on its conversation | Save again: `{to, cc?, bcc?, subject, body_html, attachment_ids?, keep_attachments?: string[], from_email?, include_quote?}` (`include_quote`: AI keys, "AI drafts") (left out keeps the draft's From when it can still send) → `MailMessage`, the same id. `keep_attachments`: the draft's own files to keep (`MailAttachment.id`s); left out keeps every file that is not an inline image, and inline images stay while `body_html` shows them. `404` for a message that is not a draft. Counts toward the 120 a minute. Saves, sends and discards of one draft run one at a time (on every server), each checking the draft as it is once its turn comes; one that waits too long for its turn is `409 draft_busy` |
| DELETE | `/v1/collab/drafts/{id}` | act on its conversation | Discard → 204: deleted at the provider, then here (a new-mail draft's conversation with it) |
| POST | `/v1/collab/drafts/{id}/send` | act on its conversation | Send it; the body (as for `PUT`) is optional: when given the draft is saved with it first, else it goes as saved (composed again from what was saved when its From name names the sender, so it goes out with the sender's name). Needs a recipient. → `MailMessage`, the sent message, stored like `POST /v1/collab/messages` does (in the draft's conversation and in Sent) with the draft removed. `502 send_failed`; counts toward the 60 sends a minute |
| GET | `/v1/collab/follow-up-settings` | agent | the caller's follow-up texts `{configured, first_html, second_html, second_after_hours, skip_weekends}` (defaults when never saved) ("Follow-ups") |
| PUT | `/v1/collab/follow-up-settings` | agent | `{first_html?, second_html?, second_after_hours? (1..720), skip_weekends?}` → the same shape; texts are replaced (left out: empty), the others kept when left out; a second without a first is `422` |
| GET | `/v1/collab/follow-ups` | agent | `{follow_ups: {id, account_id, thread_id, subject, to, step, due_at, status, reason, ended_at}[]}`: the caller's in conversations they still see, scheduled first by due time, then the newest ended; at most 100 |
| DELETE | `/v1/collab/follow-ups/{id}` | act on its conversation | → 204: `cancelled`; `409 follow_up_ended` once it went out or ended |
| GET | `/v1/collab/messages/{id}/details` | see | `MessageDetails` ("Message details"), read from the message's source (stored, else the provider: `502 provider_error`) |
| GET | `/v1/collab/attachments/{message_id}/{index}` | signed (`exp`, `sig`) | the file, `Content-Disposition: attachment` unless an image; `?inline=1` for images. `404` when the signature is wrong or expired |
| GET | `/v1/collab/sidebar` | member | `SidebarPrefs` (defaults when never saved); with or without Collab; with Collab, pins All inboxes once at a second account ("All inboxes in Favorites") |
| PUT | `/v1/collab/sidebar` | member | `SidebarPrefs` → `SidebarPrefs`; with or without Collab; at most 16 KB besides `sections`, which hold at most 32 KB; unknown ids are kept (an id of something gone is ignored by the app). `badges`: at most 300, keys of at most 100 characters with the prefixes above, values `unread`, `total`, `count`, `awaiting`, `urgent`, `overdue`, `open` or `none`; `mail_tabs`: at most 30, each a box above or `folder:<uuid>`, once. `sections`: the limits above, item ids as SpaceItem's, each `icon` one emoji. `row_order`: keys the built-in section ids, at most 300 rows each, each 1..100 characters once, at most 16 KB. `names` and `icons`: at most 300 each, keys 1..100 characters, names checked like a name people choose (1..64 characters, `422 invalid_name`), icons one emoji, at most 48 KB together. `ticket_details.folded`, `order` and `hidden`: at most 100 each, each 1..100 characters; `hidden` drops `properties`, `customer` and `snooze`. Leaving out `badges`, `mail_tabs`, `auto_pins`, `sections`, `row_order`, `names`, `icons`, `show_waiting_chats` or `ticket_details` (or sending it `null`) keeps the saved value; `422` otherwise |

Errors: `403 feature_disabled` (with product and reason), `404 not_found`, `422 labels_unsupported`, `422 connection_failed`,
`409 account_conflict`, `502 provider_error`, `502 send_failed`, `422 provider_not_configured`,
`422 imap_unavailable`, `422 rename_unsupported`, `422 drafts_unsupported`, `422 signature_sync_unsupported`,
`422 out_of_office_read_only`, `422 out_of_office_unsupported`, `422 identities_from_provider`, `409 identity_conflict`,
`422 display_name_sync_unsupported`, `422 history_unavailable`, `422 categories_locked`.

## Account settings

An account's own settings sync with its provider where the provider shares them: the signature,
the From name and the automatic reply (out of office). `MailAccount.*_sync` says how each does.

| setting | Google | Microsoft | IMAP |
| --- | --- | --- | --- |
| signature | two-way with Gmail's sendAs `signature` (read only without `gmail.settings.basic`) | opendesk only: Graph has no signature API | opendesk only |
| From name | two-way with sendAs `displayName` (read only without the scope; an empty Gmail name changes nothing) | read from the profile (`/me` `displayName`) at connect and on each read, until a person changes it in opendesk | opendesk only |
| automatic reply | two-way with `users/me/settings/vacation` (read only without the scope) | two-way with `/me/mailboxSettings` `automaticRepliesSetting` (needs `MailboxSettings.ReadWrite`; none without it) | none |
| other addresses ("Addresses") | Gmail's send-as list; each one's From name and signature `pull`: Gmail's changes come in, edits stay in opendesk | added by hand, opendesk only | added by hand, opendesk only |
| default address for new mail | Gmail's `isDefault` read when it changes there; a choice here stays in opendesk | opendesk only | opendesk only |

The account's settings are read from the send-as list (`users.settings.sendAs`, one call): its own entry
is the account address's, else the primary one; the others are its other addresses. A write of the
account's own goes to `sendAs/{address}` (when Gmail does not know the address as one, the matching
entry of the list, else the primary one).

**The provider wins.** The account sync reads the settings on its first pass and then at most every
15 minutes (one sendAs list and one vacation read for Gmail; the profile and the automatic replies for
Microsoft), after the mail, and on the pass a person asks for (`POST …/sync`). Each value is compared with a hash of the value last seen at the provider:
a different hash replaces opendesk's copy (the signature and the automatic reply's message sanitized
with the signature allowlist, the name through `displayname.Clean`), stores the hash and publishes
`collab.accounts`; the same hash changes nothing. A write from opendesk stores the hash of the
provider's answer, so what opendesk wrote (in the provider's own form) is never pulled back as a
change. The first read keeps a signature written in opendesk when Gmail has none. A failed read is
logged with its reason only and never fails the sync. A reconnect reads the settings again on the
next sync.

**A value with variables stays in opendesk.** A From name or signature that names the sender
("Who sends") means nothing to Gmail, so it is never written there: saving one for a `two_way`
account changes it in opendesk only, and Gmail keeps its own (`MailIdentity.display_name_local`,
`signature_local`; the app says "Uses variables, so it is kept in opendesk; Gmail keeps its own"). A
plain field saved with it still goes to Gmail. It is the person's choice, so Gmail's later changes do
not replace it (the sync still stores their hash), for the account's own address and for Gmail's other
addresses alike; "Get from Gmail" (`…/signature/pull`, `…/display-name/pull`) brings Gmail's back, and
from then on the setting syncs as before. A literal `{agent}` or `{{ … }}` never reaches Gmail.

A signature is never changed by being opened: the settings page edits one the rich editor cannot
hold (tables, inline styles, pictures with HTML attributes beyond a size, divs) as HTML with a live preview, and sends
`signature_html` in the PATCH only when the person changed it, so opening and saving other settings
never writes a signature back to Gmail.

**Automatic reply mapping.** Neither provider can reply only to people outside the organization,
so the shared restriction is the other way round: `internal_only` replies only inside it.

| `OutOfOffice` | Gmail `VacationSettings` | Graph `automaticRepliesSetting` |
| --- | --- | --- |
| `enabled` | `enableAutoReply` | `status`: `disabled`, else `alwaysEnabled`, or `scheduled` with both times |
| `start`, `end` | `startTime`, `endTime` (epoch ms), either may be absent | `scheduledStartDateTime`, `scheduledEndDateTime`, written in UTC; read only while `scheduled` (other time zones converted), and Outlook needs both |
| `subject` | `responseSubject` | none (`""`) |
| `message_html` | `responseBodyHtml` (`responseBodyPlainText` when there is no HTML) | `internalReplyMessage` and `externalReplyMessage`, the same message for both (read: the internal one, else the external one) |
| `contacts_only` | `restrictToContacts` | `externalAudience: contactsOnly` (outside the organization only contacts get it; people inside always do) |
| `internal_only` | `restrictToDomain` (Google Workspace only; Gmail refuses it for other accounts) | `externalAudience: none` (wins over `contacts_only`) |
| neither | both `false` | `externalAudience: all` |

The web app shows a small Away pill beside an account in the sidebar while its automatic reply is
on (enabled, and inside its dates when it has them).

## Addresses

An account sends from its own address and its other addresses (aliases), `MailAccount.identities`.
Its own address (`primary`) is the account's: its From name and signature are `display_name` and
`signature_html`. The others are stored per account (`collab_identities`):

- **Gmail**: every send-as address Gmail lists for the account, read with its settings ("Account
  settings", the same send-as list call, at most every 15 minutes, and at the sync a person asks for
  with `POST …/sync`). An address Gmail no longer lists goes; a new one appears. `POST
  …/identities/refresh` reads them now ("Check Gmail", for one just added there). Mail already
  written to a new address is found by it at once: `to_address` and `?to=` read the addresses as
  they are now. Each one's From name and signature are `pull` (`signature_sync`,
  `display_name_sync`): read from Gmail when they change there (the hashes of Gmail's values as last
  seen decide, so Gmail's change wins over an edit made here), and a change made in opendesk is kept
  in opendesk and used by its composer. Gmail lets addresses other than the primary one be changed
  only by service accounts with domain-wide authority, so opendesk never writes them to Gmail (no
  `sendAs/{email}` PATCH, nothing refused). `POST …/identities/{identity_id}/signature/pull` puts
  Gmail's signature back now ("Get from Gmail"). Signatures are sanitized with the signature allowlist
  and names through `displayname.Clean`; an empty Gmail name uses the account's From name. Its
  reply-to (`replyToAddress`) is read only. The default for new mail is the same: Gmail's default
  (`isDefault`) is read when it changes there, and one chosen here is kept in opendesk (`isDefault`
  is a setting of the address made default, so Gmail would refuse it for any but the primary). An
  address whose `verificationStatus` is `pending` shows but cannot send until its owner confirms it
  from the link Gmail emailed. Addresses are added and removed in Gmail only.
- **Microsoft**: Graph lists no send-as addresses on the Collab scopes, so aliases are added by hand
  (address, From name, reply-to, signature; opendesk only). Sending from one sets the MIME `From`;
  Exchange sends it only where the organization allows sending from aliases (SendFromAlias) and the
  address is the mailbox's, else it refuses (`502 send_failed`, "…has to allow sending from aliases…",
  `ErrorSendAsDenied`) or may send from the primary address instead. The add form suggests the
  mailbox's `proxyAddresses` (`/me?$select=proxyAddresses`) when Graph shares them (work and school
  accounts; personal accounts have none; a refusal means no suggestions).
- **IMAP**: aliases added by hand; the SMTP envelope and `From` use the alias, and the SMTP server
  decides whether it accepts it (`502 send_failed` with its reason).

Sending (`POST /v1/collab/messages`, drafts): the message goes out from `from_email`, which must be
one of the account's addresses that can send (`422 validation_failed` otherwise). Left out: a draft
saved again keeps its own From, a reply or forward goes from the address the original was sent from
or written to (`MailMessage.own_address`: its From, else To, Cc, then `Delivered-To`, `X-Original-To`,
`X-Forwarded-To`), else from the default. The From name is the address's (else the account's), its
reply-to becomes the `Reply-To` header, and the Message-ID takes the address's domain. Gmail's
`threadId` is set exactly as before.

The composer: From lists every account the person can send from with each of its addresses that can
send (`Name <email>`). New mail starts from the default, a reply, reply all or forward from the
address the answered message was written to. The signature follows the chosen address: it is the
composer's signature block, swapped for the new address's on a change of From (left out when the
person removed it). Reply all leaves out every one of the account's addresses. A change to
`reply_all` also publishes `collab.changed` for each shared or assigned conversation, to its own
audience, so its open reply buttons follow the preference without access to the whole account.
A `collab.accounts` event refreshes the account's open conversations too, so an open reply picks up
a changed address or signature.

### Who sends

A From name and a signature can name the member who sends the mail, so a shared support@ reads
"Maya Chen at Margin Support" with Maya's own title and phone, and her teammate's mail their own.
Both are stored as written and filled for the member writing (`internal/collab/personal.go`):

- **From names** are plain words or a format with the helpdesk's vocabulary (`internal/fromname`,
  contracts/teams.md "What the customer sees"): `{agent}` the sender's full name, `{agent_first}` its
  first word, `{mailbox}` the account's `name` (the address when unnamed), `{workspace}` the workspace's
  name. The same checks as a mailbox's `from_name_format`: up to 80 characters, only those variables, no
  `<`, `>` or control characters (`422 validation_failed`), and the same rule without a sender: the
  agent variable and the words up to the next variable are dropped, a format left with no variable
  reads `{mailbox}`. An address's empty From name uses the account's, format included.
- **Signatures** take the template variables that mean something without a ticket (contracts/templates.md,
  kind `collab_signature`): `agent.*` (the sender's name, first and last name, title, phone, pronouns,
  picture, and `agent.signature`, their personal signature), `mailbox.email` (the address it goes out
  from), `mailbox.name` (its From name, filled), `workspace.name` and `date.today`. Others are refused
  (`422 validation_failed`, "…has nothing to read here"). Tags are kept through the signature allowlist.
- **Filled for the caller**: `MailIdentity.from_name` and `filled_signature_html` in every account and
  conversation response, which the composer shows and puts in its signature block; the settings page
  previews what is typed with `POST …/identities/preview`.
- **The sender at send time**: the From name is filled again when the mail goes out, for the member
  sending it, whoever saved the draft; a draft sent as saved is composed again for its sender when its
  From name has variables. The signature is the one in the message: a composer that opens a saved draft
  whose address's signature has variables puts the opener's own in its signature block.

Reading: `MailThread.to_address` names the alias a conversation was written to or sent from (a small
chip in the list and the conversation), and `GET /v1/collab/threads?to=` shows one address's mail
(the mail page offers it for an account with more than one address, with each address's unread count from
`GET /v1/collab/counts`). In the sidebar such an account shows how many addresses it has besides its own
beside its name (a blue `+N`).

## Answering tickets

A member may answer an email ticket from one of their own addresses here instead of the ticket's reply
address, one reply at a time, so a customer who knows them gets mail from them. Nothing changes until
they choose it, and it is a reply on the ticket like any other: the team reads it, the SLA counts it,
and the customer's answers come back to the ticket.

- **On or off**: the workspace setting `collab_ticket_replies` (default on; admins, contracts/api.md
  `WorkspaceSettings`), on a workspace with Collab ("Who has it"). Users only: an API key, an AI client
  or Ollie never sends from a member's account.
- **Per address**: each support mailbox may set its own rules (`Mailbox.personal_replies`, contracts/api.md
  "Mailboxes"; admins): `enabled` and `reply_to` override the workspace's (`null` follows it), and
  `accounts` limits which addresses answer its tickets: `any` (default), `shared` (shared accounts only,
  never someone's private mail) or `domain` (addresses at the mailbox's own domain or an alias's). The
  rules are those of the ticket's reply address as it is now: moving the ticket moves them, and a ticket
  without one follows the workspace. They are checked when the reply is written and again when it goes
  out; the composer offers only what they allow and starts on their Reply-To. A refusal names the
  address (`409 collab_ticket_replies_off`, `422 validation_failed`).
- **From**: any address that can send of an account the member sees and acts on, their own private
  accounts included ("Who sees what", "Addresses"), on an email ticket with a customer address. A
  reply names it with `from_account` (contracts/api.md `POST /v1/tickets/{id}/messages`): `account_id`,
  `email` (left out: the address this member last answered the ticket from in that account, else the
  account's default) and `reply_to`.
- **Reply-To**: `"address"` uses the address's own reply-to, else none, so answers come to the
  address; `"mailbox"` names the ticket's reply address (its alias when the ticket was written to one),
  so answers arrive at the team's address like any email; or any email address. Left out, the ticket's
  reply address decides (`personal_replies.reply_to`), else the workspace's `collab_ticket_reply_to`
  (`"address"` or `"mailbox"`, default `"address"`).
- **What goes out**: personal mail, not the brand's: the address's From name and signature filled for
  the member ("Who sends"), the signature after the reply, no email layout and no `[#n]` tag. The
  subject is `Re: ` and the ticket's subject. It threads with the ticket's conversation (`In-Reply-To`,
  `References`), and its Message-ID is the ticket format at the address's domain, so an answer
  threads into the ticket even from a mail client that drops `References`. Files go as on any reply.
- **Sending**: the job `collab.send_ticket_reply` sends it through the account's provider, retried
  like any reply; the message's `delivery_status` goes from `pending` to `sent` or `failed` with the
  reason. It is stored in the account's Sent and conversation (Gmail: the conversation earlier replies
  on the ticket went into). The ticket's reply address does not change.
- **Answers**: when the sync stores a message that names one of the ticket's messages sent from this
  account (`In-Reply-To`, `References`) and that the account did not send, the ticket takes it in as
  an email to its reply address (contracts/api.md "Inbound email"): a customer reply that reopens the
  ticket, counts for the SLA and notifies as usual, once: the same email reaching the team's address
  too (through the Reply-To or a Cc) is a duplicate. Nothing else of the account reaches the ticket,
  and the conversation stays in the account as well.
- **The next reply**: the ticket composer starts from the ticket's reply address. Once a member has
  answered the ticket from one of their addresses, their next reply there starts from that address and
  its Reply-To, for them alone. Automations, auto-replies, CSAT emails, Ollie and chat follow-ups
  always go from the ticket's address.
- **When it can no longer go**: the account removed or no longer seen by the member, Collab or the
  setting off, or the address unable to send: the reply fails with the reason, and the composer goes
  back to the ticket's address. What is already on the ticket stays; a removed account brings no more
  answers.
- **Linked conversations**: a conversation that answered a ticket, or was answered from one, carries
  `ticket` (`MailThreadDetail`), shown to a caller who sees the ticket (contracts/teams.md
  "Visibility"), and the conversation links to it. On the ticket a reply sent this way says which
  address it went from (`Message.from_account`).

## Using an account for tickets

A shared address read in Mail can become a ticket inbox: `POST /v1/collab/accounts/{id}/use-for-tickets`
(admins, a signed-in person) makes a support mailbox (contracts/api.md "Mailboxes") of an account. The
caller must be the member who connected the account: anyone else's account is `404`, shared with them or
not, and a member below admin is `403`. A sample account is `422`.

- **The connection carries over.** A Google or Microsoft account's tokens belong to the Collab OAuth
  client, so the mailbox reads its inbox through the provider's API with them (`oauth_grant: "api"`,
  `oauth_client: "collab"`; `422 api_sync_unavailable` when the workspace cannot, as on connecting); an
  account that needs reconnecting is `422 reconnect_needed`. An IMAP account brings its IMAP and SMTP
  servers and passwords (`422 imap_off` while IMAP is off for the workspace). The secrets go from one
  sealed column to the other (`d.Box`) and never leave the server.
- **From now on.** The mailbox's first sync starts with new mail (`config.sync_start: "new"`): what the
  account already holds stays in Mail and never becomes tickets.
- **The body**: `{name?, team_id?, brand_id?, signature_html?, auto_reply_enabled?, auto_reply_subject?,
  auto_reply_html?, keep_account?}`, checked as on creating a mailbox (the name defaults to the account's,
  never an address; a team or brand of the workspace; an address another mailbox has is `409`). →
  `201 {mailbox_id, account_removed}`.
- **The account.** Unless `keep_account`, it is removed in the same transaction, with its mail in
  opendesk, so nothing shows in both places; its grant is not revoked, since the mailbox goes on using
  it. Kept, the address is read in both.
- Audit-logged `mailbox.created_from_collab` (`{account_id, provider, email, account_removed}`), with
  `mailbox.created` and `collab.accounts` events.

## Events

Collab events carry ids only and reach only the members who see what changed: they are
published with `events.Event.Users` (contracts/events.md "Scoped to people"), so the workspace
channel gets the `event.hidden` stand-in, replay hides them from everyone else, and they never go to
webhooks.

| type | data | to |
| --- | --- | --- |
| `collab.changed` | `{account_id: string \| null, thread_ids: string[], folders: boolean}`: conversations changed (synced, acted on, sent, shared, assigned, commented, followed or unfollowed, or their account's `reply_all` changed); `folders` when folders or counts changed. Refetch what is shown | who sees the account, plus who sees the conversations; a follow or unfollow, that member alone |
| `collab.accounts` | `{account_id}`: an account was connected, changed, removed, or changed status | its owner and audience, before and after |
| `collab.sidebar` | `{}`: the member saved their sidebar preferences (`PUT /v1/collab/sidebar`, with or without Collab). Refetch them | that member alone |

## Audit

`collab.account_connected` (`{provider, visibility}`), `collab.account_updated` (the changed field
names; `signature_html` with `from_provider` for a pull, `out_of_office` for the automatic reply,
`default_from` for the default address; an address added, changed or removed is `fields: ["identities"]`
with its `identity_id` and `added`, `removed` or the changed `identity_fields`),
`collab.account_disconnected`, `mailbox.created_from_collab` ("Using an account for tickets"), `collab.categories_updated` (`{scope: "workspace" | "team", team_id?, enabled, keys}`; an
account's own choice is `collab.account_updated` with `fields: ["categories"]`), `collab.category_rule`
(`{account_id, action: "added" | "removed", category}`, never the sender), `collab.history_import` (`{action: "started" | "paused" | "resumed" | "canceled",
since, include_spam_trash}`), `collab.thread_shared` (`{thread_id, everyone, team_ids,
user_ids}`), `collab.thread_assigned` (`{thread_id, user_ids}`), `collab.ai_draft_saved` (the
draft; `{actor: "ai", client, api_key_id, account_id, again}`, "AI drafts"). Never an address book entry,
subject, body or credential.

## Notifications

`collab_assigned` (`{thread_id, account_id, by, subject}`) and `collab_mention` (`{thread_id, comment_id, by, subject, preview, reply_to?}`), group `mail`:
in-app and push like other notifications, emailed by the member's notification preferences
(on by default). Their text names who assigned or mentioned and the conversation's subject. A
`collab_mention` with `reply_to` (the member's comment it answers) is a reply ("Replies") and says
"replied to your comment".

## Data

- `collab_accounts`, `collab_folders`, `collab_threads`, `collab_messages`, `collab_message_folders`,
  `collab_shares`, `collab_assignees`, `collab_comments`, `collab_sidebar_prefs`
  (`migrations/000636_collab.up.sql`), `collab_identities` (`migrations/000654_collab_identities.up.sql`,
  with `collab_threads.addresses`: every address on its messages, lower case, newest first, at most 100,
  and `collab_messages.delivered_to`). Everything is the workspace's and is deleted with it.
- `collab_history` (one row per account: the latest history import, its scope, place and counts;
  `migrations/000662_collab_history.up.sql`, with `collab_messages.size`, the generated
  `collab_messages.search`, `collab_accounts.stored_bytes` and `subscriptions.collab_storage_override`).
- `collab_category_sets` (the workspace's, each team's and each account's categories; one row per scope),
  `collab_category_rules` (an account's sender rules), `collab_category_examples` (conversations moved by
  hand, Ollie's examples; `migrations/000772_collab_category_examples.up.sql`), `collab_threads.category`, `category_source` and
  `category_pending`, `collab_messages.signals`, and `collab_accounts.category_keys` and `category_sig` (what
  the account was last sorted with) (`migrations/000684_collab_categories.up.sql`).
- `collab_accounts.config` (not secret) holds the granted `scopes` and, under `settings`, the settings
  sync state: the hashes last seen at the provider, when they were read, whether a person chose the
  From name, the automatic reply, the default address for new mail (and the hash of Gmail's) and the
  account address's reply-to. Each `collab_identities` row keeps the hashes of its own address's
  Gmail values (`sync_state`). It is written with `jsonb_set` under the row lock.
- Deleting an account deletes its folders, conversations, messages, comments, shares and stored raw
  messages (`collab.cleanup` removes the storage objects).
- `messages.collab_account_id`, `messages.collab_reply_to` and `collab_threads.ticket_id`
  (`migrations/000663_collab_ticket_replies.up.sql`, with `mailboxes.personal_replies`): the account a
  ticket reply went from and the Reply-To asked for, and the ticket a conversation answered. Deleting the account clears the first and
  keeps the reply; deleting the ticket clears the last.
- `collab_thread_followers` (`migrations/000770_collab_thread_followers.up.sql`): who follows each
  conversation ("Mentions") and when it last had something for them (`activity_at`). It goes with the
  conversation, the user or the workspace.
- `collab_comments.reply_to` and `replied` (`migrations/000771_collab_comment_replies.up.sql`): the
  comment a comment replies to, kept in its workspace and conversation by a trigger and cleared when that
  comment is deleted, and whether it was written as a reply ("Replies").
