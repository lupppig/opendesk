package mcpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/email"
)

// Collab tools (contracts/collab.md "AI drafts"): an API key with collab:draft reads the
// conversations of the member who created it, saves reply drafts for a person to review
// and send, and leaves the team AI notes. Nothing here sends, marks read or unread,
// moves or assigns; the API refuses those routes to a key whatever a tool asks.

const (
	maxListConversations = 50
	maxNoteChars         = 4000
	maxDraftAttachments  = 50
	collabBoxes          = "inbox, unread, assigned (to the member), shared (with the member), starred or all"
)

func collabTools() []*tool {
	scopes := []string{auth.ScopeCollabDraft}
	mailReader := func(p *auth.Principal) bool {
		return p.Kind == auth.KindAPIKey && (p.HasScope(auth.ScopeCollabDraft) || p.HasScope(auth.ScopeCollabOrganize))
	}
	return []*tool{
		{
			Name: "list_collab_conversations", Title: "List mail conversations", Offer: mailReader, ReadOnly: true, Idempotent: true,
			Description: "List the Collab email conversations the member who created your API key sees, newest activity first: " + collabBoxes + ". " +
				"An organization-only key sees only its selected accounts. Reading changes nothing. Returns up to 50 (default 20) and next_cursor when there are more.",
			Schema: obj(map[string]any{
				"box":        enum("Which conversations (default inbox).", "inbox", "unread", "assigned", "shared", "starred", "all"),
				"account_id": str("Only this mail account's conversations."),
				"query":      strN("Text to match in subjects, senders and messages.", 1, 200),
				"limit":      integer("How many conversations to return.", 1, maxListConversations, 20),
				"cursor":     str("next_cursor from a previous call with the same filters."),
			}),
			Run: listCollabConversations,
		},
		{
			Name: "get_collab_conversation", Title: "Read a mail conversation", Offer: mailReader, ReadOnly: true, Idempotent: true,
			Description: "Read one Collab conversation: its account and send-from addresses, its messages as plain text in order (drafts marked, " +
				"with drafted_by_ai on drafts an AI key saved) and the team's internal comments. Reading does not mark it read. " +
				"Long conversations keep the latest 50 messages.",
			Schema: obj(map[string]any{"conversation": str("The conversation id.")}, "conversation"),
			Run:    getCollabConversation,
		},
		{
			Name: "upload_collab_attachment", Title: "Upload a file for a mail reply draft", Scopes: scopes, OpenWorld: true,
			Description: "Upload a file for a mail reply draft: pass an https url (up to 25 MB) or its bytes as content_base64 (up to 6 MB). " +
				"Pass the returned attachment_id in attachment_ids on draft_collab_reply using the same API key. " +
				"Executables and scripts are refused. Unused uploads are deleted after 24 hours.",
			Schema: attachmentUploadSchema(),
			Run:    uploadCollabAttachment,
		},
		{
			Name: "draft_collab_reply", Title: "Draft a mail reply for review", Scopes: scopes, Idempotent: true,
			Description: "Save a reply to a Collab conversation as a draft in the mail account. Nothing is sent: the draft waits, labelled as yours, " +
				"for a person to review, edit and send. Replies to the latest incoming message unless message_id names another; recipients follow the " +
				"message unless to or cc are given. Pass draft_id to revise a draft you saved before (a draft a person has saved since is theirs: " +
				"save a new one). Pass attachment_ids from upload_collab_attachment to add files. When revising, existing attachments stay. " +
				"Write the reply in markdown, without a signature. The original message is quoted below it unless include_quote is false.",
			Schema: obj(map[string]any{
				"conversation":  str("The conversation id."),
				"body":          strN("The reply, in markdown.", 1, maxBodyChars),
				"reply_all":     map[string]any{"type": "boolean", "description": "Reply to everyone on the message (default only its sender)."},
				"message_id":    str("The message to answer (an id from get_collab_conversation); defaults to the latest incoming message, or the latest sent message in an outgoing-only conversation."),
				"draft_id":      str("A draft_id you saved before, to revise it."),
				"include_quote": map[string]any{"type": "boolean", "default": true, "description": "Include the answered message below the reply, including when revising a draft."},
				"claim_token":   str("The claim_token from claim_collab_conversation, when replying to a conversation you claimed; refused once the claim has expired or passed to another holder."),
				"to":            arr("Recipients instead of the message's.", strN("", 3, 254), 20),
				"cc":            arr("Copied addresses instead of the message's.", strN("", 3, 254), 20),
				"attachment_ids": arr("New files from upload_collab_attachment. Leave out to keep the draft's files as they are.",
					str("An attachment_id from upload_collab_attachment."), maxDraftAttachments),
				"note": strN("An internal note for the reviewer, in markdown, saved with the draft as an AI note (never sent): why it needs a person, what to check.", 1, maxNoteChars),
			}, "conversation", "body"),
			Run: draftCollabReply,
		},
		{
			Name: "claim_collab_conversation", Title: "Take the next mail conversation to draft", Scopes: scopes,
			Description: "Claim the conversation that has waited longest in Needs action on a shared account and has no draft yet, and read it " +
				"(as get_collab_conversation). It is yours for a few minutes: no other AI key is given it. Report back by saving a draft with " +
				"draft_collab_reply, passing the claim_token, which ends the claim, or by release_collab_conversation, with skip when you should not draft it. A claim " +
				"you abandon expires on its own. Claiming changes nothing a person sees; a person still sends every reply.",
			Schema: obj(map[string]any{
				"account_id": str("Only this mail account's conversations."),
				"minutes":    integer("How long to hold the claim.", 1, 15, 5),
				"categories": arr("Only conversations in these inbox categories (keys such as primary; primary also takes accounts whose "+
					"inbox is not split). A conversation still waiting to be sorted is not offered until it is.", str("A category key."), 8),
			}),
			Run: claimCollabConversation,
		},
		{
			Name: "release_collab_conversation", Title: "Hand a claimed mail conversation back", Scopes: scopes, Idempotent: true,
			Description: "Give back a conversation you claimed without drafting it. With skip, it is not offered to you again until new mail " +
				"arrives in it; give a short reason (for example not confident, needs pricing) so the team can see why.",
			Schema: obj(map[string]any{
				"conversation": str("The conversation id."),
				"skip":         map[string]any{"type": "boolean", "description": "Do not offer it to you again until new mail arrives."},
				"reason":       strN("Why, briefly.", 1, 500),
			}, "conversation"),
			Run: releaseCollabConversation,
		},
		{
			Name: "add_collab_note", Title: "Leave the team an internal note on a mail conversation", Scopes: scopes,
			Description: "Add an internal comment to a Collab conversation, shown as an AI note under your key's name. It is never sent to the customer: " +
				"use it to tell the reviewer why a draft needs a person (for example a credit to decide, a date to confirm) or why you did not draft. " +
				"Keep such notes out of draft bodies. A note cannot mention anyone. Write it in markdown.",
			Schema: obj(map[string]any{
				"conversation": str("The conversation id."),
				"note":         strN("The note, in markdown.", 1, maxNoteChars),
			}, "conversation", "note"),
			Run: addCollabNote,
		},
		{
			Name: "list_collab_draft_outcomes", Title: "See what became of your mail drafts", Scopes: scopes, ReadOnly: true, Idempotent: true,
			Description: "Read what people did with the drafts you saved, oldest news first: sent_unchanged, sent_edited (read the sent " +
				"message with get_collab_conversation to compare), discarded, replaced (a person wrote their own reply) or abandoned (the " +
				"conversation was done without it), with your own last text, your client_ref and any feedback a person gave (reason, note, " +
				"a better answer). Pass the last cursor you read to get only what is new; a draft comes back when someone adds feedback. " +
				"Use it to improve your instructions; nothing here changes the mail.",
			Schema: obj(map[string]any{
				"cursor": str("cursor of the last item you read; left out, from the start."),
				"limit":  integer("How many to return.", 1, maxListConversations, 20),
			}),
			Run: listCollabDraftOutcomes,
		},
	}
}

func listCollabDraftOutcomes(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Cursor string `json:"cursor"`
		Limit  int    `json:"limit"`
	}](raw)
	if err != nil {
		return nil, err
	}
	limit := a.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > maxListConversations {
		return nil, invalid("limit must be at most 50")
	}
	q := url.Values{"limit": {strconv.Itoa(limit)}}
	if s := strings.TrimSpace(a.Cursor); s != "" {
		if _, err := strconv.ParseUint(s, 10, 63); err != nil {
			return nil, invalid("cursor is not one this tool gave")
		}
		q.Set("cursor", s)
	}
	var pg struct {
		Data []struct {
			ConversationID string     `json:"conversation_id"`
			DraftID        string     `json:"draft_id"`
			ClientRef      string     `json:"client_ref"`
			AIBodyHTML     string     `json:"ai_body_html"`
			Outcome        *string    `json:"outcome"`
			OutcomeAt      *time.Time `json:"outcome_at"`
			TakenOverAt    *time.Time `json:"taken_over_at"`
			SentMessageID  *string    `json:"sent_message_id"`
			Feedback       *struct {
				Reason           string `json:"reason"`
				Note             string `json:"note"`
				BetterAnswerHTML string `json:"better_answer_html"`
			} `json:"feedback"`
			Cursor string `json:"cursor"`
		} `json:"data"`
		NextCursor *string `json:"next_cursor"`
	}
	if err := c.get(ctx, "/v1/collab/ai-drafts/outcomes", q, &pg); err != nil {
		return nil, err
	}
	type feedbackOut struct {
		Reason       string `json:"reason"`
		Note         string `json:"note,omitempty"`
		BetterAnswer string `json:"better_answer,omitempty"`
	}
	type outcomeOut struct {
		Conversation  string       `json:"conversation"`
		DraftID       string       `json:"draft_id"`
		Outcome       string       `json:"outcome,omitempty"`
		At            *time.Time   `json:"at,omitempty"`
		EditedByHuman bool         `json:"taken_over_by_a_person,omitempty"`
		ClientRef     string       `json:"client_ref,omitempty"`
		YourText      string       `json:"your_text"`
		SentMessageID string       `json:"sent_message_id,omitempty"`
		Feedback      *feedbackOut `json:"feedback,omitempty"`
		Cursor        string       `json:"cursor"`
	}
	out := struct {
		Outcomes   []outcomeOut `json:"outcomes"`
		NextCursor *string      `json:"next_cursor,omitempty"`
	}{Outcomes: []outcomeOut{}, NextCursor: pg.NextCursor}
	for _, d := range pg.Data {
		o := outcomeOut{Conversation: d.ConversationID, DraftID: d.DraftID, At: d.OutcomeAt, EditedByHuman: d.TakenOverAt != nil,
			ClientRef: d.ClientRef, YourText: clip(email.HTMLToText(d.AIBodyHTML), messageChars), Cursor: d.Cursor}
		if d.Outcome != nil {
			o.Outcome = *d.Outcome
		}
		if d.SentMessageID != nil {
			o.SentMessageID = *d.SentMessageID
		}
		if d.Feedback != nil {
			o.Feedback = &feedbackOut{Reason: d.Feedback.Reason, Note: d.Feedback.Note,
				BetterAnswer: clip(email.HTMLToText(d.Feedback.BetterAnswerHTML), messageChars)}
		}
		out.Outcomes = append(out.Outcomes, o)
	}
	return out, nil
}

// --- API shapes ----------------------------------------------------------------------

type mailAddress struct {
	Name  string `json:"name"`
	Email string `json:"email"`
}

type apiMailThread struct {
	ID            string        `json:"id"`
	AccountID     string        `json:"account_id"`
	Subject       string        `json:"subject"`
	Snippet       string        `json:"snippet"`
	Participants  []mailAddress `json:"participants"`
	LastMessageAt time.Time     `json:"last_message_at"`
	MessageCount  int           `json:"message_count"`
	Unread        bool          `json:"unread"`
	Assignees     []userRef     `json:"assignees"`
	CommentCount  int           `json:"comment_count"`
}

type apiMailMessage struct {
	ID          string        `json:"id"`
	From        mailAddress   `json:"from"`
	To          []mailAddress `json:"to"`
	Cc          []mailAddress `json:"cc"`
	ReplyTo     []mailAddress `json:"reply_to"`
	Subject     string        `json:"subject"`
	BodyHTML    string        `json:"body_html"`
	BodyText    string        `json:"body_text"`
	SentAt      time.Time     `json:"sent_at"`
	Draft       bool          `json:"draft"`
	DraftID     *string       `json:"draft_id"`
	InReplyToID string        `json:"in_reply_to_id"`
	DraftedByAI *string       `json:"drafted_by_ai"`
	Outgoing    bool          `json:"outgoing"`
	Attachments []struct {
		Filename string `json:"filename"`
		Inline   bool   `json:"inline"`
	} `json:"attachments"`
}

type apiMailDetail struct {
	Thread  apiMailThread `json:"thread"`
	Account struct {
		ID         string `json:"id"`
		Email      string `json:"email"`
		Name       string `json:"name"`
		Identities []struct {
			Email   string `json:"email"`
			CanSend bool   `json:"can_send"`
		} `json:"identities"`
	} `json:"account"`
	Messages []apiMailMessage `json:"messages"`
	Comments []struct {
		Author    *userRef  `json:"author"`
		BodyHTML  string    `json:"body_html"`
		CreatedAt time.Time `json:"created_at"`
		AINoteBy  *string   `json:"ai_note_by"`
	} `json:"comments"`
	AISkips []struct {
		Client string    `json:"client"`
		Reason string    `json:"reason"`
		At     time.Time `json:"at"`
	} `json:"ai_skips"`
}

// --- outputs -------------------------------------------------------------------------

type outConversation struct {
	ID            string    `json:"id"`
	AccountID     string    `json:"account_id"`
	Subject       string    `json:"subject"`
	Snippet       string    `json:"snippet,omitempty"`
	Participants  []string  `json:"participants,omitempty"`
	Unread        bool      `json:"unread"`
	Assignees     []string  `json:"assignees,omitempty"`
	MessageCount  int       `json:"message_count"`
	CommentCount  int       `json:"comment_count,omitempty"`
	LastMessageAt time.Time `json:"last_message_at"`
}

type outMail struct {
	ID          string    `json:"id"`
	From        string    `json:"from"`
	To          []string  `json:"to,omitempty"`
	Cc          []string  `json:"cc,omitempty"`
	At          time.Time `json:"at"`
	Outgoing    bool      `json:"outgoing,omitempty"`
	Draft       bool      `json:"draft,omitempty"`
	DraftID     string    `json:"draft_id,omitempty"`
	DraftedByAI string    `json:"drafted_by_ai,omitempty"`
	Attachments []string  `json:"attachments,omitempty"`
	Text        string    `json:"text"`
	Truncated   bool      `json:"truncated,omitempty"`
}

type outComment struct {
	Author string    `json:"author,omitempty"`
	AINote string    `json:"ai_note_by,omitempty"`
	At     time.Time `json:"at"`
	Text   string    `json:"text"`
}

type outSkip struct {
	By     string    `json:"by"`
	Reason string    `json:"reason,omitempty"`
	At     time.Time `json:"at"`
}

type conversationOut struct {
	Conversation   outConversation `json:"conversation"`
	Account        string          `json:"account"`
	SendsFrom      []string        `json:"sends_from,omitempty"`
	Messages       []outMail       `json:"messages"`
	Comments       []outComment    `json:"team_comments,omitempty"`
	SkippedBy      []outSkip       `json:"skipped_by_ai,omitempty"`
	EarlierOmitted int             `json:"earlier_messages_omitted,omitempty"`
	TextSpent      bool            `json:"text_truncated,omitempty"`
}

func addressText(a mailAddress) string {
	if a.Name != "" && !strings.EqualFold(a.Name, a.Email) {
		return a.Name + " <" + a.Email + ">"
	}
	return a.Email
}

func emailsOf(list []mailAddress) []string {
	out := make([]string, 0, len(list))
	for _, a := range list {
		out = append(out, a.Email)
	}
	return out
}

func compactConversation(t apiMailThread) outConversation {
	o := outConversation{ID: t.ID, AccountID: t.AccountID, Subject: t.Subject, Snippet: clip(t.Snippet, 200), Unread: t.Unread,
		MessageCount: t.MessageCount, CommentCount: t.CommentCount, LastMessageAt: t.LastMessageAt}
	for _, p := range t.Participants {
		o.Participants = append(o.Participants, addressText(p))
	}
	for _, u := range t.Assignees {
		o.Assignees = append(o.Assignees, u.Name)
	}
	return o
}

// --- tools ---------------------------------------------------------------------------

func listCollabConversations(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Box       string `json:"box"`
		AccountID string `json:"account_id"`
		Query     string `json:"query"`
		Limit     int    `json:"limit"`
		Cursor    string `json:"cursor"`
	}](raw)
	if err != nil {
		return nil, err
	}
	if err := oneOf(a.Box, "box", "inbox", "unread", "assigned", "shared", "starred", "all"); err != nil {
		return nil, err
	}
	q := url.Values{}
	if a.Box != "" {
		q.Set("box", a.Box)
	}
	if a.AccountID != "" {
		id, err := idRef(a.AccountID, "account_id")
		if err != nil {
			return nil, err
		}
		q.Set("account_id", id)
	}
	if s := strings.TrimSpace(a.Query); s != "" {
		q.Set("q", s)
	}
	limit := a.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > maxListConversations {
		return nil, invalid("limit must be at most 50")
	}
	q.Set("limit", strconv.Itoa(limit))
	if a.Cursor != "" {
		q.Set("cursor", a.Cursor)
	}
	var pg page[apiMailThread]
	if err := c.get(ctx, "/v1/collab/threads", q, &pg); err != nil {
		return nil, err
	}
	out := struct {
		Conversations []outConversation `json:"conversations"`
		NextCursor    *string           `json:"next_cursor,omitempty"`
	}{Conversations: []outConversation{}, NextCursor: pg.NextCursor}
	for _, t := range pg.Data {
		out.Conversations = append(out.Conversations, compactConversation(t))
	}
	return out, nil
}

func loadConversation(ctx context.Context, c *caller, rawID string) (*apiMailDetail, error) {
	id, err := idRef(rawID, "conversation")
	if err != nil {
		return nil, err
	}
	var d apiMailDetail
	if err := c.get(ctx, "/v1/collab/threads/"+id, nil, &d); err != nil {
		return nil, err
	}
	return &d, nil
}

func getCollabConversation(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Conversation string `json:"conversation"`
	}](raw)
	if err != nil {
		return nil, err
	}
	d, err := loadConversation(ctx, c, a.Conversation)
	if err != nil {
		return nil, err
	}
	return renderConversation(d), nil
}

// renderConversation is a conversation as the tools return it: the newest messages as
// plain text within the text budget, and the team's comments.
func renderConversation(d *apiMailDetail) conversationOut {
	out := conversationOut{Conversation: compactConversation(d.Thread), Account: d.Account.Email, Messages: []outMail{}}
	for _, id := range d.Account.Identities {
		if id.CanSend {
			out.SendsFrom = append(out.SendsFrom, id.Email)
		}
	}
	list := d.Messages
	if len(list) > threadMessages {
		out.EarlierOmitted = len(list) - threadMessages
		list = list[len(list)-threadMessages:]
	}
	// The newest messages matter most: spend the text budget from the end.
	budget := threadChars
	rendered := make([]outMail, len(list))
	for i := len(list) - 1; i >= 0; i-- {
		m := list[i]
		om := outMail{ID: m.ID, From: addressText(m.From), To: emailsOf(m.To), Cc: emailsOf(m.Cc), At: m.SentAt, Outgoing: m.Outgoing, Draft: m.Draft}
		if m.DraftID != nil {
			om.DraftID = *m.DraftID
		}
		if m.DraftedByAI != nil {
			om.DraftedByAI = *m.DraftedByAI
		}
		for _, at := range m.Attachments {
			if !at.Inline {
				om.Attachments = append(om.Attachments, at.Filename)
			}
		}
		n := min(messageChars, budget)
		text := strings.TrimSpace(m.BodyText)
		if utf8.RuneCountInString(text) > n {
			text, om.Truncated = clip(text, n), true
		}
		budget -= utf8.RuneCountInString(text)
		if budget <= 0 {
			budget = 0
			out.TextSpent = true
		}
		om.Text = text
		rendered[i] = om
	}
	out.Messages = rendered
	for _, cm := range d.Comments {
		oc := outComment{At: cm.CreatedAt, Text: clip(email.HTMLToText(cm.BodyHTML), messageChars)}
		if cm.Author != nil {
			oc.Author = cm.Author.Name
		}
		if cm.AINoteBy != nil {
			oc.AINote = *cm.AINoteBy
		}
		out.Comments = append(out.Comments, oc)
	}
	for _, sk := range d.AISkips {
		out.SkippedBy = append(out.SkippedBy, outSkip{By: sk.Client, Reason: sk.Reason, At: sk.At})
	}
	return out
}

func addCollabNote(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Conversation string `json:"conversation"`
		Note         string `json:"note"`
	}](raw)
	if err != nil {
		return nil, err
	}
	id, err := idRef(a.Conversation, "conversation")
	if err != nil {
		return nil, err
	}
	html, err := noteHTML(a.Note)
	if err != nil {
		return nil, err
	}
	var saved struct {
		ID       string  `json:"id"`
		AINoteBy *string `json:"ai_note_by"`
	}
	if err := c.do(ctx, http.MethodPost, "/v1/collab/threads/"+id+"/comments", nil, map[string]any{"body_html": html}, &saved); err != nil {
		return nil, err
	}
	out := struct {
		NoteID       string `json:"note_id"`
		Conversation string `json:"conversation"`
		AINoteBy     string `json:"ai_note_by,omitempty"`
		Note         string `json:"note"`
	}{NoteID: saved.ID, Conversation: id, Note: "an internal comment for the team; never sent to the customer"}
	if saved.AINoteBy != nil {
		out.AINoteBy = *saved.AINoteBy
	}
	return out, nil
}

// noteHTML is an AI note's markdown as the comment HTML the API takes.
func noteHTML(md string) (string, error) {
	if utf8.RuneCountInString(md) > maxNoteChars {
		return "", invalid("note is at most 4000 characters")
	}
	return markdownBody(md)
}

func claimCollabConversation(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		AccountID  string   `json:"account_id"`
		Minutes    int      `json:"minutes"`
		Categories []string `json:"categories"`
	}](raw)
	if err != nil {
		return nil, err
	}
	body := map[string]any{}
	if len(a.Categories) > 8 {
		return nil, invalid("categories: at most 8")
	}
	if len(a.Categories) > 0 {
		body["categories"] = a.Categories
	}
	if a.AccountID != "" {
		id, err := idRef(a.AccountID, "account_id")
		if err != nil {
			return nil, err
		}
		body["account_id"] = id
	}
	if a.Minutes != 0 {
		if a.Minutes < 1 || a.Minutes > 15 {
			return nil, invalid("minutes must be 1 to 15")
		}
		body["ttl_seconds"] = a.Minutes * 60
	}
	var r struct {
		Claim *struct {
			ConversationID string    `json:"conversation_id"`
			Token          string    `json:"claim_token"`
			ExpiresAt      time.Time `json:"expires_at"`
		} `json:"claim"`
		Conversation *apiMailDetail `json:"conversation"`
	}
	if err := c.do(ctx, http.MethodPost, "/v1/collab/ai-queue/claim", nil, body, &r); err != nil {
		return nil, err
	}
	if r.Claim == nil || r.Conversation == nil {
		return struct {
			Claimed bool   `json:"claimed"`
			Note    string `json:"note"`
		}{false, "nothing is waiting for a draft; ask again later"}, nil
	}
	return struct {
		Claimed      bool            `json:"claimed"`
		ClaimToken   string          `json:"claim_token"`
		ExpiresAt    time.Time       `json:"expires_at"`
		Note         string          `json:"note"`
		Conversation conversationOut `json:"conversation"`
	}{true, r.Claim.Token, r.Claim.ExpiresAt, collabClaimNote, renderConversation(r.Conversation)}, nil
}

const collabClaimNote = "yours until expires_at: draft_collab_reply with this claim_token ends the claim; or release_collab_conversation, with skip when you should not draft it"

func releaseCollabConversation(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Conversation string `json:"conversation"`
		Skip         bool   `json:"skip"`
		Reason       string `json:"reason"`
	}](raw)
	if err != nil {
		return nil, err
	}
	id, err := idRef(a.Conversation, "conversation")
	if err != nil {
		return nil, err
	}
	body := map[string]any{"skip": a.Skip, "reason": strings.TrimSpace(a.Reason)}
	if err := c.do(ctx, http.MethodPost, "/v1/collab/ai-queue/claims/"+id+"/release", nil, body, nil); err != nil {
		return nil, err
	}
	return struct {
		Released bool `json:"released"`
		Skipped  bool `json:"skipped"`
	}{true, a.Skip}, nil
}

type collabDraftResult struct {
	DraftID      string   `json:"draft_id"`
	Conversation string   `json:"conversation"`
	To           []string `json:"to"`
	Cc           []string `json:"cc,omitempty"`
	Subject      string   `json:"subject"`
	DraftedByAI  string   `json:"drafted_by_ai,omitempty"`
	Attachments  []string `json:"attachments,omitempty"`
	Note         string   `json:"note"`
}

const collabDraftNote = "saved as a draft, not sent; a person reviews, edits and sends it"

func draftCollabReply(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Conversation  string   `json:"conversation"`
		Body          string   `json:"body"`
		ReplyAll      bool     `json:"reply_all"`
		MessageID     string   `json:"message_id"`
		DraftID       string   `json:"draft_id"`
		IncludeQuote  *bool    `json:"include_quote"`
		ClaimToken    string   `json:"claim_token"`
		To            []string `json:"to"`
		Cc            []string `json:"cc"`
		AttachmentIDs []string `json:"attachment_ids"`
		Note          string   `json:"note"`
	}](raw)
	if err != nil {
		return nil, err
	}
	note := ""
	if strings.TrimSpace(a.Note) != "" {
		if note, err = noteHTML(a.Note); err != nil {
			return nil, err
		}
	}
	if a.ClaimToken != "" && a.DraftID != "" {
		return nil, invalid("claim_token reports back on a claim with a new draft; leave out draft_id")
	}
	if len(a.To) > 20 || len(a.Cc) > 20 {
		return nil, invalid("at most 20 to and 20 cc addresses")
	}
	if len(a.AttachmentIDs) > maxDraftAttachments {
		return nil, invalid("at most 50 attachment_ids")
	}
	for i, rawID := range a.AttachmentIDs {
		id, err := idRef(rawID, "attachment_id")
		if err != nil {
			return nil, err
		}
		a.AttachmentIDs[i] = id
	}
	html, err := markdownBody(a.Body)
	if err != nil {
		return nil, err
	}
	d, err := loadConversation(ctx, c, a.Conversation)
	if err != nil {
		return nil, err
	}
	includeQuote := a.IncludeQuote == nil || *a.IncludeQuote
	var saved apiMailMessage
	if a.DraftID != "" {
		id, err := idRef(a.DraftID, "draft_id")
		if err != nil {
			return nil, err
		}
		var draft *apiMailMessage
		for i := range d.Messages {
			if m := &d.Messages[i]; m.Draft && m.DraftID != nil && *m.DraftID == id {
				draft = m
			}
		}
		if draft == nil {
			return nil, invalid("draft_id is not a draft of this conversation")
		}
		if includeQuote {
			// A revision replaces the reply text and reuses its own quote. Legacy drafts
			// without a quote get it from their original parent when it is still visible.
			quote := savedCollabReplyQuote(draft.BodyHTML)
			if quote == "" && draft.InReplyToID != "" {
				if original, err := answered(d, draft.InReplyToID); err == nil {
					quote = collabReplyQuote(original)
				}
			}
			html += quote
		}
		to, cc := emailsOf(draft.To), emailsOf(draft.Cc)
		if a.To != nil {
			to = a.To
		}
		if a.Cc != nil {
			cc = a.Cc
		}
		body := map[string]any{"to": to, "cc": cc, "subject": draft.Subject, "body_html": html}
		if len(a.AttachmentIDs) > 0 {
			body["attachment_ids"] = a.AttachmentIDs
		}
		if err := c.do(ctx, http.MethodPut, "/v1/collab/drafts/"+id, nil, body, &saved); err != nil {
			return nil, err
		}
		if note != "" {
			// Saving again has no note of its own: the note is added beside the draft.
			if err := c.do(ctx, http.MethodPost, "/v1/collab/threads/"+d.Thread.ID+"/comments", nil, map[string]any{"body_html": note}, nil); err != nil {
				return nil, err
			}
		}
	} else {
		orig, err := answered(d, a.MessageID)
		if err != nil {
			return nil, err
		}
		if includeQuote {
			html += collabReplyQuote(orig)
		}
		to, cc := replyRecipients(d, orig, a.ReplyAll)
		if a.To != nil {
			to = a.To
		}
		if a.Cc != nil {
			cc = a.Cc
		}
		if len(to)+len(cc) == 0 {
			return nil, invalid("the message has nobody to reply to: pass to")
		}
		mode := "reply"
		if a.ReplyAll {
			mode = "reply_all"
		}
		body := map[string]any{"account_id": d.Account.ID, "mode": mode, "message_id": orig.ID, "to": to, "cc": cc,
			"subject": "", "body_html": html}
		if len(a.AttachmentIDs) > 0 {
			body["attachment_ids"] = a.AttachmentIDs
		}
		if a.ClaimToken != "" {
			token, err := idRef(a.ClaimToken, "claim_token")
			if err != nil {
				return nil, err
			}
			body["claim_token"] = token
		}
		if note != "" {
			body["ai_note"] = note
		}
		if err := c.do(ctx, http.MethodPost, "/v1/collab/drafts", nil, body, &saved); err != nil {
			return nil, err
		}
	}
	out := collabDraftResult{Conversation: d.Thread.ID, To: emailsOf(saved.To), Cc: emailsOf(saved.Cc), Subject: saved.Subject, Note: collabDraftNote}
	if saved.DraftID != nil {
		out.DraftID = *saved.DraftID
	}
	if saved.DraftedByAI != nil {
		out.DraftedByAI = *saved.DraftedByAI
	}
	for _, file := range saved.Attachments {
		if !file.Inline {
			out.Attachments = append(out.Attachments, file.Filename)
		}
	}
	return out, nil
}

// answered picks the named message, or the latest incoming mail. An outgoing-only
// conversation can still be followed up by replying to its latest sent message.
func answered(d *apiMailDetail, rawID string) (*apiMailMessage, error) {
	if rawID != "" {
		id, err := idRef(rawID, "message_id")
		if err != nil {
			return nil, err
		}
		for i := range d.Messages {
			if m := &d.Messages[i]; m.ID == id && !m.Draft {
				return m, nil
			}
		}
		return nil, invalid("message_id is not a message of this conversation")
	}
	var latestSent *apiMailMessage
	for i := len(d.Messages) - 1; i >= 0; i-- {
		m := &d.Messages[i]
		if m.Draft {
			continue
		}
		if !m.Outgoing {
			return m, nil
		}
		if latestSent == nil {
			latestSent = m
		}
	}
	if latestSent != nil {
		return latestSent, nil
	}
	return nil, invalid("the conversation has no message to reply to")
}

// replyRecipients are who a reply goes to, as the composer picks them: the sender (its
// Reply-To when set), or for mail the account wrote, its recipients; reply all adds the
// others on the message. The account's own addresses are left out.
func replyRecipients(d *apiMailDetail, m *apiMailMessage, all bool) (to, cc []string) {
	own := map[string]bool{strings.ToLower(d.Account.Email): true}
	for _, id := range d.Account.Identities {
		own[strings.ToLower(id.Email)] = true
	}
	seen := map[string]bool{}
	add := func(list *[]string, addrs ...mailAddress) {
		for _, x := range addrs {
			e := strings.ToLower(strings.TrimSpace(x.Email))
			if e == "" || own[e] || seen[e] {
				continue
			}
			seen[e] = true
			*list = append(*list, e)
		}
	}
	to, cc = []string{}, []string{}
	switch {
	case m.Outgoing:
		add(&to, m.To...)
	case len(m.ReplyTo) > 0:
		add(&to, m.ReplyTo...)
	default:
		add(&to, m.From)
	}
	if all {
		if !m.Outgoing {
			add(&cc, m.To...)
		}
		add(&cc, m.Cc...)
	}
	return to, cc
}
