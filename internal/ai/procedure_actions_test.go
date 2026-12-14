package ai

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/jobs"
)

// runOnce runs the procedure once on the ticket for a fresh automation.
func (e *env) runOnce(p Procedure, tid uuid.UUID) {
	e.T.Helper()
	if err := e.S.RunProcedure(e.Ctx, jobs.AIProcedureRunArgs{WorkspaceID: e.WS.ID, TicketID: tid, AutomationID: ids.New(), ProcedureID: p.ID}); err != nil {
		e.T.Fatal(err)
	}
}

// steps are the log of the ticket's latest run.
func (e *env) steps(tid uuid.UUID) []procedureStep {
	e.T.Helper()
	ran := e.procedureRan(tid)
	if len(ran) == 0 {
		e.T.Fatal("no run recorded")
	}
	raw, _ := json.Marshal(ran[len(ran)-1]["steps"])
	var out []procedureStep
	if err := json.Unmarshal(raw, &out); err != nil {
		e.T.Fatal(err)
	}
	return out
}

func stepsText(steps []procedureStep) string {
	var parts []string
	for _, s := range steps {
		parts = append(parts, s.Tool+":"+s.Outcome)
	}
	return strings.Join(parts, ",")
}

func TestProcedureRunReplySends(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	mb := e.emailMailbox("send")
	tid, _ := e.emailTicket(mb, "jane@customer.test", "Export broken", "The CSV export fails every time")
	e.Jobs(jobs.TicketTriggerArgs{}.Kind(), e.WS.ID)
	quiet := e.createProcedure(map[string]any{"name": "Notes only", "when": "Always", "instructions": "Note it."})
	p := e.createProcedure(map[string]any{"name": "Acknowledge", "when": "A request for work", "instructions": "Tell the customer what you understood.",
		"actions": map[string]any{"reply": true}})
	if !p.Actions.Reply || quiet.Actions.Reply || quiet.Actions.Statuses == nil {
		t.Fatalf("actions %+v %+v", p.Actions, quiet.Actions)
	}

	// Without the action, a run cannot reply and is told so.
	e.F.queue("procedure", "Nothing to do.")
	e.runOnce(quiet, tid)
	req := e.procedureRequests()[0]
	if containsStr(toolNames(req), toolReply) || !strings.Contains(systemText(req), "Nothing you write reaches the customer") {
		t.Fatalf("a procedure without reply offers it: %v", toolNames(req))
	}

	e.F.queue("procedure",
		`@tool reply_to_customer {"body":"Thanks, we see the **CSV export** fails. The team is on it."}`,
		`@tool reply_to_customer {"body":"A second one"}`,
		"Acknowledged the request.")
	e.runOnce(p, tid)
	req = e.procedureRequests()[1]
	if !containsStr(toolNames(req), toolReply) || strings.Contains(systemText(req), "Nothing you write reaches the customer") {
		t.Fatalf("reply not offered: %v", toolNames(req))
	}
	// One reply, as the mailbox's bot, marked as Ollie's, never twice in a run.
	var body, from string
	var ai bool
	e.Scalar(`SELECT body_html FROM messages WHERE ticket_id = $1 AND kind = 'reply' AND direction = 'outbound'`, &body, tid)
	_ = e.D.DB.Pool.QueryRow(e.Ctx, `SELECT from_name, ai FROM messages WHERE ticket_id = $1 AND kind = 'reply' AND direction = 'outbound'`, tid).Scan(&from, &ai)
	if !strings.Contains(body, "<strong>CSV export</strong>") || from != "Ollie" || !ai {
		t.Fatalf("reply %q from %q ai %v", body, from, ai)
	}
	var data map[string]any
	e.Scalar(`SELECT data FROM activities WHERE ticket_id = $1 AND type = 'ai_answered' AND actor_type = 'ai'`, &data, tid)
	if data["via"] != "procedure" || data["procedure_id"] != p.ID.String() || data["procedure_name"] != "Acknowledge" || data["channel"] != "email" {
		t.Fatalf("activity %v", data)
	}
	if got := stepsText(e.steps(tid)); got != "reply_to_customer:done" {
		t.Fatalf("steps %s", got)
	}

	// The customer's latest message has its answer: another run does not reply again.
	e.F.queue("procedure", `@tool reply_to_customer {"body":"Again"}`, "Done.")
	e.runOnce(p, tid)
	if n := e.count(`SELECT count(*) FROM messages WHERE ticket_id = $1 AND kind = 'reply' AND direction = 'outbound'`, tid); n != 1 {
		t.Fatalf("replies %d", n)
	}
	if s := e.steps(tid); len(s) != 1 || s[0].Outcome != stepRefused || s[0].Detail != replyAnswered {
		t.Fatalf("steps %+v", s)
	}

	// Automatic mail is never answered.
	mid := e.customerReply(tid, "Out of office")
	e.Exec(`UPDATE messages SET no_auto_reply = true WHERE id = $1`, mid)
	e.F.queue("procedure", `@tool reply_to_customer {"body":"Hi"}`, "Done.")
	e.runOnce(p, tid)
	if s := e.steps(tid); len(s) != 1 || s[0].Detail != replyAutomatic {
		t.Fatalf("steps %+v", s)
	}
}

func TestProcedureRunReplyDrafts(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	p := e.createProcedure(map[string]any{"name": "Acknowledge", "when": "A request for work", "instructions": "Reply.",
		"actions": map[string]any{"reply": true}})
	// Ollie only drafts on this mailbox (draft mode), and on one whose Ollie answers are off.
	for _, mode := range []string{"draft", ""} {
		mb := e.emailMailbox(mode)
		tid, mid := e.emailTicket(mb, "sam-"+mode+"@customer.test", "Need a quote", "Can you quote 40 seats?")
		e.Jobs(jobs.TicketTriggerArgs{}.Kind(), e.WS.ID)
		e.F.queue("procedure", `@tool reply_to_customer {"body":"Thanks, we got your request for 40 seats."}`, "Drafted.")
		e.runOnce(p, tid)
		req := e.procedureRequests()
		if tools := toolNames(req[len(req)-1]); !containsStr(tools, toolReply) {
			t.Fatalf("mode %q tools %v", mode, tools)
		}
		if n := e.count(`SELECT count(*) FROM messages WHERE ticket_id = $1 AND kind = 'reply' AND direction = 'outbound'`, tid); n != 0 {
			t.Fatalf("mode %q sent %d", mode, n)
		}
		var answers uuid.UUID
		var body string
		if err := e.D.DB.Pool.QueryRow(e.Ctx, `SELECT message_id, body_html FROM ai_suggested_replies WHERE ticket_id = $1 AND status = 'pending'`, tid).
			Scan(&answers, &body); err != nil {
			t.Fatalf("mode %q suggestion: %v", mode, err)
		}
		if answers != mid || !strings.Contains(body, "40 seats") {
			t.Fatalf("mode %q suggestion %s %s", mode, answers, body)
		}
		var data map[string]any
		e.Scalar(`SELECT data FROM activities WHERE ticket_id = $1 AND type = 'ai_suggested_reply'`, &data, tid)
		if data["procedure_id"] != p.ID.String() {
			t.Fatalf("activity %v", data)
		}
		if got := stepsText(e.steps(tid)); got != "reply_to_customer:drafted" {
			t.Fatalf("mode %q steps %s", mode, got)
		}
	}
}

func TestProcedureRunChangesTicket(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	team, private := ids.New(), ids.New()
	e.Exec(`INSERT INTO teams (id, workspace_id, name) VALUES ($1, $2, 'Billing'), ($3, $2, 'Security')`, team, e.WS.ID, private)
	e.Exec(`UPDATE teams SET private = true WHERE id = $1`, private)
	e.Exec(`INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)`, team, e.WS.Agent.ID)

	// Only teams and members of the workspace who work tickets, and ticket statuses.
	other := e.NewWorkspace()
	var foreign uuid.UUID
	e.Scalar(`INSERT INTO teams (workspace_id, name) VALUES ($1, 'Theirs') RETURNING id`, &foreign, other.ID)
	base := map[string]any{"name": "Route", "when": "Billing questions", "instructions": "Route it."}
	with := func(actions map[string]any) map[string]any {
		out := map[string]any{"actions": actions}
		for k, v := range base {
			out[k] = v
		}
		return out
	}
	e.Do("POST", "/v1/ai/procedures", e.admin(), with(map[string]any{"assign_team_ids": []string{foreign.String()}})).Want(t, 422)
	e.Do("POST", "/v1/ai/procedures", e.admin(), with(map[string]any{"assign_user_ids": []string{e.WS.Viewer.ID.String()}})).Want(t, 422)
	e.Do("POST", "/v1/ai/procedures", e.admin(), with(map[string]any{"statuses": []string{"archived"}})).Want(t, 422)
	p := e.createProcedure(with(map[string]any{"assign_team_ids": []string{team.String(), private.String()}, "assign_user_ids": []string{e.WS.Agent.ID.String()},
		"statuses": []string{"solved", "pending", "pending"}, "priority": true}))
	if strings.Join(p.Actions.Statuses, ",") != "pending,solved" || len(p.Actions.AssignTeamIDs) != 2 {
		t.Fatalf("actions %+v", p.Actions)
	}

	tk := e.ticket("Invoice twice", "I was charged twice")
	e.Jobs(jobs.TicketTriggerArgs{}.Kind(), e.WS.ID)
	e.F.queue("procedure",
		`@tool assign_ticket {"team_id":"`+team.String()+`","assignee_id":"`+e.WS.Agent.ID.String()+`"}`,
		`@tool set_status {"status":"pending"}`+"\n"+`@tool set_priority {"priority":"low"}`,
		`@tool set_status {"status":"closed"}`+"\n"+`@tool assign_ticket {"assignee_id":"`+e.WS.Admin.ID.String()+`"}`,
		"Routed to Billing.")
	e.runOnce(p, tk.ID)

	req := e.procedureRequests()[0]
	for _, want := range []string{toolAssign, toolStatus, toolPriority} {
		if !containsStr(toolNames(req), want) {
			t.Fatalf("tools %v lack %s", toolNames(req), want)
		}
	}
	if user := userText(req); !strings.Contains(user, "<assign_choices>") || !strings.Contains(user, "Billing") {
		t.Fatalf("choices %s", user)
	}
	got := e.loadTicket(tk.ID)
	if got.TeamID == nil || *got.TeamID != team || got.Assignee == nil || got.Assignee.ID != e.WS.Agent.ID || got.Status != "pending" || got.Priority != "low" {
		t.Fatalf("ticket team %v assignee %v status %s priority %s", got.TeamID, got.Assignee, got.Status, got.Priority)
	}
	// Each change is on the timeline as Ollie's, for the procedure.
	rows, err := e.D.DB.Pool.Query(e.Ctx, `SELECT type, data FROM activities WHERE ticket_id = $1 AND actor_type = 'ai' AND data->>'via' = 'procedure' ORDER BY created_at, id`, tk.ID)
	if err != nil {
		t.Fatal(err)
	}
	type act struct {
		Type string
		Data map[string]any
	}
	acts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[act])
	if err != nil {
		t.Fatal(err)
	}
	var types []string
	for _, a := range acts {
		types = append(types, a.Type)
		if a.Data["procedure_id"] != p.ID.String() || a.Data["procedure_name"] != "Route" {
			t.Fatalf("activity %v", a)
		}
		if a.Type == "team_changed" && a.Data["via"] != "procedure" {
			t.Fatalf("team activity %v", a.Data)
		}
	}
	if strings.Join(types, ",") != "assigned,team_changed,status_changed,priority_changed" {
		t.Fatalf("activities %v", types)
	}
	var routed string
	e.Scalar(`SELECT routed->>'via' FROM tickets WHERE id = $1`, &routed, tk.ID)
	if routed != "automation" {
		t.Fatalf("routed %q", routed)
	}
	// The same follow-ups as a teammate's change: ticket_updated runs the automations, the
	// new assignee hears of it, and clients get ticket.updated.
	if n := len(e.Jobs(jobs.TicketTriggerArgs{}.Kind(), e.WS.ID)); n != 3 {
		t.Fatalf("ticket_updated triggers %d", n)
	}
	if n := e.count(`SELECT count(*) FROM notifications WHERE user_id = $1 AND ticket_id = $2`, e.WS.Agent.ID, tk.ID); n != 1 {
		t.Fatalf("notifications %d", n)
	}
	if n := e.count(`SELECT count(*) FROM events WHERE workspace_id = $1 AND type = 'ticket.updated' AND data->'ticket'->>'id' = $2`, e.WS.ID, tk.ID.String()); n < 3 {
		t.Fatalf("ticket.updated events %d", n)
	}
	steps := stepsText(e.steps(tk.ID))
	if steps != "assign_ticket:done,set_status:done,set_priority:done,set_status:refused,assign_ticket:refused" {
		t.Fatalf("steps %s", steps)
	}
	if ran := e.procedureRan(tk.ID); ran[0]["writes"] != float64(3) || ran[0]["outcome"] != "done" {
		t.Fatalf("run %v", ran[0])
	}

	// Into a private team its assignee is not on, as a teammate's move: the assignee comes
	// off and clients outside the team drop the ticket.
	e.F.queue("procedure", `@tool assign_ticket {"team_id":"`+private.String()+`"}`, "Moved.")
	e.runOnce(p, tk.ID)
	if got := e.loadTicket(tk.ID); got.TeamID == nil || *got.TeamID != private || got.Assignee != nil {
		t.Fatalf("private move team %v assignee %v", got.TeamID, got.Assignee)
	}
	if n := e.count(`SELECT count(*) FROM events WHERE workspace_id = $1 AND type = 'ticket.hidden' AND data->>'ticket_id' = $2`, e.WS.ID, tk.ID.String()); n != 1 {
		t.Fatalf("ticket.hidden %d", n)
	}

	// A status that needs a note takes the run's note.
	e.Exec(`UPDATE workspaces SET settings = settings || '{"note_required_statuses": ["solved"]}' WHERE id = $1`, e.WS.ID)
	e.F.queue("procedure", `@tool set_status {"status":"solved"}`, `@tool set_status {"status":"solved","note":"Refund issued."}`, "Solved.")
	e.runOnce(p, tk.ID)
	if e.loadTicket(tk.ID).Status != "solved" {
		t.Fatal("not solved")
	}
	var note string
	e.Scalar(`SELECT body_text FROM messages WHERE ticket_id = $1 AND kind = 'note' AND ai ORDER BY created_at DESC LIMIT 1`, &note, tk.ID)
	if note != "Refund issued." {
		t.Fatalf("note %q", note)
	}
	if steps := stepsText(e.steps(tk.ID)); steps != "set_status:refused,set_status:done" {
		t.Fatalf("steps %s", steps)
	}
}

func TestProcedureRunToolThatAsksFirst(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	f := e.linear()
	p := e.createProcedure(map[string]any{"name": "Clean up", "when": "Duplicates", "instructions": "Delete the duplicate issue.",
		"actions": map[string]any{"ask_tools": true}})
	tk := e.ticket("Duplicate", "Same as ACM-6")
	e.Jobs(jobs.TicketTriggerArgs{}.Kind(), e.WS.ID)
	e.F.queue("procedure", `@tool linear__delete_issue {"title":"ACM-7 <b>dup</b>"}`, "Asked a teammate to delete it.")
	e.runOnce(p, tk.ID)

	req := e.procedureRequests()[0]
	if !containsStr(toolNames(req), "linear__delete_issue") || !strings.Contains(systemText(req), "asking first does not run") {
		t.Fatalf("tools %v", toolNames(req))
	}
	// It did not run: a note asks a teammate, with the inputs, escaped.
	f.mu.Lock()
	if len(f.calls) != 0 {
		t.Fatalf("ran %v", f.calls)
	}
	f.mu.Unlock()
	var note string
	e.Scalar(`SELECT body_html FROM messages WHERE ticket_id = $1 AND kind = 'note' AND ai`, &note, tk.ID)
	if !strings.Contains(note, "asks before acting") || !strings.Contains(note, "Linear: delete_issue") || strings.Contains(note, "<b>dup</b>") {
		t.Fatalf("note %s", note)
	}
	if got := stepsText(e.steps(tk.ID)); got != "linear__delete_issue:asked" {
		t.Fatalf("steps %s", got)
	}
}
