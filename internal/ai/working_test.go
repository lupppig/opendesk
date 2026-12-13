package ai

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/ai/bots"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/jobs"
)

// activityEvent is one ai_activity.* event as stored in the outbox.
type activityEvent struct {
	Type   string
	Topics []string
	Data   map[string]any
}

func (e *env) activityEvents(tid uuid.UUID) []activityEvent {
	e.T.Helper()
	rows, err := e.D.DB.Pool.Query(e.Ctx, `SELECT type, topics, data FROM events
		WHERE workspace_id = $1 AND type LIKE 'ai_activity.%' AND data->>'ticket_id' = $2 ORDER BY seq`, e.WS.ID, tid.String())
	if err != nil {
		e.T.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (activityEvent, error) {
		var x activityEvent
		return x, r.Scan(&x.Type, &x.Topics, &x.Data)
	})
	if err != nil {
		e.T.Fatal(err)
	}
	return out
}

func (e *env) ticketActivity(tid uuid.UUID) *domain.AIActivity {
	e.T.Helper()
	var t domain.Ticket
	e.Do("GET", "/v1/tickets/"+tid.String(), e.viewer(), nil).Want(e.T, 200).JSON(e.T, &t)
	return t.AIActivity
}

func activityOf(ev activityEvent) domain.AIActivity {
	var a domain.AIActivity
	raw, _ := json.Marshal(ev.Data["ai_activity"])
	_ = json.Unmarshal(raw, &a)
	return a
}

func TestAIActivityMarker(t *testing.T) {
	e := newEnv(t, opts{})
	tk := e.ticket("Login loops", "I can't sign in")

	// Start: stored on the ticket and announced with the ticket's id.
	finish := e.S.startWork(e.Ctx, e.WS.ID, tk.ID, workProcedure, "Linear issues", nil)
	evs := e.activityEvents(tk.ID)
	if len(evs) != 1 || evs[0].Type != "ai_activity.started" {
		t.Fatalf("events %+v", evs)
	}
	started := activityOf(evs[0])
	if started.Kind != workProcedure || started.Label != "Linear issues" || started.Bot != nil || started.RunID == uuid.Nil {
		t.Fatalf("started %+v", started)
	}
	if a := e.ticketActivity(tk.ID); a == nil || a.RunID != started.RunID || a.Kind != workProcedure {
		t.Fatalf("ticket ai_activity %+v", a)
	}

	// End: cleared and announced with the outcome.
	finish(false)
	evs = e.activityEvents(tk.ID)
	if len(evs) != 2 || evs[1].Type != "ai_activity.finished" || evs[1].Data["outcome"] != "done" ||
		evs[1].Data["run_id"] != started.RunID.String() || evs[1].Data["kind"] != workProcedure {
		t.Fatalf("finished %+v", evs)
	}
	if a := e.ticketActivity(tk.ID); a != nil {
		t.Fatalf("still working %+v", a)
	}

	// A failed run ends with the failed outcome.
	e.S.startWork(e.Ctx, e.WS.ID, tk.ID, workSummary, "", nil)(true)
	evs = e.activityEvents(tk.ID)
	if last := evs[len(evs)-1]; last.Type != "ai_activity.finished" || last.Data["outcome"] != "failed" {
		t.Fatalf("failed run %+v", last)
	}

	// An older run's end leaves a newer run's marker.
	older := e.S.startWork(e.Ctx, e.WS.ID, tk.ID, workTriage, "", nil)
	newer := e.S.startWork(e.Ctx, e.WS.ID, tk.ID, workSummary, "", nil)
	older(false)
	if a := e.ticketActivity(tk.ID); a == nil || a.Kind != workSummary {
		t.Fatalf("newer run lost %+v", a)
	}
	newer(false)

	// A marker left by a run that died expires on its own.
	e.S.startWork(e.Ctx, e.WS.ID, tk.ID, workReply, "", nil)
	e.Exec(`UPDATE tickets SET ai_activity = jsonb_set(ai_activity, '{started_at}', to_jsonb(now() - interval '7 minutes')) WHERE id = $1`, tk.ID)
	if a := e.ticketActivity(tk.ID); a != nil {
		t.Fatalf("stale marker shown %+v", a)
	}

	// A private team's ticket: the events go to that team alone.
	team := ids.New()
	e.Exec(`INSERT INTO teams (id, workspace_id, name, private) VALUES ($1, $2, 'Security', true)`, team, e.WS.ID)
	hidden := e.ticket("Vulnerability report", "Found an XSS")
	e.Exec(`UPDATE tickets SET team_id = $2 WHERE id = $1`, hidden.ID, team)
	e.S.startWork(e.Ctx, e.WS.ID, hidden.ID, workTriage, "", nil)(false)
	evs = e.activityEvents(hidden.ID)
	if len(evs) != 2 {
		t.Fatalf("private events %+v", evs)
	}
	for _, ev := range evs {
		if len(ev.Topics) != 1 || ev.Topics[0] != "team:"+e.WS.ID.String()+":"+team.String() {
			t.Fatalf("%s topics %v", ev.Type, ev.Topics)
		}
	}
}

func TestAIActivityEmailAnswer(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	mb := e.emailMailbox("draft")
	pip := ids.New()
	look, _ := json.Marshal(bots.OllieLook)
	e.Exec(`INSERT INTO bots (id, workspace_id, name, look, position) VALUES ($1, $2, 'Pip', $3, 1)`, pip, e.WS.ID, look)
	e.Exec(`UPDATE mailboxes SET bot_id = $2 WHERE id = $1`, mb, pip)

	// An answer: started as the mailbox's bot before the suggestion, finished after it.
	tid, mid := e.emailTicket(mb, customerEmail(), "Password", "How do I reset my password?")
	e.emailAnswer(tid, mid)
	evs := e.activityEvents(tid)
	if len(evs) != 2 || evs[0].Type != "ai_activity.started" || evs[1].Type != "ai_activity.finished" || evs[1].Data["outcome"] != "done" {
		t.Fatalf("events %+v", evs)
	}
	a := activityOf(evs[0])
	if a.Kind != workReply || a.Bot == nil || a.Bot.ID != pip || a.Bot.Name != "Pip" {
		t.Fatalf("started %+v", a)
	}
	var before, after int64
	e.Scalar(`SELECT seq FROM events WHERE workspace_id = $1 AND type = 'ai_activity.started' AND data->>'ticket_id' = $2`, &before, e.WS.ID, tid.String())
	e.Scalar(`SELECT seq FROM events WHERE workspace_id = $1 AND type = 'ai_suggested_reply.created' AND data->>'ticket_id' = $2`, &after, e.WS.ID, tid.String())
	if after < before {
		t.Fatal("suggestion before the start")
	}
	if e.loadTicket(tid).AIActivity != nil {
		t.Fatal("marker left on")
	}

	// The model failing: the run ends as failed and the marker goes.
	tid, mid = e.emailTicket(mb, customerEmail(), "Billing", "Why was I charged twice?")
	e.F.fail(500, 500, 500, 500, 500, 500)
	if err := e.S.EmailAnswer(e.Ctx, jobs.AIEmailAnswerArgs{WorkspaceID: e.WS.ID, TicketID: tid, MessageID: mid}); err == nil {
		t.Fatal("answered with the model failing")
	}
	evs = e.activityEvents(tid)
	if len(evs) != 2 || evs[1].Type != "ai_activity.finished" || evs[1].Data["outcome"] != "failed" {
		t.Fatalf("failed events %+v", evs)
	}
	if e.loadTicket(tid).AIActivity != nil {
		t.Fatal("marker left on after a failure")
	}

	// A mailbox without email answers runs nothing and shows nothing.
	off := e.emailMailbox("")
	tid, mid = e.emailTicket(off, customerEmail(), "Hello", "Hi there")
	e.emailAnswer(tid, mid)
	if evs := e.activityEvents(tid); len(evs) != 0 {
		t.Fatalf("events with answers off %+v", evs)
	}
}
