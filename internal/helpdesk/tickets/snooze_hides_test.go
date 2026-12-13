package tickets_test

import (
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
)

func TestSnoozeHides(t *testing.T) {
	e, ws := newEnv(t)
	agent := ws.Agent.As(ws)
	me := ws.Agent.ID.String()
	awake := createTicket(t, e, ws, map[string]any{"subject": "Awake on hold", "assignee_id": me})
	asleep := createTicket(t, e, ws, map[string]any{"subject": "Asleep on hold", "assignee_id": me})
	open := createTicket(t, e, ws, map[string]any{"subject": "Open one", "assignee_id": me})
	e.Exec(`UPDATE tickets SET status = 'on_hold' WHERE id = $1`, awake.ID)
	e.Exec(`UPDATE tickets SET status = 'on_hold', snoozed_until = now() + interval '1 day' WHERE id = $1`, asleep.ID)
	setHides := func(on bool) {
		e.Exec(`UPDATE workspaces SET settings = settings || jsonb_build_object('snooze_hides', $2::boolean) WHERE id = $1`, ws.ID, on)
	}
	check := func(name, q string, want ...uuid.UUID) {
		t.Helper()
		got := idsOf(list(t, e, agent, q))
		slices.SortFunc(got, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
		slices.SortFunc(want, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
		if !slices.Equal(got, want) {
			t.Errorf("%s (%s): got %v want %v", name, q, got, want)
		}
	}
	counts := func() tickets.TicketCounts {
		var c tickets.TicketCounts
		e.Do("GET", "/v1/tickets/counts", agent, nil).Want(t, 200).JSON(t, &c)
		return c
	}

	// Off (the default): a snoozed ticket stays in every list as on hold.
	check("off mine", "assignee=me&status=open,pending,on_hold", awake.ID, asleep.ID, open.ID)
	check("off snoozed", "snoozed=true", asleep.ID)
	if c := counts(); c.Mine != 3 || c.OnHold != 2 || c.Snoozed != 1 {
		t.Errorf("off counts: mine %d on_hold %d snoozed %d", c.Mine, c.OnHold, c.Snoozed)
	}

	// On: it leaves the lists and their counts until it wakes, as in Gmail.
	setHides(true)
	check("on mine", "assignee=me&status=open,pending,on_hold", awake.ID, open.ID)
	check("on pending", "status=pending,on_hold", awake.ID)
	check("on snoozed", "snoozed=true", asleep.ID)
	check("on any", "assignee=me&snoozed=any", awake.ID, asleep.ID, open.ID)
	check("on search", "q=Asleep", asleep.ID)
	check("on not snoozed", "snoozed=false", awake.ID, open.ID)
	if c := counts(); c.Mine != 2 || c.Pending+c.OnHold != 1 || c.Snoozed != 1 {
		t.Errorf("on counts: mine %d pending folder %d snoozed %d", c.Mine, c.Pending+c.OnHold, c.Snoozed)
	}

	// A passed snooze is woken (open, no snooze): the ticket is back in its lists.
	e.Exec(`UPDATE tickets SET status = 'open', snoozed_until = NULL WHERE id = $1`, asleep.ID)
	check("woken mine", "assignee=me&status=open,pending,on_hold", awake.ID, asleep.ID, open.ID)

	e.Do("GET", "/v1/tickets?snoozed=maybe", agent, nil).Want(t, 422)
}
