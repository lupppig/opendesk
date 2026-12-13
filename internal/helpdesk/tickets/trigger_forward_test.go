package tickets_test

import (
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/helpdesk/resources"
	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
	"github.com/useopendesk/opendesk/internal/helpdesk/widget"
	"github.com/useopendesk/opendesk/internal/jobs"
)

type forwardThread struct {
	ID      uuid.UUID
	Subject string
	To      []string
	Mailbox uuid.UUID
	Forward *uuid.UUID
	By      *uuid.UUID
}

// threadsOf is a ticket's side conversations, oldest first.
func threadsOf(t *testing.T, e *hdtest.Env, tid uuid.UUID) []forwardThread {
	t.Helper()
	rows, err := e.D.DB.Pool.Query(e.Ctx, `SELECT id, subject, to_emails, mailbox_id, forward_message_id, created_by
		FROM ticket_threads WHERE ticket_id = $1 ORDER BY created_at, id`, tid)
	if err != nil {
		t.Fatal(err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (forwardThread, error) {
		var th forwardThread
		return th, r.Scan(&th.ID, &th.Subject, &th.To, &th.Mailbox, &th.Forward, &th.By)
	})
	if err != nil {
		t.Fatal(err)
	}
	return list
}

// firstMessage is the id of a ticket's first message.
func firstMessage(t *testing.T, e *hdtest.Env, tid uuid.UUID) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	e.Scalar(`SELECT id FROM messages WHERE ticket_id = $1 ORDER BY created_at, id LIMIT 1`, &id, tid)
	return id
}

type savedAutomation struct {
	ID      uuid.UUID `json:"id"`
	Actions []struct {
		Type               string   `json:"type"`
		Value              string   `json:"value"`
		To                 []string `json:"to"`
		IncludeAttachments *bool    `json:"include_attachments"`
	} `json:"actions"`
}

// A forward_email automation on ticket_created forwards the customer's email, with its files,
// in a side conversation from the ticket's address, under its note; a customer_replied one
// forwards the reply. The side conversation's own answers forward nothing.
func TestAutomationForwardsEmail(t *testing.T) {
	e := hdtest.New(t, tickets.Register, resources.Register, widget.Register) // widget: uploads
	ws := e.NewWorkspace()
	admin, agent := ws.Admin.As(ws), ws.Agent.As(ws)
	mb := addMailbox(t, e, ws)
	var mbEmail string
	e.Scalar(`SELECT email FROM mailboxes WHERE id = $1`, &mbEmail, mb)

	forward := map[string]any{"type": "forward_email", "to": []string{" Books@Partner.test", "books@partner.test"},
		"value": "<p>For you, from {{ mailbox.name }}.</p><script>x()</script>"}
	var saved savedAutomation
	e.Do("POST", "/v1/automations", admin, map[string]any{"name": "Invoices to the bookkeeper", "trigger": "ticket_created",
		"conditions": []any{map[string]any{"field": "subject", "op": "contains", "value": "invoice"}},
		"actions":    []any{forward}}).Want(t, 201).JSON(t, &saved)
	act := saved.Actions[0]
	if !slices.Equal(act.To, []string{"books@partner.test"}) || act.IncludeAttachments == nil || !*act.IncludeAttachments || strings.Contains(act.Value, "script") {
		t.Fatalf("saved action %+v", act)
	}
	e.Do("POST", "/v1/automations", admin, map[string]any{"name": "Replies to the bookkeeper", "trigger": "customer_replied",
		"conditions": []any{map[string]any{"field": "subject", "op": "contains", "value": "invoice"}},
		"actions":    []any{map[string]any{"type": "forward_email", "value": "", "to": []string{"books@partner.test"}, "include_attachments": false}}}).Want(t, 201)

	// The customer's email, with a file and an image in its text.
	upload := func(name string) domain.Attachment {
		var a domain.Attachment
		e.Upload("/v1/attachments", agent, name, []byte("file "+name)).Want(t, 201).JSON(t, &a)
		return a
	}
	file, shot := upload("invoice-88.pdf"), upload("shot.png")
	tid := customerMail(t, e, ws, mb, "carla@customer.test", "Invoice 88", "The invoice is attached")
	email := firstMessage(t, e, tid)
	e.Exec(`UPDATE attachments SET message_id = $2, inline = (id = $3) WHERE id = ANY($1)`, []uuid.UUID{file.ID, shot.ID}, email, shot.ID)
	runTriggers(t, e, ws.ID)

	list := threadsOf(t, e, tid)
	if len(list) != 1 {
		t.Fatalf("%d side conversations", len(list))
	}
	th := list[0]
	if th.Subject != "Fwd: Invoice 88" || !slices.Equal(th.To, []string{"books@partner.test"}) || th.Mailbox != mb ||
		th.Forward == nil || *th.Forward != email || th.By != nil {
		t.Fatalf("thread %+v", th)
	}
	var authorType, fromEmail, body, status string
	if err := e.D.DB.Pool.QueryRow(e.Ctx, `SELECT author_type, from_email, body_html, delivery_status FROM messages
		WHERE thread_id = $1 AND kind = 'note' AND direction = 'outbound'`, th.ID).Scan(&authorType, &fromEmail, &body, &status); err != nil {
		t.Fatal(err)
	}
	if authorType != "system" || !strings.EqualFold(fromEmail, mbEmail) || status != "pending" ||
		!strings.Contains(body, "For you, from Acme Support.") || strings.Contains(body, "script") {
		t.Fatalf("thread message %s %s %s %q", authorType, fromEmail, status, body)
	}
	// The file goes as a copy sharing the stored file, the image in its place.
	var names []string
	e.Scalar(`SELECT array_agg(a.filename || ':' || a.inline::text ORDER BY a.filename) FROM attachments a
		JOIN messages m ON m.id = a.message_id WHERE m.thread_id = $1 AND a.storage_key IN (SELECT storage_key FROM attachments WHERE id = ANY($2))`,
		&names, th.ID, []uuid.UUID{file.ID, shot.ID})
	if !slices.Equal(names, []string{"invoice-88.pdf:false", "shot.png:true"}) {
		t.Fatalf("forwarded files %v", names)
	}
	var who string
	e.Scalar(`SELECT data->>'automation_name' FROM activities WHERE ticket_id = $1 AND type = 'thread_started' AND actor_type = 'automation'`, &who, tid)
	if who != "Invoices to the bookkeeper" {
		t.Fatalf("thread_started by %q", who)
	}
	if n := len(e.Jobs(jobs.SendMessageArgs{}.Kind(), ws.ID)); n != 1 {
		t.Fatalf("%d sends queued", n)
	}

	// The bookkeeper answers in the side conversation: nothing is forwarded again.
	if err := e.D.DB.Tx(e.Ctx, func(tx pgx.Tx) error {
		_, err := domain.AddMessage(e.Ctx, tx, e.D.Jobs, domain.NewMessage{WorkspaceID: ws.ID, TicketID: tid, ThreadID: &th.ID, Kind: "note",
			Direction: "inbound", AuthorType: "system", BodyHTML: "<p>Paid.</p>", BodyText: "Paid.", FromEmail: "books@partner.test", Subject: "Re: Fwd: Invoice 88"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	runTriggers(t, e, ws.ID)
	if n := len(threadsOf(t, e, tid)); n != 1 {
		t.Fatalf("%d side conversations after the answer", n)
	}

	// The customer writes again: the customer_replied automation forwards that reply, without files.
	reply := inbound(t, e, ws, tid, "One more thing")
	runTriggers(t, e, ws.ID)
	list = threadsOf(t, e, tid)
	if len(list) != 2 || list[1].Forward == nil || *list[1].Forward != reply.ID {
		t.Fatalf("threads after the reply %+v", list)
	}
	if n := countRows(t, e, `SELECT count(*) FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.thread_id = $1`, list[1].ID); n != 0 {
		t.Fatalf("%d files forwarded with include_attachments off", n)
	}
}

// Without a customer email there is nothing to forward: the action is skipped and the rest
// of the automation runs.
func TestAutomationForwardSkipsWithoutEmail(t *testing.T) {
	e, ws := newEnv(t)
	mb := addMailbox(t, e, ws)
	addAutomation(t, e, ws, jobs.TriggerTicketCreated, 0, []map[string]string{},
		[]map[string]any{{"type": "forward_email", "to": []string{"books@partner.test"}, "include_attachments": true}, {"type": "add_tag", "value": "seen"}})

	// Tickets an agent opened, with a note and with an email to the customer.
	note := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mb.String(), "kind": "note",
		"contact": map[string]any{"email": "carla@customer.test", "name": "Carla"}})
	sent := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mb.String(), "kind": "reply",
		"contact": map[string]any{"email": "dan@customer.test", "name": "Dan"}})
	runTriggers(t, e, ws.ID)
	for _, id := range []uuid.UUID{note.ID, sent.ID} {
		if n := len(threadsOf(t, e, id)); n != 0 {
			t.Fatalf("ticket %s: %d side conversations", id, n)
		}
		if got := tagNames(getTicket(t, e, ws, id)); !slices.Equal(got, []string{"seen"}) {
			t.Fatalf("ticket %s tags %v", id, got)
		}
	}
	if n := countRows(t, e, `SELECT count(*) FROM messages WHERE ticket_id = ANY($1) AND thread_id IS NOT NULL`, []uuid.UUID{note.ID, sent.ID}); n != 0 {
		t.Fatalf("%d side conversation messages", n)
	}
}

// A forward never goes to the workspace's own addresses: saving one is refused, and one that
// became the workspace's after it was saved, or the email's own sender, is left out when it runs.
func TestAutomationForwardRefusesOwnAddress(t *testing.T) {
	e, ws := newFullEnv(t)
	admin := ws.Admin.As(ws)
	mb := addMailbox(t, e, ws)
	var mbEmail string
	e.Scalar(`SELECT email FROM mailboxes WHERE id = $1`, &mbEmail, mb)
	e.Exec(`UPDATE mailboxes SET aliases = '{billing@acme.test}' WHERE id = $1`, mb)

	for _, to := range [][]string{{strings.ToUpper(mbEmail)}, {"books@partner.test", "Billing@Acme.test"}, {}, {"not an address"}} {
		e.Do("POST", "/v1/automations", admin, map[string]any{"name": "Forward", "trigger": "ticket_created",
			"actions": []any{map[string]any{"type": "forward_email", "to": to}}}).Want(t, 422)
	}

	// Saved before these addresses were the workspace's, or written by the recipient: no forward.
	addAutomation(t, e, ws, jobs.TriggerTicketCreated, 0, []map[string]string{},
		[]map[string]any{{"type": "forward_email", "to": []string{"later@acme.test", "carla@customer.test"}}})
	e.Exec(`UPDATE mailboxes SET aliases = '{billing@acme.test,later@acme.test}' WHERE id = $1`, mb)
	tid := customerMail(t, e, ws, mb, "carla@customer.test", "Invoice 88", "Please check")
	runTriggers(t, e, ws.ID)
	if n := len(threadsOf(t, e, tid)); n != 0 {
		t.Fatalf("%d side conversations to own addresses", n)
	}
}
