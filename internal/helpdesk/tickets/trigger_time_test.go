package tickets_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
	"github.com/useopendesk/opendesk/internal/jobs"
)

// pass moves a ticket's history back by d, as if that much time went by: its timestamps,
// messages, activities and the versions time automations recorded for it.
func pass(t *testing.T, e *hdtest.Env, tid uuid.UUID, d string) {
	t.Helper()
	e.Exec(`UPDATE tickets SET updated_at = updated_at - $2::interval, created_at = created_at - $2::interval,
		last_message_at = last_message_at - $2::interval, last_customer_message_at = last_customer_message_at - $2::interval WHERE id = $1`, tid, d)
	e.Exec(`UPDATE messages SET created_at = created_at - $2::interval WHERE ticket_id = $1`, tid, d)
	e.Exec(`UPDATE activities SET created_at = created_at - $2::interval WHERE ticket_id = $1`, tid, d)
	e.Exec(`UPDATE automation_time_runs SET ticket_updated_at = ticket_updated_at - $2::interval WHERE ticket_id = $1`, tid, d)
}

func scanTime(t *testing.T, e *hdtest.Env) {
	t.Helper()
	if err := tickets.RunTimeAutomations(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
}

func runCount(t *testing.T, e *hdtest.Env, id uuid.UUID) int {
	t.Helper()
	return countRows(t, e, `SELECT run_count::int FROM automations WHERE id = $1`, id)
}

// A pending ticket nobody answered for 3 days opens again without its assignee, once; after
// an agent sets it pending again and it goes quiet for 3 more days, it opens again.
func TestTimeAutomationReopensPendingTicket(t *testing.T) {
	e, ws := newEnv(t)
	reopen := addAutomation(t, e, ws, jobs.TriggerTime, 0,
		[]map[string]string{{"field": "status", "op": "equals", "value": "pending"}, {"field": "hours_since_update", "op": "gt", "value": "72"}},
		[]map[string]string{{"type": "set_status", "value": "open"}, {"type": "assign_user", "value": "none"}})

	tk := createTicket(t, e, ws, map[string]any{"status": "pending", "assignee_id": ws.Agent.ID.String()})
	recent := createTicket(t, e, ws, map[string]any{"status": "pending", "assignee_id": ws.Agent.ID.String()})
	runTriggers(t, e, ws.ID)

	pass(t, e, tk.ID, "2 days")
	scanTime(t, e)
	if got := getTicket(t, e, ws, tk.ID); got.Status != "pending" || got.Assignee == nil {
		t.Fatalf("acted before 3 days: %s %+v", got.Status, got.Assignee)
	}

	pass(t, e, tk.ID, "1 day 1 hour")
	pass(t, e, recent.ID, "1 day")
	scanTime(t, e)
	got := getTicket(t, e, ws, tk.ID)
	if got.Status != "open" || got.Assignee != nil {
		t.Fatalf("after 3 days: %s %+v", got.Status, got.Assignee)
	}
	if got := getTicket(t, e, ws, recent.ID); got.Status != "pending" || got.Assignee == nil {
		t.Fatalf("a ticket quiet for a day: %s %+v", got.Status, got.Assignee)
	}
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'status_changed' AND actor_type = 'automation'
		AND data->>'to' = 'open' AND data->>'automation_id' = $2`, tk.ID, reopen.String()); n != 1 {
		t.Fatalf("automation status activities %d", n)
	}
	if n := runCount(t, e, reopen); n != 1 {
		t.Fatalf("run count %d", n)
	}

	// Nothing changes on the ticket: later scans leave it alone.
	pass(t, e, tk.ID, "4 days")
	scanTime(t, e)
	scanTime(t, e)
	if n := runCount(t, e, reopen); n != 1 {
		t.Fatalf("ran again on a quiet ticket: %d", n)
	}

	// The agent sets it pending again and the customer stays quiet: it opens again.
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"status": "pending", "assignee_id": ws.Agent.ID.String()}).Want(t, 200)
	runTriggers(t, e, ws.ID)
	scanTime(t, e)
	if got := getTicket(t, e, ws, tk.ID); got.Status != "pending" {
		t.Fatalf("acted right after the change: %s", got.Status)
	}
	pass(t, e, tk.ID, "3 days 1 hour")
	scanTime(t, e)
	if got := getTicket(t, e, ws, tk.ID); got.Status != "open" || got.Assignee != nil {
		t.Fatalf("after going quiet again: %s %+v", got.Status, got.Assignee)
	}
	if n := runCount(t, e, reopen); n != 2 {
		t.Fatalf("run count %d", n)
	}
}

// An automation whose actions leave the ticket matching runs once per change of the ticket,
// not on every scan: its own changes are the version it recorded.
func TestTimeAutomationRunsOncePerChange(t *testing.T) {
	e, ws := newEnv(t)
	nudge := addAutomation(t, e, ws, jobs.TriggerTime, 0,
		[]map[string]string{{"field": "status", "op": "equals", "value": "pending"}, {"field": "hours_since_agent_reply", "op": "gt", "value": "48"},
			{"field": "tag", "op": "not_equals", "value": "vip"}},
		[]map[string]string{{"type": "add_note", "value": "<p>Still waiting on the customer</p>"}})
	notes := func(tid uuid.UUID) int {
		return countRows(t, e, `SELECT count(*) FROM messages WHERE ticket_id = $1 AND kind = 'note' AND author_type = 'system'`, tid)
	}

	tk := createTicket(t, e, ws, map[string]any{"status": "pending"})
	vip := createTicket(t, e, ws, map[string]any{"status": "pending", "tags": []string{"vip"}})
	runTriggers(t, e, ws.ID)

	pass(t, e, tk.ID, "3 days")
	pass(t, e, vip.ID, "3 days")
	scanTime(t, e)
	if notes(tk.ID) != 1 || notes(vip.ID) != 0 {
		t.Fatalf("notes %d, vip %d", notes(tk.ID), notes(vip.ID))
	}
	// Both were checked at their current version: the one that did not match is not read again.
	if n := countRows(t, e, `SELECT count(*) FROM automation_time_runs WHERE automation_id = $1`, nudge); n != 2 {
		t.Fatalf("checked %d", n)
	}

	pass(t, e, tk.ID, "3 days")
	scanTime(t, e)
	if n := notes(tk.ID); n != 1 {
		t.Fatalf("ran twice on an unchanged ticket: %d notes", n)
	}

	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"priority": "high"}).Want(t, 200)
	runTriggers(t, e, ws.ID)
	scanTime(t, e)
	if n := notes(tk.ID); n != 2 {
		t.Fatalf("after a change: %d notes", n)
	}
	if n := runCount(t, e, nudge); n != 2 {
		t.Fatalf("run count %d", n)
	}
}
