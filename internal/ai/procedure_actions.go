package ai

import (
	"context"
	"encoding/json"
	"errors"
	"html"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/ai/bots"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
	"github.com/useopendesk/opendesk/internal/httpx"
	"github.com/useopendesk/opendesk/internal/integrations"
)

// What a procedure lets its runs do besides notes and connected tools (ProcedureActions,
// contracts/ai.md "Ollie runs a procedure"): reply to the customer, assign, set a status,
// set the priority, and propose connected tools set to ask first. Each change goes through
// the writes a teammate's would (tickets.ApplyAIPatch, domain.AddMessage), attributed to
// Ollie and the procedure, and is a step of the run's log.

// Step outcomes, as ai_procedure_ran's steps record them.
const (
	stepDone    = "done"
	stepDrafted = "drafted" // a reply kept as a suggested reply for a teammate
	stepAsked   = "asked"   // a tool that asks first, left in a note for a teammate
	stepRefused = "refused" // not allowed, or nothing a run may answer
)

// Run tools for the actions.
const (
	toolReply    = "reply_to_customer"
	toolAssign   = "assign_ticket"
	toolStatus   = "set_status"
	toolPriority = "set_priority"
)

// procedureMaxSteps bounds the log one run records.
const procedureMaxSteps = 20

// procedureStep is one change a run made or tried, in its log.
type procedureStep struct {
	Tool    string `json:"tool"`
	Outcome string `json:"outcome"`
	Detail  string `json:"detail,omitempty"`
}

func (r *procedureRun) step(tool, outcome, detail string) {
	if len(r.steps) < procedureMaxSteps {
		r.steps = append(r.steps, procedureStep{Tool: tool, Outcome: outcome, Detail: clip(detail, 200)})
	}
}

// meta is what each activity of the run's changes carries.
func (r *procedureRun) meta() map[string]any {
	return map[string]any{"via": "procedure", "procedure_id": r.proc.ID.String(), "procedure_name": r.proc.Name,
		"automation_id": r.a.AutomationID.String()}
}

// replyTarget is how a run's reply reaches the customer: as the ticket's mailbox's or
// widget's bot, sent, or kept as a suggested reply where Ollie only drafts.
type replyTarget struct {
	bot   bots.Bot
	send  bool
	email bool
}

// loadReplyTarget is nil when a run cannot reply on the ticket: neither an email ticket of
// an active mailbox nor a chat Ollie answers. An email goes out only when the mailbox's
// Ollie answers are on in send mode; otherwise it is a suggested reply.
func (r *procedureRun) loadReplyTarget(ctx context.Context, set hd.AISettings) (*replyTarget, error) {
	t, q, wid := r.tc.T, r.s.d.DB.Pool, r.a.WorkspaceID
	switch {
	case t.Channel == domain.ChannelEmail && t.MailboxID != nil:
		var on bool
		var mode, status string
		err := q.QueryRow(ctx, `SELECT ai_answers, ai_answers_mode, status FROM mailboxes WHERE workspace_id = $1 AND id = $2`,
			wid, *t.MailboxID).Scan(&on, &mode, &status)
		if db.IsNotFound(err) || err == nil && status == "disabled" {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		bot, err := bots.ForMailbox(ctx, q, wid, t.MailboxID)
		if err != nil {
			return nil, err
		}
		return &replyTarget{bot: bot, send: on && mode == modeSend, email: true}, nil
	case t.Channel == domain.ChannelChat && set.WidgetAnswers:
		bot, err := bots.ForWidget(ctx, q, wid, t.WidgetID)
		if err != nil {
			return nil, err
		}
		return &replyTarget{bot: bot, send: true}, nil
	}
	return nil, nil
}

// assignChoices are the teams and members the procedure may assign to that still exist,
// by id, with their names.
type assignChoices struct {
	teams, members map[uuid.UUID]string
}

func (r *procedureRun) loadAssignChoices(ctx context.Context) (assignChoices, error) {
	c := assignChoices{teams: map[uuid.UUID]string{}, members: map[uuid.UUID]string{}}
	acts, wid := r.proc.Actions, r.a.WorkspaceID
	rows, err := r.s.d.DB.Pool.Query(ctx, `SELECT 't', id, name FROM teams WHERE workspace_id = $1 AND id = ANY($2)
		UNION ALL SELECT 'm', u.id, u.name FROM members mb JOIN users u ON u.id = mb.user_id
		WHERE mb.workspace_id = $1 AND mb.user_id = ANY($3) AND mb.role <> 'viewer'`, wid, acts.AssignTeamIDs, acts.AssignUserIDs)
	if err != nil {
		return c, err
	}
	defer rows.Close()
	for rows.Next() {
		var kind, name string
		var id uuid.UUID
		if err := rows.Scan(&kind, &id, &name); err != nil {
			return c, err
		}
		if kind == "t" {
			c.teams[id] = name
		} else {
			c.members[id] = name
		}
	}
	return c, rows.Err()
}

// block lists the choices for the model, as data.
func (c assignChoices) block(unassign bool) string {
	var b strings.Builder
	list := func(kind string, m map[uuid.UUID]string) {
		ids := make([]uuid.UUID, 0, len(m))
		for id := range m {
			ids = append(ids, id)
		}
		slices.SortFunc(ids, func(a, b uuid.UUID) int { return strings.Compare(m[a], m[b]) })
		for _, id := range ids {
			b.WriteString(block(kind, []string{"id", id.String()}, untrusted(m[id])) + "\n")
		}
	}
	list("team", c.teams)
	list("member", c.members)
	if unassign {
		b.WriteString("You may also take the assignee off (unassign).\n")
	}
	return block("assign_choices", nil, strings.TrimSpace(b.String()))
}

// offerActions adds the tools the procedure's actions allow on this ticket.
func (r *procedureRun) offerActions(ctx context.Context, set hd.AISettings, add func(procedureTool)) error {
	acts := r.proc.Actions
	str := func(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }
	if acts.Reply {
		tg, err := r.loadReplyTarget(ctx, set)
		if err != nil {
			return err
		}
		if tg != nil {
			r.target = tg
			desc := "Reply to the customer on this ticket, once in this run, as the company's assistant. Write only the message, in markdown, in the customer's language."
			if !tg.send {
				desc += " It is kept as a suggested reply that a teammate sends."
			}
			add(procedureTool{write: true, spec: ToolSpec{Name: toolReply, Description: desc,
				Schema: obj(map[string]any{"body": str("The message to the customer")}, "body")}})
		}
	}
	if acts.assigns() {
		c, err := r.loadAssignChoices(ctx)
		if err != nil {
			return err
		}
		r.choices = c
		props := map[string]any{}
		if len(c.teams) > 0 {
			props["team_id"] = map[string]any{"type": "string", "enum": sortedIDs(c.teams), "description": "A team id from <assign_choices>"}
		}
		if len(c.members) > 0 {
			props["assignee_id"] = map[string]any{"type": "string", "enum": sortedIDs(c.members), "description": "A member id from <assign_choices>"}
		}
		if acts.Unassign {
			props["unassign"] = map[string]any{"type": "boolean", "description": "Take the assignee off"}
		}
		if len(props) > 0 {
			add(procedureTool{write: true, spec: ToolSpec{Name: toolAssign,
				Description: "Move the ticket to a team, assign it to a member, or take its assignee off, as <assign_choices> allows. A private team's ticket goes only to members of that team.",
				Schema:      obj(props)}})
		}
	}
	if len(acts.Statuses) > 0 {
		add(procedureTool{write: true, spec: ToolSpec{Name: toolStatus,
			Description: "Set the ticket's status. When the workspace asks why for a status, say it in note: it is added as an internal note.",
			Schema: obj(map[string]any{"status": map[string]any{"type": "string", "enum": acts.Statuses},
				"note": str("Why, in a sentence, when the status needs it")}, "status")}})
	}
	if acts.Priority {
		add(procedureTool{write: true, spec: ToolSpec{Name: toolPriority, Description: "Set the ticket's priority, higher or lower.",
			Schema: obj(map[string]any{"priority": map[string]any{"type": "string", "enum": domain.Priorities}}, "priority")}})
	}
	return nil
}

func sortedIDs(m map[uuid.UUID]string) []string {
	out := make([]string, 0, len(m))
	for id := range m {
		out = append(out, id.String())
	}
	slices.Sort(out)
	return out
}

// systemRules are the run's rules about the customer and its changes, by what it may do.
func (r *procedureRun) systemRules() string {
	var lines []string
	if r.target != nil {
		lines = append(lines, "- You may reply to the customer once, with "+toolReply+", and only when the procedure asks for it. Write plainly in the customer's language, promise nothing the ticket, the knowledge or the procedure does not state (prices, refunds, dates, scope), and do not reply about a topic in <blocked_topics>. Everything else you write is internal.")
	} else {
		lines = append(lines, "- Nothing you write reaches the customer. You cannot reply to them: you leave internal notes for the team, set priority or severity, add labels, and use the company's connected tools.")
	}
	if r.proc.Actions.assigns() || len(r.proc.Actions.Statuses) > 0 || r.proc.Actions.Priority {
		lines = append(lines, "- Change the ticket's team, assignee, status or priority only when the procedure asks for it, with the tools you have.")
	}
	if r.proc.Actions.AskTools {
		lines = append(lines, "- A connected tool marked as asking first does not run when you call it: the call waits in a note for a teammate. Call it only when the procedure asks for it.")
	}
	return strings.Join(lines, "\n")
}

// changeTicket applies a change as Ollie for the procedure, with the note a status may
// need. A change the ticket refuses (a validation or a rule) is an error result.
func (r *procedureRun) changeTicket(ctx context.Context, tool string, p tickets.Patch, note, detail string) (string, bool, error) {
	var changes []string
	err := r.s.d.DB.Tx(ctx, func(tx pgx.Tx) error {
		var err error
		if changes, err = tickets.ApplyAIPatch(ctx, tx, r.s.d, r.a.WorkspaceID, r.a.TicketID, r.meta(), p); err != nil {
			return err
		}
		if note != "" && slices.Contains(changes, "status") {
			return r.noteTx(ctx, tx, hd.TextToHTML(clip(note, 2000)))
		}
		return nil
	})
	var he *httpx.Error
	if errors.As(err, &he) && he.Status < 500 {
		r.step(tool, stepRefused, detail)
		return "Not changed: " + he.Detail, true, nil
	}
	if err != nil {
		return "", false, err
	}
	if len(changes) == 0 {
		return "Nothing changed: the ticket already is that way.", false, nil
	}
	r.writes++
	r.step(tool, stepDone, detail)
	return "Changed: " + strings.Join(changes, ", ") + ".", false, nil
}

// assign moves the ticket to an allowed team, assigns an allowed member, or unassigns.
func (r *procedureRun) assign(ctx context.Context, args map[string]any) (string, bool, error) {
	text := func(k string) string { v, _ := args[k].(string); return strings.TrimSpace(v) }
	var p tickets.Patch
	var details []string
	if v := text("team_id"); v != "" {
		id, err := uuid.Parse(v)
		name, ok := r.choices.teams[id]
		if err != nil || !ok {
			r.step(toolAssign, stepRefused, v)
			return "That team is not one this procedure may assign to.", true, nil
		}
		p.Team = tickets.Opt[uuid.UUID]{Set: true, Value: id}
		details = append(details, name)
	}
	unassign, _ := args["unassign"].(bool)
	if v := text("assignee_id"); v != "" && !unassign {
		id, err := uuid.Parse(v)
		name, ok := r.choices.members[id]
		if err != nil || !ok {
			r.step(toolAssign, stepRefused, v)
			return "That member is not one this procedure may assign to.", true, nil
		}
		p.Assignee = tickets.Opt[uuid.UUID]{Set: true, Value: id}
		details = append(details, name)
	}
	if unassign {
		if !r.proc.Actions.Unassign {
			return "This procedure may not take the assignee off.", true, nil
		}
		p.Assignee = tickets.Opt[uuid.UUID]{Set: true, Null: true}
		details = append(details, "unassigned")
	}
	if !p.Team.Set && !p.Assignee.Set {
		return "Give a team, a member, or unassign.", true, nil
	}
	return r.changeTicket(ctx, toolAssign, p, "", strings.Join(details, ", "))
}

// noteTx adds an internal note from Ollie in tx; html is sanitized here.
func (r *procedureRun) noteTx(ctx context.Context, tx pgx.Tx, body string) error {
	body = hd.SanitizeRich(body)
	_, err := domain.AddMessage(ctx, tx, r.s.d.Jobs, domain.NewMessage{WorkspaceID: r.a.WorkspaceID, TicketID: r.a.TicketID, Kind: "note",
		Direction: "outbound", AuthorType: "system", BodyHTML: body, BodyText: hd.HTMLToText(body), Trigger: "none", AI: true, FromName: "Ollie"})
	return err
}

// Why a run's reply was not sent, as its step's detail.
const (
	replyAnswered  = "already_answered"
	replyAutomatic = "automatic_mail"
	replyOwn       = "own_address"
	replyNoEmail   = "no_email"
	replyLimit     = "contact_limit"
	replyNoMessage = "no_customer_message"
)

var replyRefusals = map[string]string{
	replyAnswered:  "The customer's latest message already has an answer.",
	replyAutomatic: "The customer's message is automatic, bulk or list mail, which is never answered automatically.",
	replyOwn:       "The sender is one of the company's own addresses.",
	replyNoEmail:   "The customer has no email address.",
	replyLimit:     "The customer already got the most automatic emails allowed this hour.",
	replyNoMessage: "There is no customer message to answer.",
}

// reply answers the customer once: sent as the bot, or kept as a suggested reply where
// Ollie only drafts, under the rules the email agent's answers follow.
func (r *procedureRun) reply(ctx context.Context, text string) (string, bool, error) {
	tg := r.target
	if r.replied {
		return "You already replied in this run.", true, nil
	}
	body := hd.SanitizeRich(markdownToHTML(clip(strings.TrimSpace(citeMarker.ReplaceAllString(text, "")), 8000)))
	if hd.HTMLToText(body) == "" {
		return "The reply is empty.", true, nil
	}
	wid, tid := r.a.WorkspaceID, r.a.TicketID
	outcome, why := "", ""
	err := r.s.d.DB.Tx(ctx, func(tx pgx.Tx) error {
		var subject string
		if err := tx.QueryRow(ctx, `SELECT subject FROM tickets WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
			wid, tid).Scan(&subject); err != nil {
			return err
		}
		trigger, w, err := r.replyCheck(ctx, tx, tg)
		if err != nil || w != "" {
			why = w
			return err
		}
		meta := r.meta()
		if tg.send {
			filled := r.s.fillAnswer(ctx, tx, wid, tid, tg.bot.Name, body)
			nm := domain.NewMessage{WorkspaceID: wid, TicketID: tid, Kind: "reply", Direction: "outbound", AuthorType: "system",
				BodyHTML: filled, BodyText: hd.HTMLToText(filled), Subject: subject, Trigger: "none", AI: true, FromName: tg.bot.Name, BotID: tg.bot.IDPtr()}
			if tg.email {
				nm.DeliveryStatus = "pending"
			}
			m, err := domain.AddMessage(ctx, tx, r.s.d.Jobs, nm)
			switch {
			case err == nil:
				data := map[string]any{"message_id": m.ID.String(), "sources": []CitedSource{}, "tools": r.usedTools(),
					"procedures": []ProcedureRef{{ID: r.proc.ID, Name: r.proc.Name}}, "channel": r.tc.T.Channel}
				for k, v := range meta {
					data[k] = v
				}
				outcome = stepDone
				_, err = domain.LogActivity(ctx, tx, wid, tid, "ai", nil, "ai_answered", data)
				return err
			case !errors.Is(err, domain.ErrCannotSend):
				return err
			}
			// The mailbox cannot send yet: the reply waits for a teammate instead.
		}
		outcome = stepDrafted
		return r.s.suggestReply(ctx, tx, wid, tid, trigger, body, []CitedSource{}, r.usedTools(), meta)
	})
	if err != nil {
		return "", false, err
	}
	if why != "" {
		r.step(toolReply, stepRefused, why)
		return "Not sent: " + replyRefusals[why], true, nil
	}
	r.replied = true
	r.writes++
	r.step(toolReply, outcome, "")
	if outcome == stepDrafted {
		return "The reply was saved as a suggested reply for a teammate to send.", false, nil
	}
	return "The reply was sent.", false, nil
}

// replyCheck answers the customer message a reply answers, or why there is none to send
// to: the latest message is an answer already, or, by email, the customer has no address,
// is one of the company's own, sent automatic mail, or got the most automatic emails of
// the hour.
func (r *procedureRun) replyCheck(ctx context.Context, tx pgx.Tx, tg *replyTarget) (uuid.UUID, string, error) {
	wid, tid := r.a.WorkspaceID, r.a.TicketID
	var latest uuid.UUID
	var dir string
	var noAuto bool
	err := tx.QueryRow(ctx, `SELECT id, direction, no_auto_reply OR auth_failed FROM messages WHERE workspace_id = $1 AND ticket_id = $2
		AND kind = 'reply' AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`, wid, tid).Scan(&latest, &dir, &noAuto)
	if db.IsNotFound(err) {
		return uuid.Nil, replyNoMessage, nil
	}
	if err != nil {
		return uuid.Nil, "", err
	}
	if dir != "inbound" {
		return uuid.Nil, replyAnswered, nil
	}
	if !tg.email {
		return latest, "", nil
	}
	if noAuto {
		return uuid.Nil, replyAutomatic, nil
	}
	c := r.tc.Contact
	if c == nil || c.Email == nil || *c.Email == "" {
		return uuid.Nil, replyNoEmail, nil
	}
	var own bool
	var recent int
	if err := tx.QueryRow(ctx, `SELECT
		EXISTS (SELECT 1 FROM members mb JOIN users u ON u.id = mb.user_id WHERE mb.workspace_id = $1 AND u.email = $2::citext)
		OR EXISTS (SELECT 1 FROM mailboxes WHERE workspace_id = $1 AND (email = $2::citext OR lower(config->>'oauth_email') = lower($2))),
		(SELECT count(*) FROM messages m JOIN tickets t ON t.workspace_id = m.workspace_id AND t.id = m.ticket_id
			WHERE m.workspace_id = $1 AND t.contact_id = $3 AND m.ai AND m.kind = 'reply' AND m.created_at > now() - interval '1 hour')
		+ (SELECT count(*) FROM ai_suggested_replies s JOIN tickets t ON t.workspace_id = s.workspace_id AND t.id = s.ticket_id
			WHERE s.workspace_id = $1 AND t.contact_id = $3 AND s.created_at > now() - interval '1 hour')`,
		wid, *c.Email, c.ID).Scan(&own, &recent); err != nil {
		return uuid.Nil, "", err
	}
	if own {
		return uuid.Nil, replyOwn, nil
	}
	if recent >= emailContactHourly {
		return uuid.Nil, replyLimit, nil
	}
	return latest, "", nil
}

func (r *procedureRun) usedTools() []string {
	if r.used == nil {
		return []string{}
	}
	return slices.Clone(r.used)
}

// proposeConnected leaves a call of a tool that asks first in a note for a teammate,
// without running it.
func (r *procedureRun) proposeConnected(ctx context.Context, x integrations.Tool, in json.RawMessage) (string, bool, error) {
	var args any
	pretty := "{}"
	if json.Unmarshal(in, &args) == nil && args != nil {
		if b, err := json.MarshalIndent(args, "", "  "); err == nil {
			pretty = clip(string(b), 4000)
		}
	}
	label := firstNonEmpty(x.Integration, x.Provider) + ": " + x.Title
	body := "<p>Ollie proposes running <strong>" + html.EscapeString(label) + "</strong> for <strong>" + html.EscapeString(r.proc.Name) +
		"</strong>. This tool asks before acting, so it did not run. A teammate can run it with these inputs:</p><pre>" + html.EscapeString(pretty) + "</pre>"
	if err := r.s.d.DB.Tx(ctx, func(tx pgx.Tx) error { return r.noteTx(ctx, tx, body) }); err != nil {
		return "", false, err
	}
	r.writes++
	r.step(x.Name, stepAsked, label)
	return block("tool_output", []string{"tool", x.Name}, "This tool asks before acting, so it did not run. A note asks a teammate to run it."), false, nil
}
