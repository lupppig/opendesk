package ai

import (
	"context"
	"html"
	"net/http"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/ai/bots"
	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/displayname"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/fromname"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/helpdesk/routing"
	"github.com/useopendesk/opendesk/internal/httpx"
	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/templates"
)

// The playground's email channel (contracts/agent.md "Playground"): what the email agent
// would do with an email to one of the workspace's mailboxes. It takes the same checks and
// the same loop as EmailAnswer, on a made-up email: nothing is sent, no ticket or contact
// is created, and nothing is recorded but the usage.

// PlaygroundEmailInput is the body of POST /v1/ai/agent/playground/email.
type PlaygroundEmailInput struct {
	MailboxID string      `json:"mailbox_id" doc:"The mailbox the email is written to"`
	FromName  string      `json:"from_name,omitempty" maxLength:"100"`
	FromEmail string      `json:"from_email" maxLength:"254"`
	Subject   string      `json:"subject" maxLength:"300"`
	Body      string      `json:"body" maxLength:"10000" doc:"The email, plain text"`
	Settings  *AgentDraft `json:"settings,omitempty" doc:"Unsaved drafts of the agent's settings; the bot is the mailbox's"`
}

// PlaygroundEmail is the email the agent would send or suggest, as the customer gets it.
type PlaygroundEmail struct {
	FromName  string `json:"from_name"`
	FromEmail string `json:"from_email"`
	To        string `json:"to"`
	Subject   string `json:"subject"`
	HTML      string `json:"html" doc:"The whole email in the mailbox's brand layout"`
	Text      string `json:"text"`
}

// PlaygroundBot is the bot a playground email answers as.
type PlaygroundBot struct {
	ID   *string `json:"id" doc:"null for the built-in default"`
	Name string  `json:"name"`
}

// PlaygroundEmailOutput is what the email agent would do.
type PlaygroundEmailOutput struct {
	Outcome string `json:"outcome" enum:"send,draft,handoff,silent" doc:"send: it emails the reply; draft: it leaves the reply for a teammate; handoff: it hands the email to the team without sending anything; silent: it does nothing"`
	// Reason is why it stays silent, or the rule it handed off by.
	Reason        string           `json:"reason" doc:"silent: ai_off, mailbox_disabled, automatic, own_address, business_hours, contact_limit, monthly_cap, no_balance or no_answer; handoff: agent or needs_human; else empty"`
	HandoffReason string           `json:"handoff_reason" doc:"The few words the agent gave handoff_to_human"`
	Mode          string           `json:"mode" enum:"draft,send" doc:"The mailbox's ai_answers_mode"`
	MailboxOn     bool             `json:"mailbox_on" doc:"The mailbox has email answers on; the playground answers either way"`
	Bot           PlaygroundBot    `json:"bot"`
	Email         *PlaygroundEmail `json:"email"`
	Sources       []CitedSource    `json:"sources"`
	Tools         []string         `json:"tools"`
	Procedures    []ProcedureRef   `json:"procedures"`
	USD           float64          `json:"usd" doc:"What the run cost, in US dollars"`
}

// Why a playground email gets no answer, besides hd.Skip*.
const (
	silentAIOff       = "ai_off"
	silentDisabled    = "mailbox_disabled"
	silentAutomatic   = "automatic"
	silentOwnAddress  = "own_address"
	silentOpenHours   = "business_hours"
	silentNoAnswer    = "no_answer"
	playgroundBodyMax = 10000
)

// playgroundMailbox is what the dry run needs from a mailbox.
type playgroundMailbox struct {
	id                       uuid.UUID
	name, display, email     string
	fromFormat, mode, status string
	on, outside              bool
	brandID                  uuid.UUID
	brandName                string
}

// PlaygroundEmail runs the email agent on a made-up email, without sending it anything.
func (s *Service) PlaygroundEmail(ctx context.Context, p *auth.Principal, in PlaygroundEmailInput) (*PlaygroundEmailOutput, error) {
	if !s.Enabled() {
		return nil, errDisabled
	}
	wid := p.WorkspaceID
	from := strings.ToLower(strings.TrimSpace(in.FromEmail))
	if a, err := mail.ParseAddress(from); err != nil || a.Address != from {
		return nil, httpx.Validation("from_email must be an email address")
	}
	body := strings.TrimSpace(strings.ToValidUTF8(in.Body, ""))
	if body == "" || utf8.RuneCountInString(body) > playgroundBodyMax {
		return nil, httpx.Validation("body must be 1 to 10000 characters")
	}
	subject := strings.Join(strings.Fields(strings.ToValidUTF8(in.Subject, "")), " ")
	name := displayname.Clean(in.FromName, displayname.Person)
	if !s.playgroundAllowed(p) {
		return nil, httpx.E(http.StatusTooManyRequests, "rate_limited", "Too many playground runs. Try again in a minute.")
	}
	mb, err := s.playgroundMailbox(ctx, wid, in.MailboxID)
	if err != nil {
		return nil, err
	}
	bot, err := bots.ForMailbox(ctx, s.d.DB.Pool, wid, &mb.id)
	if err != nil {
		return nil, err
	}
	out := &PlaygroundEmailOutput{Outcome: "silent", Mode: mb.mode, MailboxOn: mb.on, Bot: playgroundBot(bot),
		Sources: []CitedSource{}, Tools: []string{}, Procedures: []ProcedureRef{}}
	silent := func(reason string) (*PlaygroundEmailOutput, error) {
		out.Reason = reason
		return out, nil
	}

	// The checks inbound and the job make, in their order (email_agent.go, internal/email).
	if hd.NoReplySender(from) || hd.AutoReplySubject(subject) {
		return silent(silentAutomatic)
	}
	st, err := hd.LoadSettings(ctx, s.d.DB.Pool, wid)
	if err != nil {
		return nil, err
	}
	set, err := s.draftSettings(ctx, wid, st.AI(), in.Settings)
	if err != nil {
		return nil, err
	}
	if !set.Enabled {
		return silent(silentAIOff)
	}
	if mb.status == "disabled" {
		return silent(silentDisabled)
	}
	route, err := routing.Resolve(ctx, s.d.DB.Pool, routing.Input{WorkspaceID: wid, Channel: domain.ChannelEmail, BrandID: mb.brandID,
		MailboxID: &mb.id, ReceivedAt: mb.email, FromEmail: from, Subject: subject, Body: body})
	if err != nil {
		return nil, err
	}
	if mb.outside {
		if open, err := s.hoursOpen(ctx, wid, route.TeamID); err != nil || open {
			if err != nil {
				return nil, err
			}
			return silent(silentOpenHours)
		}
	}
	if own, err := s.ownAddress(ctx, wid, from); err != nil || own {
		if err != nil {
			return nil, err
		}
		return silent(silentOwnAddress)
	}
	var contact uuid.UUID
	if err := s.d.DB.Pool.QueryRow(ctx, `SELECT id FROM contacts WHERE workspace_id = $1 AND email = $2::citext`,
		wid, from).Scan(&contact); err != nil && !db.IsNotFound(err) {
		return nil, err
	}
	if contact != uuid.Nil {
		recent, err := s.contactAgentEmails(ctx, wid, contact)
		if err != nil {
			return nil, err
		}
		if recent >= emailContactHourly {
			return silent(hd.SkipContactLimit)
		}
	}
	if capped, err := s.agentCapReached(ctx, wid, set); err != nil || capped {
		if err != nil {
			return nil, err
		}
		return silent(hd.SkipMonthlyCap)
	}
	ctx, cancel := context.WithTimeout(ctx, playgroundTimeout)
	defer cancel()
	if s.jevFor(ctx, wid) {
		human, err := s.needsHuman(ctx, wid, nil, "playground", []domain.Message{{Direction: "inbound", BodyText: body}})
		if err != nil && !skippable(err) {
			return nil, err
		}
		if human {
			out.Outcome, out.Reason = "handoff", hd.HandoffRuleNeedsHuman
			return out, nil
		}
	}

	ai := agentInput{wid: wid, brandID: &mb.brandID, feature: "playground", set: set, bot: bot, company: s.workspaceName(ctx, wid),
		thread: block("ticket_thread", nil, block("message", []string{"n", "1", "from", "customer"}, clip(untrusted(body), perMessageChars))),
		query:  clip(subject+"\n"+body, 2000), visitor: AgentVisitor{Name: name}, playground: true, email: &emailContext{subject: subject}}
	if set.WidgetModel != "" {
		ai.model = set.WidgetModel
	}
	res, err := s.runAgent(ctx, ai, agentEvents{})
	if isNoBalance(err) {
		return silent(hd.SkipNoBalance)
	}
	if err != nil {
		return nil, err
	}
	out.USD = res.USD.USD()
	out.Procedures = procedureRefs(res.Procedures)
	if res.ToolsUsed != nil {
		out.Tools = res.ToolsUsed
	}
	if res.Handoff {
		out.Outcome, out.Reason, out.HandoffReason = "handoff", res.HandoffRule, clip(strings.TrimSpace(res.HandoffReason), 300)
		return out, nil
	}
	reply, cited := finishEmail(res.Text, res.Passages)
	out.Sources = toSources(cited)
	if reply == "" {
		return silent(silentNoAnswer)
	}
	out.Outcome = mb.mode
	out.Email, err = s.playgroundRender(ctx, wid, mb, route.TeamID, bot, name, from, subject, body, reply)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// playgroundAllowed takes one of the caller's playground runs a minute.
func (s *Service) playgroundAllowed(p *auth.Principal) bool {
	key := p.WorkspaceID.String()
	if uid := p.ActorUserID(); uid != nil {
		key = uid.String()
	}
	return s.d.Limiter.Allow("ai:playground:"+key, playgroundPerMinute, time.Minute)
}

func (s *Service) workspaceName(ctx context.Context, wid uuid.UUID) string {
	var name string
	if err := s.d.DB.Pool.QueryRow(ctx, `SELECT name FROM workspaces WHERE id = $1`, wid).Scan(&name); err != nil {
		s.d.Log.Warn("workspace name", "workspace_id", wid, "err", err)
	}
	return name
}

func playgroundBot(b bots.Bot) PlaygroundBot {
	out := PlaygroundBot{Name: b.Name}
	if id := b.IDPtr(); id != nil {
		v := id.String()
		out.ID = &v
	}
	return out
}

// playgroundMailbox loads a mailbox of the workspace; another workspace's is 404.
func (s *Service) playgroundMailbox(ctx context.Context, wid uuid.UUID, raw string) (playgroundMailbox, error) {
	var m playgroundMailbox
	id, ok := ids.Parse(strings.TrimSpace(raw))
	if !ok {
		return m, httpx.NotFound("Mailbox")
	}
	err := s.d.DB.Pool.QueryRow(ctx, `SELECT m.id, m.name, COALESCE(m.display_name, ''), m.email, m.from_name_format, m.ai_answers_mode,
			m.status, m.ai_answers, m.ai_answers_outside_hours, m.brand_id, COALESCE(b.name, '')
		FROM mailboxes m LEFT JOIN brands b ON b.workspace_id = m.workspace_id AND b.id = m.brand_id
		WHERE m.workspace_id = $1 AND m.id = $2`, wid, id).
		Scan(&m.id, &m.name, &m.display, &m.email, &m.fromFormat, &m.mode, &m.status, &m.on, &m.outside, &m.brandID, &m.brandName)
	if db.IsNotFound(err) {
		return m, httpx.NotFound("Mailbox")
	}
	return m, err
}

// playgroundRender puts the reply in the mailbox's brand layout, as sending does
// (internal/email composeAndSend): the bot's From name, the signature, the footer and,
// when the layout quotes, the tester's email.
func (s *Service) playgroundRender(ctx context.Context, wid uuid.UUID, mb playgroundMailbox, team *uuid.UUID, bot bots.Bot,
	name, from, subject, body, reply string) (*PlaygroundEmail, error) {
	botName := bot.Name
	ref := templates.Ref{WorkspaceID: wid, BotName: &botName, MailboxID: &mb.id, MailboxEmail: mb.email, BrandID: &mb.brandID, TeamID: team, Sample: true}
	tc, err := templates.Load(ctx, s.d.DB.Pool, s.d.Cfg, ref)
	if err != nil {
		return nil, err
	}
	// The customer is the tester's sender, not the sample one.
	tc.Values.Text["contact.name"] = name
	tc.Values.Text["contact.first_name"], tc.Values.Text["contact.last_name"] = splitPersonName(name)
	tc.Values.Text["contact.email"] = from
	if templates.HasTags(reply) {
		reply = hd.SanitizeRich(templates.Render(hd.SanitizeRichTemplate(reply), tc.Values, templates.HTML))
	}
	design, err := templates.LoadDesign(ctx, s.d.DB.Pool, wid, tc.BrandID)
	if err != nil {
		return nil, err
	}
	parts := templates.Parts{Content: reply, ContentText: templates.TextOf(reply), Signature: tc.Signature()}
	if design.Layout.History != "none" {
		parts.History = []templates.HistoryItem{{Author: displayname.DisplayableOr(name, from), Email: from, At: time.Now(),
			HTML: "<p>" + strings.ReplaceAll(html.EscapeString(body), "\n", "<br>") + "</p>", Text: body}}
	}
	rendered := tc.RenderEmail(design, parts)
	var teamName string
	if team != nil {
		if err := s.d.DB.Pool.QueryRow(ctx, `SELECT name FROM teams WHERE workspace_id = $1 AND id = $2`, wid, *team).Scan(&teamName); err != nil && !db.IsNotFound(err) {
			return nil, err
		}
	}
	mailbox := strings.TrimSpace(mb.display)
	if mailbox == "" {
		mailbox = mb.name
	}
	format := mb.fromFormat
	if strings.TrimSpace(format) == "" {
		format = "{agent} at {mailbox}"
	}
	re := "Re: " + firstNonEmpty(subject, "Your request")
	if strings.HasPrefix(strings.ToLower(subject), "re:") {
		re = subject
	}
	return &PlaygroundEmail{FromName: fromname.Fill(format, fromname.Helpdesk, fromname.Names{Agent: displayname.Displayable(bot.Name), Team: teamName,
		Brand: mb.brandName, Mailbox: mailbox}), FromEmail: mb.email, To: from, Subject: re, HTML: rendered.HTML, Text: rendered.Text}, nil
}

// splitPersonName is a name's first word and the rest.
func splitPersonName(name string) (string, string) {
	first, last, _ := strings.Cut(strings.TrimSpace(name), " ")
	return first, strings.TrimSpace(last)
}
