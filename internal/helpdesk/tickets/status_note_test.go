package tickets_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
)

// With settings.note_required_statuses, a person or an API key moving a ticket to one of those
// statuses says why in a note; a reply or note that carries the status is the why itself.
func TestStatusNoteRequired(t *testing.T) {
	e, ws := newEnv(t)
	e.Exec(`UPDATE workspaces SET settings = settings || '{"note_required_statuses": ["pending", "on_hold"]}' WHERE id = $1`, ws.ID)
	tk := createTicket(t, e, ws, map[string]any{"contact": map[string]any{"email": "rita@example.com"}, "kind": "note"})
	path := "/v1/tickets/" + tk.ID.String()
	agent := ws.Agent.As(ws)
	status := func() string {
		var s string
		e.Scalar(`SELECT status FROM tickets WHERE id = $1`, &s, tk.ID)
		return s
	}
	notes := func(text string) int {
		var n int
		e.Scalar(`SELECT count(*) FROM messages WHERE ticket_id = $1 AND kind = 'note' AND body_text = $2`, &n, tk.ID, text)
		return n
	}

	r := e.Do("PATCH", path, agent, map[string]any{"status": "pending"}).Want(t, 422)
	if errCode(t, r) != "note_required" || status() != "open" {
		t.Fatalf("without a note: %s, status %s", r.Body, status())
	}
	e.Do("PATCH", path, agent, map[string]any{"status": "pending", "note": "  "}).Want(t, 422)

	e.Do("PATCH", path, agent, map[string]any{"status": "pending", "note": "Waiting for the invoice\nfrom finance"}).Want(t, 200)
	if status() != "pending" || notes("Waiting for the invoice\nfrom finance") != 1 {
		t.Fatalf("with a note: status %s", status())
	}

	// A status that is not asked for, and one the ticket already has, need none.
	e.Do("PATCH", path, agent, map[string]any{"status": "pending"}).Want(t, 200)
	e.Do("PATCH", path, agent, map[string]any{"status": "open"}).Want(t, 200)
	e.Do("PATCH", path, agent, map[string]any{"status": "solved"}).Want(t, 200)
	e.Do("PATCH", path, agent, map[string]any{"status": "open"}).Want(t, 200)

	// Snoozing puts the ticket on hold, so it asks for one too.
	until := "2999-01-01T09:00:00Z"
	e.Do("PATCH", path, agent, map[string]any{"snoozed_until": until}).Want(t, 422)
	e.Do("PATCH", path, agent, map[string]any{"snoozed_until": until, "note": "Back after the audit"}).Want(t, 200)
	if status() != "on_hold" || notes("Back after the audit") != 1 {
		t.Fatalf("snoozed: status %s", status())
	}
	e.Do("PATCH", path, agent, map[string]any{"status": "open"}).Want(t, 200)

	// A note given while the status stays is not added.
	e.Do("PATCH", path, agent, map[string]any{"priority": "high", "note": "Ignored"}).Want(t, 200)
	if notes("Ignored") != 0 {
		t.Fatal("a note without a status change was added")
	}

	// A reply or note that carries the status says why by itself.
	e.Do("POST", path+"/messages", agent, map[string]any{"kind": "note", "body_html": "<p>Parked</p>", "status": "on_hold"}).Want(t, 201)
	e.Do("PATCH", path, agent, map[string]any{"status": "open"}).Want(t, 200)
	e.Do("POST", path+"/messages", agent, map[string]any{"kind": "reply", "body_html": "<p>Could you send the invoice?</p>", "status": "pending"}).Want(t, 201)
	if status() != "pending" {
		t.Fatalf("reply with status: %s", status())
	}

	// An API key is held to it as well.
	key := e.APIKey(ws, "tickets:write")
	e.Do("PATCH", path, hdtest.Auth{Bearer: key}, map[string]any{"status": "open"}).Want(t, 200)
	e.Do("PATCH", path, hdtest.Auth{Bearer: key}, map[string]any{"status": "on_hold"}).Want(t, 422)

	// Off, nothing is asked.
	e.Exec(`UPDATE workspaces SET settings = settings - 'note_required_statuses' WHERE id = $1`, ws.ID)
	e.Do("PATCH", path, agent, map[string]any{"status": "pending"}).Want(t, 200)
}

// One note for each ticket of a bulk change.
func TestStatusNoteRequiredInBulk(t *testing.T) {
	e, ws := newEnv(t)
	e.Exec(`UPDATE workspaces SET settings = settings || '{"note_required_statuses": ["pending"]}' WHERE id = $1`, ws.ID)
	a := createTicket(t, e, ws, map[string]any{"kind": "note"})
	b := createTicket(t, e, ws, map[string]any{"kind": "note"})
	ids := []string{a.ID.String(), b.ID.String()}
	agent := ws.Agent.As(ws)

	r := e.Do("POST", "/v1/tickets/bulk", agent, map[string]any{"ids": ids, "patch": map[string]any{"status": "pending"}}).Want(t, 422)
	if errCode(t, r) != "note_required" {
		t.Fatalf("bulk without a note: %s", r.Body)
	}
	e.Do("POST", "/v1/tickets/bulk", agent, map[string]any{"ids": ids, "patch": map[string]any{"status": "pending", "note": "Waiting for the vendor"}}).Want(t, 200)
	var n int
	e.Scalar(`SELECT count(*) FROM messages WHERE kind = 'note' AND body_text = 'Waiting for the vendor' AND ticket_id = ANY($1)`, &n, []uuid.UUID{a.ID, b.ID})
	if n != 2 {
		t.Fatalf("notes %d", n)
	}
}

// Solving and closing can ask for a note as well; sending a reply that solves explains itself.
func TestStatusNoteRequiredToFinish(t *testing.T) {
	e, ws := newEnv(t)
	e.Exec(`UPDATE workspaces SET settings = settings || '{"note_required_statuses": ["solved", "closed"]}' WHERE id = $1`, ws.ID)
	tk := createTicket(t, e, ws, map[string]any{"contact": map[string]any{"email": "rita@example.com"}, "kind": "note"})
	path := "/v1/tickets/" + tk.ID.String()
	agent := ws.Agent.As(ws)
	var status string
	read := func() string { e.Scalar(`SELECT status FROM tickets WHERE id = $1`, &status, tk.ID); return status }

	e.Do("PATCH", path, agent, map[string]any{"status": "pending"}).Want(t, 200)
	r := e.Do("PATCH", path, agent, map[string]any{"status": "solved"}).Want(t, 422)
	if errCode(t, r) != "note_required" || read() != "pending" {
		t.Fatalf("solve without a note: %s, status %s", r.Body, read())
	}
	e.Do("PATCH", path, agent, map[string]any{"status": "solved", "note": "Refund sent"}).Want(t, 200)
	e.Do("PATCH", path, agent, map[string]any{"status": "closed"}).Want(t, 422)
	e.Do("PATCH", path, agent, map[string]any{"status": "open"}).Want(t, 200)
	e.Do("POST", path+"/messages", agent, map[string]any{"kind": "reply", "body_html": "<p>All done</p>", "status": "solved"}).Want(t, 201)
	if read() != "solved" {
		t.Fatalf("reply that solves: %s", read())
	}
}
