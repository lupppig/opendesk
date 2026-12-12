package mcpserver

import (
	"html"
	"slices"
	"strings"
	"time"

	"golang.org/x/net/html/atom"

	"github.com/useopendesk/opendesk/internal/email"
)

// collabReplyQuote uses the original's text so a quote can be edited in another mail
// client and carries only the quoted text and addresses that were visible on the message.
func collabReplyQuote(m *apiMailMessage) string {
	var quote strings.Builder
	quote.WriteString(`<blockquote class="gmail_quote"><p>----- Original Message -----<br>`)
	row := func(label, value string) {
		quote.WriteString(label + ": " + html.EscapeString(value) + "<br>")
	}
	format := func(list []mailAddress) string {
		addresses := make([]string, len(list))
		for i, addr := range list {
			addresses[i] = addressText(addr)
		}
		return strings.Join(addresses, ", ")
	}
	row("From", addressText(m.From))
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

func savedCollabReplyQuote(body string) string {
	doc := email.ParseHTML(body)
	if doc == nil {
		return ""
	}
	for node := range doc.Descendants() {
		if node.DataAtom != atom.Blockquote {
			continue
		}
		for _, attr := range node.Attr {
			if attr.Key == "class" && slices.Contains(strings.Fields(attr.Val), "gmail_quote") {
				return email.RenderHTML(node)
			}
		}
	}
	return ""
}
