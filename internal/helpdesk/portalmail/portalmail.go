// Package portalmail writes the emails the customer portal sends to customers: the
// invitation, the password link and the notice that a password changed
// (contracts/customer-portal.md "Emails"). Their words come from the customer-facing
// catalogs (portal.mail.*) in the customer's language, and they are rendered in the
// brand's email design (contracts/templates.md "Email design").
package portalmail

import (
	"context"
	"html"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/config"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/helpdesk/helpsite"
	"github.com/useopendesk/opendesk/internal/templates"
)

// The portal's emails.
const (
	Invite          = "portal_invite"
	Reset           = "portal_reset"
	PasswordChanged = "portal_password_changed"
)

// InviteDays is how long an invitation's link works.
const InviteDays = 7

// Kinds are the portal's emails, in the order settings show them.
var Kinds = []string{Invite, Reset, PasswordChanged}

// Valid reports whether kind is one of the portal's emails.
func Valid(kind string) bool { return kind == Invite || kind == Reset || kind == PasswordChanged }

// Mail is a rendered portal email.
type Mail struct {
	Subject string
	HTML    string
	Text    string
	Locale  string // the language it is written in
}

// Input is what one email says.
type Input struct {
	Kind string
	// Brand is the name the portal shows (the help center's title); "" = the brand's name.
	Brand string
	// Locale is the customer's language when known (the page they asked from); "" = the
	// brand's, else the workspace's, else English.
	Locale string
	Link   string
	Days   int // how long an invitation's link works
}

// Load renders in for the brand of workspace wid.
func Load(ctx context.Context, q db.Querier, cfg *config.Config, wid, brandID uuid.UUID, in Input) (Mail, error) {
	tc, err := templates.Load(ctx, q, cfg, templates.Ref{WorkspaceID: wid, BrandID: &brandID, Now: time.Now()})
	if err != nil {
		return Mail{}, err
	}
	design, err := templates.LoadDesign(ctx, q, wid, tc.BrandID)
	if err != nil {
		return Mail{}, err
	}
	return Render(tc, design, in), nil
}

// Render writes in, in the brand's layout around it.
func Render(tc *templates.Context, design templates.Design, in Input) Mail {
	lang := ""
	for _, l := range []string{in.Locale, tc.Locale} {
		if lang = helpsite.MatchLocale(l); lang != "" {
			break
		}
	}
	if lang == "" {
		lang = "en"
	}
	brand := strings.TrimSpace(in.Brand)
	if brand == "" {
		brand = tc.BrandName
	}
	prefix := map[string]string{Invite: "invite", Reset: "reset", PasswordChanged: "changed"}[in.Kind]
	if prefix == "" {
		prefix = "reset"
	}
	t := func(key string) string {
		return helpsite.T(lang, "portal.mail."+prefix+"_"+key, "brand", brand, "days", in.Days)
	}
	accent := design.Layout.Accent
	if !templates.ValidColor(accent) {
		accent = tc.BrandColor
	}
	dir := "ltr"
	if helpsite.RTL(lang) {
		dir = "rtl"
	}
	p := func(s string) string { return "<p>" + html.EscapeString(s) + "</p>" }
	button := `<p style="margin:20px 0"><a href="` + html.EscapeString(in.Link) + `" style="display:inline-block;padding:10px 18px;border:2px solid ` + accent +
		`;border-radius:8px;background-color:#FFFFFF;color:#0A0A0A;text-decoration:none;font-weight:600">` + html.EscapeString(t("button")) + `</a></p>`
	reason := `<p style="font-size:13px;color:#737373">` + html.EscapeString(t("reason")) + `</p>`

	body := []string{`<p><strong>` + html.EscapeString(t("title")) + `</strong></p>`, p(t("intro"))}
	text := []string{t("title"), t("intro")}
	// The notice keeps its warning next to the link, so it reads as one.
	if in.Kind == PasswordChanged {
		body = append(body, p(t("warning")), button, reason)
		text = append(text, t("warning"), t("button")+": "+in.Link, t("reason"))
	} else {
		body = append(body, button, p(t("expiry")), reason)
		text = append(text, t("button")+": "+in.Link, t("expiry"), t("reason"))
	}
	content := `<div dir="` + dir + `">` + strings.Join(body, "") + `</div>`
	m := tc.RenderEmail(design, templates.Parts{Preheader: t("preheader"), Content: content, ContentText: strings.Join(text, "\n\n")})
	return Mail{Subject: t("subject"), HTML: m.HTML, Text: m.Text, Locale: lang}
}
