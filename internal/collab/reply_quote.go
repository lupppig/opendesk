package collab

import (
	"context"
	"errors"
	"html"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/net/html/atom"

	"github.com/useopendesk/opendesk/internal/email"
)

// AI reply drafts quote the message they answer ("AI drafts"): the same markup the web
// composer keeps as its quote (a blockquote of class gmail_quote).

// replyQuote quotes the original's text, so the quote can be edited in another mail client,
// and only the addresses that were visible on it (never its Bcc).
func replyQuote(m *messageRow) string {
	var quote strings.Builder
	quote.WriteString(`<blockquote class="gmail_quote"><p>----- Original Message -----<br>`)
	row := func(label, value string) {
		quote.WriteString(label + ": " + html.EscapeString(value) + "<br>")
	}
	format := func(list []Address) string {
		addresses := make([]string, len(list))
		for i, addr := range list {
			addresses[i] = quotedAddress(addr)
		}
		return strings.Join(addresses, ", ")
	}
	row("From", quotedAddress(m.From))
	row("Sent", m.SentAt.Format(time.RFC1123Z))
	row("To", format(m.To))
	if len(m.Cc) > 0 {
		row("Cc", format(m.Cc))
	}
	row("Subject", m.Subject)
	quote.WriteString("</p>")
	quote.WriteString(email.TextToHTML(m.BodyText))
	quote.WriteString("</blockquote>")
	return quote.String()
}

func quotedAddress(a Address) string {
	if a.Name != "" && !strings.EqualFold(a.Name, a.Email) {
		return a.Name + " <" + a.Email + ">"
	}
	return a.Email
}

// savedReplyQuote is the reply quote a body holds, or "".
func savedReplyQuote(body string) string {
	doc := email.ParseHTML(body)
	if doc == nil {
		return ""
	}
	for node := range doc.Descendants() {
		if node.DataAtom == atom.Blockquote && hasClass(node, "gmail_quote") {
			return email.RenderHTML(node)
		}
	}
	return ""
}

// quoteWanted reports whether an AI client's reply draft gets the quote: unless it asked
// for none.
func quoteWanted(include *bool) bool { return include == nil || *include }

// draftQuote is the quote an AI draft saved again keeps: its own, else (a draft saved
// without one) the message it answers when that is still stored in its conversation.
func (s *service) draftQuote(ctx context.Context, draft *messageRow) (string, error) {
	if quote := savedReplyQuote(draft.BodyHTML); quote != "" {
		return quote, nil
	}
	parent := bare(draft.InReplyTo)
	if parent == "" {
		return "", nil
	}
	orig, err := scanMessage(s.d.DB.Pool.QueryRow(ctx, `SELECT `+messageColumns+` FROM collab_messages m
		WHERE m.workspace_id = $1 AND m.account_id = $2 AND m.thread_id = $3 AND m.message_id = $4 AND m.id <> $5 AND NOT m.draft
		ORDER BY m.sent_at LIMIT 1`, draft.WorkspaceID, draft.AccountID, draft.ThreadID, parent, draft.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return replyQuote(orig), nil
}
