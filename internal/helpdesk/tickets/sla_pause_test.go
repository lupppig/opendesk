package tickets_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
	"github.com/useopendesk/opendesk/internal/jobs"
)

// slaTicket is a ticket under a single any-priority policy (1 h first response, 8 h
// resolution) that pauses while waiting when pause is set.
func slaTicket(t *testing.T, pause bool) (*hdtest.Env, hdtest.WS, uuid.UUID, uuid.UUID) {
	t.Helper()
	e, ws := newEnv(t)
	e.Exec(`UPDATE sla_policies SET enabled = false WHERE workspace_id = $1`, ws.ID)
	policy := addSLA(t, e, ws, nil, 60, 480, 0, true)
	e.Exec(`UPDATE sla_policies SET pause_while_waiting = $2 WHERE id = $1`, policy, pause)
	tk := createTicket(t, e, ws, map[string]any{"kind": "note"})
	runTriggers(t, e, ws.ID)
	if got := getTicket(t, e, ws, tk.ID); got.SLA == nil || got.SLA.PolicyID != policy {
		t.Fatalf("sla %+v", got.SLA)
	}
	return e, ws, policy, tk.ID
}

func setStatus(t *testing.T, e *hdtest.Env, ws hdtest.WS, id uuid.UUID, status string) {
	t.Helper()
	e.Do("PATCH", "/v1/tickets/"+id.String(), ws.Agent.As(ws), map[string]any{"status": status}).Want(t, 200)
}

func scanSLA(t *testing.T, e *hdtest.Env) {
	t.Helper()
	if err := tickets.ScanSLA(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
}

func pendingOverdue(t *testing.T, e *hdtest.Env, ws hdtest.WS) int {
	t.Helper()
	var c struct {
		Stats map[string]tickets.TicketStats `json:"stats"`
	}
	e.Do("GET", "/v1/tickets/counts", ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &c)
	return c.Stats["ticket_folder:pending"].Overdue
}

func near(a time.Time, b time.Time) bool {
	d := a.Sub(b)
	return d < 5*time.Second && d > -5*time.Second
}

func TestSLAPauseWhileWaiting(t *testing.T) {
	e, ws, _, id := slaTicket(t, true)

	// Pending stops the clock.
	setStatus(t, e, ws, id, domain.StatusPending)
	got := getTicket(t, e, ws, id)
	if got.SLA.PausedAt == nil || !near(*got.SLA.PausedAt, time.Now()) {
		t.Fatalf("not paused: %+v", got.SLA)
	}

	// Two hours into the pause, both due dates have passed: the ticket is not breached,
	// overdue or flagged by the scan.
	e.Exec(`UPDATE tickets SET sla_paused_at = now() - interval '2 hours', first_response_due_at = now() - interval '30 minutes',
		resolution_due_at = now() - interval '1 hour' WHERE id = $1`, id)
	scanSLA(t, e)
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'sla_breached'`, id); n != 0 {
		t.Fatalf("breached while paused: %d", n)
	}
	if got := getTicket(t, e, ws, id); got.SLA.Breached || got.SLA.PausedAt == nil {
		t.Fatalf("paused ticket shows %+v", got.SLA)
	}
	if n := pendingOverdue(t, e, ws); n != 0 {
		t.Fatalf("paused ticket counted overdue: %d", n)
	}

	// Back to open: both due dates move later by the two paused hours.
	setStatus(t, e, ws, id, domain.StatusOpen)
	got = getTicket(t, e, ws, id)
	if got.SLA.PausedAt != nil || got.SLA.Breached {
		t.Fatalf("after resume %+v", got.SLA)
	}
	if want := time.Now().Add(90 * time.Minute); !near(*got.SLA.FirstResponseDueAt, want) {
		t.Fatalf("first response due %s, want about %s", got.SLA.FirstResponseDueAt, want)
	}
	if want := time.Now().Add(time.Hour); !near(*got.SLA.ResolutionDueAt, want) {
		t.Fatalf("resolution due %s, want about %s", got.SLA.ResolutionDueAt, want)
	}
	if got.SLA.PausedSeconds < 7195 || got.SLA.PausedSeconds > 7205 {
		t.Fatalf("paused seconds %d", got.SLA.PausedSeconds)
	}
	scanSLA(t, e)
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'sla_breached'`, id); n != 0 {
		t.Fatalf("breached after resume: %d", n)
	}

	// A priority change re-applies the policy from creation, keeping the paused time.
	e.Do("PATCH", "/v1/tickets/"+id.String(), ws.Agent.As(ws), map[string]any{"priority": "high"}).Want(t, 200)
	runTriggers(t, e, ws.ID)
	got = getTicket(t, e, ws, id)
	if want := got.CreatedAt.Add(8*time.Hour + time.Duration(got.SLA.PausedSeconds)*time.Second); !got.SLA.ResolutionDueAt.Equal(want) {
		t.Fatalf("re-applied resolution due %s, want %s", got.SLA.ResolutionDueAt, want)
	}

	// On hold pauses too, and a customer's reply that reopens the ticket resumes it.
	setStatus(t, e, ws, id, domain.StatusOnHold)
	if got := getTicket(t, e, ws, id); got.SLA.PausedAt == nil {
		t.Fatal("on hold did not pause")
	}
	before := getTicket(t, e, ws, id).SLA.ResolutionDueAt
	e.Exec(`UPDATE tickets SET sla_paused_at = now() - interval '10 minutes' WHERE id = $1`, id)
	if err := e.D.DB.Tx(e.Ctx, func(tx pgx.Tx) error {
		_, err := domain.AddMessage(e.Ctx, tx, e.D.Jobs, domain.NewMessage{WorkspaceID: ws.ID, TicketID: id, Kind: "reply", Direction: "inbound",
			AuthorType: "contact", BodyHTML: "<p>Here you go</p>", BodyText: "Here you go", Trigger: jobs.TriggerCustomerReplied})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	got = getTicket(t, e, ws, id)
	if got.Status != domain.StatusOpen || got.SLA.PausedAt != nil {
		t.Fatalf("after the customer's reply: %s %+v", got.Status, got.SLA)
	}
	if d := got.SLA.ResolutionDueAt.Sub(*before); d < 10*time.Minute-5*time.Second || d > 10*time.Minute+5*time.Second {
		t.Fatalf("resolution moved by %s, want 10m", d)
	}
}

func TestSLAPauseKeepsBreach(t *testing.T) {
	e, ws, _, id := slaTicket(t, true)
	setStatus(t, e, ws, id, domain.StatusPending)
	// The resolution clock ran out before the pause began: it breaches, and stays put.
	e.Exec(`UPDATE tickets SET sla_paused_at = now() - interval '1 hour', resolution_due_at = now() - interval '2 hours' WHERE id = $1`, id)
	var due time.Time
	e.Scalar(`SELECT resolution_due_at FROM tickets WHERE id = $1`, &due, id)
	scanSLA(t, e)
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'sla_breached' AND data->>'kind' = 'resolution'`, id); n != 1 {
		t.Fatalf("breach before the pause recorded %d times", n)
	}
	if !getTicket(t, e, ws, id).SLA.Breached {
		t.Fatal("not shown as breached")
	}
	setStatus(t, e, ws, id, domain.StatusOpen)
	if got := getTicket(t, e, ws, id); !got.SLA.ResolutionDueAt.Equal(due) {
		t.Fatalf("breached due date moved to %s, want %s", got.SLA.ResolutionDueAt, due)
	}
}

func TestSLAPauseOff(t *testing.T) {
	e, ws, _, id := slaTicket(t, false)
	setStatus(t, e, ws, id, domain.StatusPending)
	if got := getTicket(t, e, ws, id); got.SLA.PausedAt != nil {
		t.Fatalf("paused without the setting: %+v", got.SLA)
	}
	// As before: a pending ticket breaches and counts overdue.
	e.Exec(`UPDATE tickets SET resolution_due_at = now() - interval '1 minute' WHERE id = $1`, id)
	scanSLA(t, e)
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'sla_breached'`, id); n != 1 {
		t.Fatalf("breach activities %d", n)
	}
	if n := pendingOverdue(t, e, ws); n != 1 {
		t.Fatalf("overdue %d", n)
	}
	var due time.Time
	e.Scalar(`SELECT resolution_due_at FROM tickets WHERE id = $1`, &due, id)
	setStatus(t, e, ws, id, domain.StatusOpen)
	if got := getTicket(t, e, ws, id); !got.SLA.ResolutionDueAt.Equal(due) || got.SLA.PausedSeconds != 0 {
		t.Fatalf("due moved without the setting: %+v", got.SLA)
	}
}

func TestSLAPauseSwitch(t *testing.T) {
	e, ws, policy, id := slaTicket(t, false)
	setStatus(t, e, ws, id, domain.StatusPending)
	// Turned on: a ticket already waiting pauses from the next scan on, not from before.
	e.Exec(`UPDATE sla_policies SET pause_while_waiting = true WHERE id = $1`, policy)
	scanSLA(t, e)
	got := getTicket(t, e, ws, id)
	if got.SLA.PausedAt == nil || !near(*got.SLA.PausedAt, time.Now()) {
		t.Fatalf("not paused after turning it on: %+v", got.SLA)
	}
	// Turned off: the next scan resumes it.
	e.Exec(`UPDATE tickets SET sla_paused_at = now() - interval '30 minutes' WHERE id = $1`, id)
	before := got.SLA.ResolutionDueAt
	e.Exec(`UPDATE sla_policies SET pause_while_waiting = false WHERE id = $1`, policy)
	scanSLA(t, e)
	got = getTicket(t, e, ws, id)
	if got.SLA.PausedAt != nil {
		t.Fatalf("still paused after turning it off: %+v", got.SLA)
	}
	if d := got.SLA.ResolutionDueAt.Sub(*before); d < 30*time.Minute-5*time.Second || d > 30*time.Minute+5*time.Second {
		t.Fatalf("resolution moved by %s, want 30m", d)
	}
}
