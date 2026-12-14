package phone_test

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/jobs"
	"github.com/useopendesk/opendesk/internal/phone"
)

// outboundTickets sets the connection's outbound_tickets.
func (h *harness) outboundTickets(t *testing.T, mode string) {
	t.Helper()
	var c phone.PhoneConnectionView
	h.e.Do("PATCH", "/v1/phone/connections/"+h.conn.ID.String(), h.ws.Admin.As(h.ws), map[string]any{"outbound_tickets": mode}).
		Want(t, 200).JSON(t, &c)
	if c.OutboundTickets != mode {
		t.Fatalf("outbound_tickets %q, want %q", c.OutboundTickets, mode)
	}
}

// apply sends the events and applies them, without running what they queue, and returns
// the ticket triggers they queued.
func (h *harness) apply(t *testing.T, bodies [][]byte) []jobs.TicketTriggerArgs {
	t.Helper()
	for _, b := range bodies {
		if got := h.send(t, b); got != 200 {
			t.Fatalf("webhook answered %d", got)
		}
		for _, raw := range h.e.Jobs(jobs.PhoneInboundArgs{}.Kind(), h.ws.ID) {
			var a jobs.PhoneInboundArgs
			_ = json.Unmarshal(raw, &a)
			if err := h.s.ProcessInbound(h.e.Ctx, a); err != nil {
				t.Fatalf("inbound: %v", err)
			}
		}
	}
	var out []jobs.TicketTriggerArgs
	for _, raw := range h.e.Jobs(jobs.TicketTriggerArgs{}.Kind(), h.ws.ID) {
		var a jobs.TicketTriggerArgs
		_ = json.Unmarshal(raw, &a)
		out = append(out, a)
	}
	return out
}

// outboundAs is the outbound fixture under another call id.
func (h *harness) outboundAs(t *testing.T, id string) [][]byte {
	t.Helper()
	out := h.recorded(t, "outbound")
	for i := range out {
		out[i] = bytes.ReplaceAll(out[i], []byte("1290004"), []byte(id))
	}
	return out
}

type storedCall struct {
	ticket, activity, contact *uuid.UUID
	content                   string
}

func (h *harness) storedCall(t *testing.T, external string) storedCall {
	t.Helper()
	var c storedCall
	q := `FROM phone_calls WHERE workspace_id = $1 AND external_call_id = $2`
	h.e.Scalar(`SELECT ticket_id `+q, &c.ticket, h.ws.ID, external)
	h.e.Scalar(`SELECT activity_id `+q, &c.activity, h.ws.ID, external)
	h.e.Scalar(`SELECT contact_id `+q, &c.contact, h.ws.ID, external)
	h.e.Scalar(`SELECT number || '|' || caller_name || '|' || agent_name || '|' || stage `+q, &c.content, h.ws.ID, external)
	return c
}

func (h *harness) ticketCount(t *testing.T) int {
	t.Helper()
	var n int
	h.e.Scalar(`SELECT count(*) FROM tickets WHERE workspace_id = $1`, &n, h.ws.ID)
	return n
}

// requireNoTicket checks an outbound call that went on no ticket: its row is kept with
// its contact and stage, without its content, and it queued nothing.
func requireNoTicket(t *testing.T, c storedCall, triggers []jobs.TicketTriggerArgs) {
	t.Helper()
	if c.ticket != nil || c.activity != nil || c.contact == nil {
		t.Fatalf("call on ticket %v, entry %v, contact %v", c.ticket, c.activity, c.contact)
	}
	if c.content != "|||ended" {
		t.Fatalf("a call on no ticket kept its content: %q", c.content)
	}
	if len(triggers) != 0 {
		t.Fatalf("a call on no ticket queued %+v", triggers)
	}
}

// By default an outbound call opens a ticket when the contact has none, as any call does.
func TestOutboundTicketsNewOpensATicket(t *testing.T) {
	h := newHarness(t)
	if h.conn.OutboundTickets != phone.OutboundNew {
		t.Fatalf("default outbound_tickets %q", h.conn.OutboundTickets)
	}
	triggers := h.apply(t, h.recorded(t, "outbound"))
	tk := h.ticketOfCall(t, "1290004")
	if tk.Subject != "Call to +32470123456" || len(h.callEntries(t, tk.ID)) != 1 {
		t.Fatalf("outbound call ticket %q", tk.Subject)
	}
	var created, ended int
	for _, a := range triggers {
		switch a.Trigger {
		case jobs.TriggerTicketCreated:
			created++
		case jobs.TriggerCallEnded:
			ended++
		}
	}
	if created != 1 || ended != 1 {
		t.Fatalf("ticket_created %d, call_ended %d", created, ended)
	}
}

// existing logs an outbound call on the contact's open ticket, else their latest one solved
// within reuse_days, and opens none. Inbound calls still open one.
func TestOutboundTicketsExistingOnlyLogsOnATicket(t *testing.T) {
	h := newHarness(t)
	h.outboundTickets(t, phone.OutboundExisting)

	// No ticket to log it on: none is opened, the call is known with its contact.
	triggers := h.apply(t, h.recorded(t, "outbound"))
	requireNoTicket(t, h.storedCall(t, "1290004"), triggers)
	if n := h.ticketCount(t); n != 0 {
		t.Fatalf("%d tickets", n)
	}

	// An inbound call opens a ticket as before.
	h.apply(t, h.recorded(t, "answered"))
	in := h.ticketOfCall(t, "1290001")
	if in.Subject != "Call from +32470123456" {
		t.Fatalf("inbound ticket %q", in.Subject)
	}

	// The next outbound call goes on that open ticket and runs its call_ended automations.
	triggers = h.apply(t, h.outboundAs(t, "1290005"))
	if out := h.ticketOfCall(t, "1290005"); out.ID != in.ID || len(h.callEntries(t, in.ID)) != 2 {
		t.Fatalf("outbound call on %s, open ticket %s", out.ID, in.ID)
	}
	if len(triggers) != 1 || triggers[0].Trigger != jobs.TriggerCallEnded {
		t.Fatalf("triggers %+v", triggers)
	}

	// Solved within reuse_days, the ticket still takes it.
	h.e.Exec(`UPDATE tickets SET status = 'solved', solved_at = now() WHERE id = $1`, in.ID)
	h.apply(t, h.outboundAs(t, "1290006"))
	if out := h.ticketOfCall(t, "1290006"); out.ID != in.ID {
		t.Fatalf("outbound call on %s, solved ticket %s", out.ID, in.ID)
	}

	// With reuse off, a solved ticket is not reused, and no ticket is opened.
	h.e.Do("PATCH", "/v1/phone/connections/"+h.conn.ID.String(), h.ws.Admin.As(h.ws), map[string]any{"reuse_days": 0}).Want(t, 200)
	triggers = h.apply(t, h.outboundAs(t, "1290007"))
	requireNoTicket(t, h.storedCall(t, "1290007"), triggers)
	if n := h.ticketCount(t); n != 1 {
		t.Fatalf("%d tickets", n)
	}
}

// A call is placed on its first event: an outbound call that found no ticket stays without
// one when a ticket is opened before it ends.
func TestOutboundTicketsExistingIsDecidedOnTheFirstEvent(t *testing.T) {
	h := newHarness(t)
	h.outboundTickets(t, phone.OutboundExisting)
	events := h.recorded(t, "outbound")
	h.apply(t, events[:1])
	h.apply(t, h.recorded(t, "answered"))
	triggers := h.apply(t, events[1:])
	requireNoTicket(t, h.storedCall(t, "1290004"), triggers)
}

// never puts no outbound call on a ticket, an open one included. Inbound calls still go on
// one.
func TestOutboundTicketsNeverPutsNoOutboundCallOnATicket(t *testing.T) {
	h := newHarness(t)
	h.outboundTickets(t, phone.OutboundNever)

	h.apply(t, h.recorded(t, "answered"))
	in := h.ticketOfCall(t, "1290001")

	// Its summary and transcript are not kept either.
	ai := h.recorded(t, "intelligence")
	for i := range ai {
		ai[i] = bytes.ReplaceAll(ai[i], []byte("1290001"), []byte("1290004"))
	}
	triggers := h.apply(t, append(h.recorded(t, "outbound"), ai...))
	requireNoTicket(t, h.storedCall(t, "1290004"), triggers)
	var ai2 string
	h.e.Scalar(`SELECT summary || transcript FROM phone_calls WHERE workspace_id = $1 AND external_call_id = '1290004'`, &ai2, h.ws.ID)
	if ai2 != "" {
		t.Fatalf("a call on no ticket kept AI text %q", ai2)
	}
	if n, entries := h.ticketCount(t), len(h.callEntries(t, in.ID)); n != 1 || entries != 1 {
		t.Fatalf("%d tickets, %d entries on the open ticket", n, entries)
	}
	var contact uuid.UUID
	h.e.Scalar(`SELECT contact_id FROM tickets WHERE id = $1`, &contact, in.ID)
	if c := h.storedCall(t, "1290004"); *c.contact != contact {
		t.Fatalf("outbound call contact %s, caller %s", *c.contact, contact)
	}
}

func TestOutboundTicketsRefusesAnUnknownMode(t *testing.T) {
	h := newHarness(t)
	h.e.Do("PATCH", "/v1/phone/connections/"+h.conn.ID.String(), h.ws.Admin.As(h.ws), map[string]any{"outbound_tickets": "sometimes"}).Want(t, 422)
}
