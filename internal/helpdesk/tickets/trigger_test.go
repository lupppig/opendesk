package tickets_test

import (
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/jobs"
)

func addSLA(t *testing.T, e *hdtest.Env, ws hdtest.WS, priority any, fr, res, pos int, enabled bool) uuid.UUID {
	t.Helper()
	id := ids.New()
	e.Exec(`INSERT INTO sla_policies (id, workspace_id, name, priority, first_response_minutes, resolution_minutes, position, enabled)
		VALUES ($1, $2, 'policy', $3, $4, $5, $6, $7)`, id, ws.ID, priority, fr, res, pos, enabled)
	return id
}

func addAutomation(t *testing.T, e *hdtest.Env, ws hdtest.WS, trigger string, pos int, conds, acts any) uuid.UUID {
	t.Helper()
	id := ids.New()
	c, _ := json.Marshal(conds)
	a, _ := json.Marshal(acts)
	e.Exec(`INSERT INTO automations (id, workspace_id, name, trigger, conditions, actions, position) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		id, ws.ID, "auto "+trigger, trigger, c, a, pos)
	return id
}

func TestSLA(t *testing.T) {
	e, ws := newEnv(t)
	addSLA(t, e, ws, "urgent", 10, 100, 0, false) // disabled
	high := addSLA(t, e, ws, "high", 30, 240, 1, true)
	anyP := addSLA(t, e, ws, nil, 60, 1440, 2, true)

	tk := createTicket(t, e, ws, map[string]any{"priority": "high", "kind": "note"})
	runTriggers(t, e, ws.ID)
	got := getTicket(t, e, ws, tk.ID)
	if got.SLA == nil || got.SLA.PolicyID != high || got.SLA.Breached {
		t.Fatalf("sla %+v", got.SLA)
	}
	if d := got.SLA.FirstResponseDueAt.Sub(got.CreatedAt); d != 30*time.Minute {
		t.Fatalf("first response due after %v", d)
	}
	if d := got.SLA.ResolutionDueAt.Sub(got.CreatedAt); d != 240*time.Minute {
		t.Fatalf("resolution due after %v", d)
	}
	// Priority change re-picks the policy.
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"priority": "urgent"}).Want(t, 200)
	runTriggers(t, e, ws.ID)
	got = getTicket(t, e, ws, tk.ID)
	if got.SLA == nil || got.SLA.PolicyID != anyP {
		t.Fatalf("after priority change %+v", got.SLA)
	}

	// Breach scanner: once per kind, with an activity and a notification for the assignee.
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Admin.As(ws), map[string]any{"assignee_id": ws.Agent.ID.String()}).Want(t, 200)
	e.Exec(`UPDATE tickets SET first_response_due_at = now() - interval '1 minute', first_responded_at = NULL WHERE id = $1`, tk.ID)
	for i := 0; i < 2; i++ {
		if err := tickets.ScanSLA(e.Ctx, e.D); err != nil {
			t.Fatal(err)
		}
	}
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'sla_breached'`, tk.ID); n != 1 {
		t.Fatalf("breach activities %d", n)
	}
	if n := countRows(t, e, `SELECT count(*) FROM notifications WHERE ticket_id = $1 AND type = 'sla_breached' AND user_id = $2`, tk.ID, ws.Agent.ID); n != 1 {
		t.Fatalf("breach notifications %d", n)
	}
	if !getTicket(t, e, ws, tk.ID).SLA.Breached {
		t.Fatal("not shown as breached")
	}
	e.Exec(`UPDATE tickets SET resolution_due_at = now() - interval '1 minute' WHERE id = $1`, tk.ID)
	if err := tickets.ScanSLA(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	var kinds []string
	e.Scalar(`SELECT array_agg(data->>'kind' ORDER BY data->>'kind') FROM activities WHERE ticket_id = $1 AND type = 'sla_breached'`, &kinds, tk.ID)
	if !slices.Equal(kinds, []string{"first_response", "resolution"}) {
		t.Fatalf("kinds %v", kinds)
	}
}

func TestAutomations(t *testing.T) {
	e, ws := newEnv(t)
	team := addTeam(t, e, ws, ws.Agent.ID)
	main := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 0,
		[]map[string]string{{"field": "subject", "op": "contains", "value": "REFUND"}, {"field": "channel", "op": "equals", "value": "api"}},
		[]map[string]string{{"type": "set_priority", "value": "urgent"}, {"type": "add_tag", "value": "billing"},
			{"type": "assign_user", "value": ws.Agent.ID.String()}, {"type": "assign_team", "value": team.String()},
			{"type": "add_note", "value": "<p>Auto triaged</p>"}, {"type": "send_reply", "value": "<p>We got your refund request.</p>"}})
	// Does not match: tag condition.
	skipped := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 1,
		[]map[string]string{{"field": "tag", "op": "equals", "value": "nope"}},
		[]map[string]string{{"type": "set_status", "value": "closed"}})
	// Follows up on the chain: ticket_updated with tag billing.
	chained := addAutomation(t, e, ws, jobs.TriggerTicketUpdated, 0,
		[]map[string]string{{"field": "tag", "op": "contains", "value": "bill"}, {"field": "priority", "op": "equals", "value": "urgent"}},
		[]map[string]string{{"type": "set_status", "value": "pending"}})

	tk := createTicket(t, e, ws, map[string]any{"subject": "Refund please", "body_html": "<p>my order</p>"})
	runTriggers(t, e, ws.ID)
	got := getTicket(t, e, ws, tk.ID)
	if got.Priority != "urgent" || got.Assignee == nil || got.Assignee.ID != ws.Agent.ID || got.TeamID == nil || *got.TeamID != team ||
		len(got.Tags) != 1 || got.Status != "pending" {
		t.Fatalf("automated ticket %+v", got)
	}
	var runs []int64
	e.Scalar(`SELECT array_agg(run_count ORDER BY id = $2 DESC, id = $3 DESC) FROM automations WHERE id = ANY($1)`, &runs,
		[]uuid.UUID{main, chained, skipped}, main, chained)
	if !slices.Equal(runs, []int64{1, 1, 0}) {
		t.Fatalf("run counts %v", runs)
	}
	var msgs struct{ Data []domain.Message }
	e.Do("GET", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &msgs)
	if len(msgs.Data) != 3 || msgs.Data[1].Kind != "note" || msgs.Data[1].Author.Type != "system" || msgs.Data[2].Kind != "reply" {
		t.Fatalf("automation messages %+v", msgs.Data)
	}
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND actor_type = 'automation' AND data->>'automation_id' = $2`,
		tk.ID, main.String()); n < 4 {
		t.Fatalf("automation activities %d", n)
	}
	// Automations do not notify the assignee as if a person assigned them? They do: the actor is not the assignee.
	if n := countRows(t, e, `SELECT count(*) FROM notifications WHERE ticket_id = $1 AND type = 'assigned'`, tk.ID); n != 1 {
		t.Fatalf("assigned notifications %d", n)
	}
	// Nothing re-queued: automation writes do not enqueue triggers.
	if n := len(e.Jobs(jobs.TicketTriggerArgs{}.Kind(), ws.ID)); n != 0 {
		t.Fatalf("%d triggers queued by automations", n)
	}
}

func TestAutomationAssignsFirstReplyWhenUnassigned(t *testing.T) {
	e, ws := newEnv(t)
	mailbox := addMailbox(t, e, ws)
	addAutomation(t, e, ws, jobs.TriggerAgentReplied, 0,
		[]map[string]string{{"field": "assignee_id", "op": "equals", "value": "none"}},
		[]map[string]string{{"type": "assign_user", "value": ws.Agent.ID.String()}})

	unassigned := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mailbox.String(), "contact": map[string]string{"email": "customer@example.com"}})
	e.Do("POST", "/v1/tickets/"+unassigned.ID.String()+"/messages", ws.Admin.As(ws), map[string]any{"kind": "reply", "body_html": "<p>First reply</p>"}).Want(t, 201)
	runTriggers(t, e, ws.ID)
	if assignee := getTicket(t, e, ws, unassigned.ID).Assignee; assignee == nil || assignee.ID != ws.Agent.ID {
		t.Fatalf("unassigned ticket assignee %+v", assignee)
	}

	assigned := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mailbox.String(), "contact": map[string]string{"email": "customer@example.com"}, "assignee_id": ws.Admin.ID.String()})
	e.Do("POST", "/v1/tickets/"+assigned.ID.String()+"/messages", ws.Agent.As(ws), map[string]any{"kind": "reply", "body_html": "<p>Another reply</p>"}).Want(t, 201)
	runTriggers(t, e, ws.ID)
	if assignee := getTicket(t, e, ws, assigned.ID).Assignee; assignee == nil || assignee.ID != ws.Admin.ID {
		t.Fatalf("assigned ticket assignee %+v", assignee)
	}
}

func TestAutomationAssignsTheAgentWhoReplied(t *testing.T) {
	e, ws := newEnv(t)
	mailbox := addMailbox(t, e, ws)
	// Whoever answers an unowned ticket first takes it.
	take := addAutomation(t, e, ws, jobs.TriggerAgentReplied, 0,
		[]map[string]string{{"field": "assignee_id", "op": "equals", "value": "none"}},
		[]map[string]string{{"type": "assign_replier", "value": ""}})
	// A run about no message has nobody to assign: the action is skipped, the rest runs.
	flag := addAutomation(t, e, ws, jobs.TriggerTicketUpdated, 1,
		[]map[string]string{{"field": "priority", "op": "equals", "value": "high"}},
		[]map[string]string{{"type": "assign_replier", "value": ""}, {"type": "add_tag", "value": "flagged"}})

	tk := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mailbox.String(), "contact": map[string]string{"email": "customer@example.com"}})
	runTriggers(t, e, ws.ID)
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Admin.As(ws), map[string]any{"kind": "note", "body_html": "<p>Looking</p>"}).Want(t, 201)
	runTriggers(t, e, ws.ID)
	if assignee := getTicket(t, e, ws, tk.ID).Assignee; assignee != nil {
		t.Fatalf("a note assigned %+v", assignee)
	}
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Admin.As(ws), map[string]any{"kind": "reply", "body_html": "<p>First reply</p>"}).Want(t, 201)
	runTriggers(t, e, ws.ID)
	if assignee := getTicket(t, e, ws, tk.ID).Assignee; assignee == nil || assignee.ID != ws.Admin.ID {
		t.Fatalf("assignee after the first reply %+v, want the admin who replied", assignee)
	}
	// A later reply by someone else leaves the ticket with whoever took it.
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Agent.As(ws), map[string]any{"kind": "reply", "body_html": "<p>Another reply</p>"}).Want(t, 201)
	runTriggers(t, e, ws.ID)
	if assignee := getTicket(t, e, ws, tk.ID).Assignee; assignee == nil || assignee.ID != ws.Admin.ID {
		t.Fatalf("assignee after another reply %+v", assignee)
	}

	other := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mailbox.String(), "contact": map[string]string{"email": "customer@example.com"}})
	runTriggers(t, e, ws.ID)
	e.Do("PATCH", "/v1/tickets/"+other.ID.String(), ws.Agent.As(ws), map[string]any{"priority": "high"}).Want(t, 200)
	runTriggers(t, e, ws.ID)
	if got := getTicket(t, e, ws, other.ID); got.Assignee != nil || len(got.Tags) != 1 || got.Tags[0].Name != "flagged" {
		t.Fatalf("updated ticket assignee %+v tags %+v", got.Assignee, got.Tags)
	}
	var runs []int64
	e.Scalar(`SELECT array_agg(run_count ORDER BY position) FROM automations WHERE id = ANY($1)`, &runs, []uuid.UUID{take, flag})
	if !slices.Equal(runs, []int64{1, 1}) {
		t.Fatalf("run counts %v", runs)
	}
}

func TestAutomationAssignsOneOfTwoAgentsReplyingAtOnce(t *testing.T) {
	e, ws := newEnv(t)
	mailbox := addMailbox(t, e, ws)
	take := addAutomation(t, e, ws, jobs.TriggerAgentReplied, 0,
		[]map[string]string{{"field": "assignee_id", "op": "equals", "value": "none"}},
		[]map[string]string{{"type": "assign_replier", "value": ""}})
	tk := createTicket(t, e, ws, map[string]any{"channel": "email", "mailbox_id": mailbox.String(), "contact": map[string]string{"email": "both" + "@" + "example.com"}, "kind": "note"})
	runTriggers(t, e, ws.ID)
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Admin.As(ws), map[string]any{"kind": "reply", "body_html": "<p>Mine</p>"}).Want(t, 201)
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Agent.As(ws), map[string]any{"kind": "reply", "body_html": "<p>No, mine</p>"}).Want(t, 201)
	raw := e.Jobs(jobs.TicketTriggerArgs{}.Kind(), ws.ID)
	if len(raw) != 2 {
		t.Fatalf("%d trigger jobs, want 2", len(raw))
	}

	// Another write holds the ticket while both runs start, so neither has committed when
	// the other reads the ticket.
	hold, err := e.D.DB.Pool.Begin(e.Ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer hold.Rollback(e.Ctx)
	var holder int32
	if err := hold.QueryRow(e.Ctx, `SELECT pg_backend_pid() FROM tickets WHERE id = $1 FOR UPDATE`, tk.ID).Scan(&holder); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make([]error, len(raw))
	for i, r := range raw {
		var a jobs.TicketTriggerArgs
		if err := json.Unmarshal(r, &a); err != nil {
			t.Fatal(err)
		}
		wg.Add(1)
		go func() { defer wg.Done(); errs[i] = tickets.RunTrigger(e.Ctx, e.D, a) }()
	}
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		var waiting int
		// The second waiter queues behind the first, so count everyone behind the holder.
		e.Scalar(`WITH RECURSIVE behind(pid) AS (SELECT $1::int UNION
			SELECT a.pid FROM pg_stat_activity a, behind b WHERE b.pid = ANY(pg_blocking_pids(a.pid)))
			SELECT count(*) - 1 FROM behind`, &waiting, holder)
		if waiting == len(raw) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d runs waiting on the ticket, want %d", waiting, len(raw))
		}
	}
	if err := hold.Commit(e.Ctx); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}

	// Whichever run comes first takes the ticket; the other finds it taken.
	var runs, assigned int64
	e.Scalar(`SELECT run_count FROM automations WHERE id = $1`, &runs, take)
	e.Scalar(`SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'assigned'`, &assigned, tk.ID)
	if runs != 1 || assigned != 1 {
		t.Fatalf("the automation ran %d times and assigned %d times, want once: the second reply took the ticket from the first", runs, assigned)
	}
	if a := getTicket(t, e, ws, tk.ID).Assignee; a == nil || (a.ID != ws.Admin.ID && a.ID != ws.Agent.ID) {
		t.Fatalf("assignee %+v, want one of the agents who replied", a)
	}
}

func TestAutomationPhraseLists(t *testing.T) {
	e, ws := newEnv(t)
	// One automation for a list of notification phrases, as a rule brought from another helpdesk.
	closer := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 0,
		[]map[string]string{{"field": "subject", "op": "any", "value": "Your parcel has shipped\n\nnewsletter\ninvoice #"}},
		[]map[string]string{{"type": "set_status", "value": "closed"}, {"type": "add_tag", "value": "auto-closed"}})
	calm := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 1,
		[]map[string]string{{"field": "body", "op": "none", "value": "refund\ncomplaint"}},
		[]map[string]string{{"type": "add_tag", "value": "calm"}})

	notice := createTicket(t, e, ws, map[string]any{"subject": "Our monthly NEWSLETTER", "body_html": "<p>News</p>"})
	refund := createTicket(t, e, ws, map[string]any{"subject": "Where is my parcel?", "body_html": "<p>I want a Refund</p>"})
	runTriggers(t, e, ws.ID)

	tags := func(tk domain.Ticket) []string {
		var out []string
		for _, g := range tk.Tags {
			out = append(out, g.Name)
		}
		slices.Sort(out)
		return out
	}
	if got := getTicket(t, e, ws, notice.ID); got.Status != "closed" || !slices.Equal(tags(got), []string{"auto-closed", "calm"}) {
		t.Fatalf("matching ticket %s %v", got.Status, tags(got))
	}
	if got := getTicket(t, e, ws, refund.ID); got.Status == "closed" || len(got.Tags) != 0 {
		t.Fatalf("other ticket %s %v", got.Status, tags(got))
	}
	var runs []int64
	e.Scalar(`SELECT array_agg(run_count ORDER BY position) FROM automations WHERE id = ANY($1)`, &runs, []uuid.UUID{closer, calm})
	if !slices.Equal(runs, []int64{1, 1}) {
		t.Fatalf("run counts %v", runs)
	}
}

func TestAutomationMatchAny(t *testing.T) {
	e, ws := newEnv(t)
	labels := []map[string]string{{"field": "tag", "op": "equals", "value": "Request"}, {"field": "tag", "op": "equals", "value": "Bug"}}
	anyOf := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 0, labels, []map[string]string{{"type": "set_priority", "value": "high"}})
	e.Exec(`UPDATE automations SET match = 'any' WHERE id = $1`, anyOf)
	addAutomation(t, e, ws, jobs.TriggerTicketCreated, 1, labels, []map[string]string{{"type": "set_severity", "value": "sev1"}})

	tk := func(tags ...string) domain.Ticket {
		t.Helper()
		x := createTicket(t, e, ws, map[string]any{"subject": "Help", "body_html": "<p>Hi</p>", "tags": tags})
		runTriggers(t, e, ws.ID)
		return getTicket(t, e, ws, x.ID)
	}
	if got := tk("Bug"); got.Priority != "high" || got.Severity != nil {
		t.Fatalf("one label: priority %v severity %v", got.Priority, got.Severity)
	}
	if got := tk("Request", "Bug"); got.Priority != "high" || got.Severity == nil || *got.Severity != "sev1" {
		t.Fatalf("both labels: priority %v severity %v", got.Priority, got.Severity)
	}
	if got := tk("Other"); got.Priority == "high" || got.Severity != nil {
		t.Fatalf("no match: priority %v severity %v", got.Priority, got.Severity)
	}
}

func TestAutomationLoopGuard(t *testing.T) {
	e, ws := newEnv(t)
	// Two ticket_updated automations that flip each other forever without a guard.
	a := addAutomation(t, e, ws, jobs.TriggerTicketUpdated, 0,
		[]map[string]string{{"field": "status", "op": "equals", "value": "open"}}, []map[string]string{{"type": "set_status", "value": "pending"}})
	b := addAutomation(t, e, ws, jobs.TriggerTicketUpdated, 1,
		[]map[string]string{{"field": "status", "op": "equals", "value": "pending"}}, []map[string]string{{"type": "set_status", "value": "open"}})
	tk := createTicket(t, e, ws, map[string]any{"kind": "note"})
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"priority": "high"}).Want(t, 200)
	runTriggers(t, e, ws.ID)
	var runs []int64
	e.Scalar(`SELECT array_agg(run_count ORDER BY position) FROM automations WHERE id = ANY($1)`, &runs, []uuid.UUID{a, b})
	if runs[0] != 1 || runs[1] != 1 {
		t.Fatalf("run counts %v: each automation fires once per chain", runs)
	}
	if got := getTicket(t, e, ws, tk.ID); got.Status != "open" {
		t.Fatalf("status %s", got.Status)
	}
}

func TestAutomationDeletesTicket(t *testing.T) {
	e, ws := newEnv(t)
	// Form notifications are deleted, not just closed; the automations after it skip the ticket.
	del := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 0,
		[]map[string]string{{"field": "subject", "op": "contains", "value": "New message from"}},
		[]map[string]string{{"type": "send_reply", "value": "<p>Thanks</p>"}, {"type": "delete_ticket", "value": ""}})
	tag := addAutomation(t, e, ws, jobs.TriggerTicketCreated, 1,
		[]map[string]string{{"field": "body", "op": "not_contains", "value": "zzz"}},
		[]map[string]string{{"type": "add_tag", "value": "seen"}})
	updated := addAutomation(t, e, ws, jobs.TriggerTicketUpdated, 2,
		[]map[string]string{{"field": "subject", "op": "contains", "value": "New message from"}},
		[]map[string]string{{"type": "set_priority", "value": "high"}})

	form := createTicket(t, e, ws, map[string]any{"subject": "New message from Jane", "body_html": "<p>Name: Jane</p>"})
	kept := createTicket(t, e, ws, map[string]any{"subject": "Where is my parcel?", "body_html": "<p>Hello</p>"})
	runTriggers(t, e, ws.ID)

	e.Do("GET", "/v1/tickets/"+form.ID.String(), ws.Agent.As(ws), nil).Want(t, 404)
	var deleted bool
	e.Scalar(`SELECT deleted_at IS NOT NULL FROM tickets WHERE id = $1`, &deleted, form.ID)
	if !deleted {
		t.Fatal("form ticket not deleted")
	}
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'deleted' AND actor_type = 'automation' AND data->>'automation_id' = $2`, form.ID, del.String()); n != 1 {
		t.Fatalf("automation's delete on the timeline %d", n)
	}
	var replies int
	e.Scalar(`SELECT count(*) FROM messages WHERE ticket_id = $1 AND author_type = 'system'`, &replies, form.ID)
	if replies != 0 {
		t.Fatalf("%d automation messages on a deleted ticket", replies)
	}
	if got := getTicket(t, e, ws, kept.ID); len(got.Tags) != 1 || got.Tags[0].Name != "seen" {
		t.Fatalf("other ticket tags %+v", got.Tags)
	}
	var runs []int64
	e.Scalar(`SELECT array_agg(run_count ORDER BY position) FROM automations WHERE id = ANY($1)`, &runs, []uuid.UUID{del, tag, updated})
	if !slices.Equal(runs, []int64{1, 1, 0}) {
		t.Fatalf("run counts %v: nothing runs on a deleted ticket", runs)
	}
}

func TestRoundRobinAndReplies(t *testing.T) {
	e, ws := newEnv(t)
	e.SetSettings(ws, map[string]any{"auto_assign": "round_robin"})
	pool := []uuid.UUID{ws.Owner.ID, ws.Admin.ID, ws.Agent.ID}
	slices.SortFunc(pool, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	var got []uuid.UUID
	for i := 0; i < 4; i++ {
		tk := createTicket(t, e, ws, map[string]any{"kind": "note"})
		runTriggers(t, e, ws.ID)
		a := getTicket(t, e, ws, tk.ID).Assignee
		if a == nil {
			t.Fatal("not assigned")
		}
		got = append(got, a.ID)
	}
	if !slices.Equal(got, append(pool, pool[0])) {
		t.Fatalf("rotation %v want %v", got, pool)
	}
	// With a team, only its members.
	team := addTeam(t, e, ws, ws.Admin.ID)
	tk := createTicket(t, e, ws, map[string]any{"kind": "note", "team_id": team.String()})
	runTriggers(t, e, ws.ID)
	if a := getTicket(t, e, ws, tk.ID).Assignee; a == nil || a.ID != ws.Admin.ID {
		t.Fatalf("team rotation %+v", a)
	}
	// customer_replied notifies the assignee.
	inbound(t, e, ws, tk.ID, "any update?")
	runTriggers(t, e, ws.ID)
	if n := countRows(t, e, `SELECT count(*) FROM notifications WHERE ticket_id = $1 AND type = 'customer_replied' AND user_id = $2`, tk.ID, ws.Admin.ID); n != 1 {
		t.Fatalf("customer_replied notifications %d", n)
	}
	// Viewers are never in the pool.
	if slices.Contains(got, ws.Viewer.ID) {
		t.Fatal("viewer assigned")
	}
}

func TestSkillAssignment(t *testing.T) {
	e, ws := newEnv(t)
	e.SetSettings(ws, map[string]any{"auto_assign": "round_robin"})
	team := addTeam(t, e, ws, ws.Admin.ID, ws.Agent.ID)
	french, billing := ids.New(), ids.New()
	e.Exec(`INSERT INTO skills (id, workspace_id, name) VALUES ($1, $2, 'French'), ($3, $2, 'Billing')`, french, ws.ID, billing)
	// The admin has only one requirement. The agent is the only complete match.
	e.Exec(`INSERT INTO member_skills (workspace_id, user_id, skill_id) VALUES ($1, $2, $3), ($1, $4, $3), ($1, $4, $5)`,
		ws.ID, ws.Admin.ID, french, ws.Agent.ID, billing)

	tid := customerTicket(t, e, ws, domain.NewTicket{Channel: domain.ChannelEmail, TeamID: &team, RequiredSkillIDs: []uuid.UUID{french, billing}})
	got := getTicket(t, e, ws, tid)
	if got.Assignee == nil || got.Assignee.ID != ws.Agent.ID {
		t.Fatalf("skill assignment %+v, want %s", got.Assignee, ws.Agent.ID)
	}
	if len(got.RequiredSkills) != 2 || !slices.ContainsFunc(got.RequiredSkills, func(s domain.TicketSkill) bool { return s.ID == french && s.Name == "French" }) ||
		!slices.ContainsFunc(got.RequiredSkills, func(s domain.TicketSkill) bool { return s.ID == billing && s.Name == "Billing" }) {
		t.Fatalf("ticket requirements %+v", got.RequiredSkills)
	}

	// A team change keeps the requirements of an unassigned ticket. Its sole new-team
	// member lacks Billing, so the normal assignment retry leaves it unassigned.
	noMatch := addTeam(t, e, ws, ws.Admin.ID)
	e.SetSettings(ws, map[string]any{"auto_assign": "none"})
	moved := customerTicket(t, e, ws, domain.NewTicket{Channel: domain.ChannelEmail, TeamID: &team, RequiredSkillIDs: []uuid.UUID{french, billing}})
	if got := getTicket(t, e, ws, moved); got.Assignee != nil {
		t.Fatalf("ticket created without auto assignment %+v", got.Assignee)
	}
	e.Do("PATCH", "/v1/tickets/"+moved.String(), ws.Agent.As(ws), map[string]any{"team_id": noMatch.String()}).Want(t, 200)
	e.SetSettings(ws, map[string]any{"auto_assign": "round_robin"})
	runTriggers(t, e, ws.ID)
	got = getTicket(t, e, ws, moved)
	if got.Assignee != nil || got.TeamID == nil || *got.TeamID != noMatch || len(got.RequiredSkills) != 2 {
		t.Fatalf("after team change %+v", got)
	}

	// No requirements retain the original team-pool round-robin behavior.
	plain := customerTicket(t, e, ws, domain.NewTicket{Channel: domain.ChannelEmail, TeamID: &noMatch})
	plainTicket := getTicket(t, e, ws, plain)
	if plainTicket.Assignee == nil || plainTicket.Assignee.ID != ws.Admin.ID || len(plainTicket.RequiredSkills) != 0 {
		t.Fatalf("ticket without requirements %+v", plainTicket)
	}
}

func TestSkillAssignmentLocksEligibilityUntilAssigned(t *testing.T) {
	e, ws := newEnv(t)
	team := addTeam(t, e, ws, ws.Agent.ID)
	skill := ids.New()
	e.Exec(`INSERT INTO skills (id, workspace_id, name) VALUES ($1, $2, 'French')`, skill, ws.ID)
	e.Exec(`INSERT INTO member_skills (workspace_id, user_id, skill_id) VALUES ($1, $2, $3)`, ws.ID, ws.Agent.ID, skill)

	var ticket domain.Ticket
	if err := e.D.DB.Tx(e.Ctx, func(tx pgx.Tx) error {
		var err error
		ticket, err = domain.CreateTicket(e.Ctx, tx, domain.NewTicket{WorkspaceID: ws.ID, Subject: "Bonjour", Channel: domain.ChannelEmail,
			TeamID: &team, RequiredSkillIDs: []uuid.UUID{skill}})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	assign, err := e.D.DB.Pool.Begin(e.Ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer assign.Rollback(e.Ctx)
	var assignPID int32
	if err := assign.QueryRow(e.Ctx, `SELECT pg_backend_pid()`).Scan(&assignPID); err != nil {
		t.Fatal(err)
	}
	next, err := tickets.PickAssignee(e.Ctx, assign, ws.ID, &team, tickets.AssignRoundRobin, []uuid.UUID{skill})
	if err != nil || next == nil || *next != ws.Agent.ID {
		t.Fatalf("pick assignee %v, %v", next, err)
	}

	remover, err := e.D.DB.Pool.Begin(e.Ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer remover.Rollback(e.Ctx)
	var removerPID int32
	if err := remover.QueryRow(e.Ctx, `SELECT pg_backend_pid()`).Scan(&removerPID); err != nil {
		t.Fatal(err)
	}
	removed := make(chan error, 1)
	go func() {
		if _, err := remover.Exec(e.Ctx, `SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE`, ws.ID); err != nil {
			removed <- err
			return
		}
		if _, err := remover.Exec(e.Ctx, `SELECT 1 FROM skills WHERE workspace_id = $1 AND id = $2 FOR UPDATE`, ws.ID, skill); err != nil {
			removed <- err
			return
		}
		_, err := remover.Exec(e.Ctx, `DELETE FROM member_skills WHERE workspace_id = $1 AND user_id = $2 AND skill_id = $3`, ws.ID, ws.Agent.ID, skill)
		removed <- err
	}()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		var blocked bool
		if err := e.D.DB.Pool.QueryRow(e.Ctx, `SELECT $1 = ANY(pg_blocking_pids($2))`, assignPID, removerPID).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("skill removal did not wait for assignment")
		}
	}
	if _, err := assign.Exec(e.Ctx, `UPDATE tickets SET assignee_id = $3 WHERE workspace_id = $1 AND id = $2`, ws.ID, ticket.ID, *next); err != nil {
		t.Fatal(err)
	}
	if err := assign.Commit(e.Ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
	if err := remover.Commit(e.Ctx); err != nil {
		t.Fatal(err)
	}
	if got := getTicket(t, e, ws, ticket.ID).Assignee; got == nil || got.ID != ws.Agent.ID {
		t.Fatalf("assignment did not commit before removal: %+v", got)
	}
	if n := countRows(t, e, `SELECT count(*) FROM member_skills WHERE workspace_id = $1 AND user_id = $2 AND skill_id = $3`, ws.ID, ws.Agent.ID, skill); n != 0 {
		t.Fatalf("member skill remained after removal: %d", n)
	}
}

func TestRequiredSkillsRespectPrivateTicketVisibility(t *testing.T) {
	e, ws := newEnv(t)
	skill := ids.New()
	e.Exec(`INSERT INTO skills (id, workspace_id, name) VALUES ($1, $2, 'Incident response')`, skill, ws.ID)
	private := addPrivateTeam(t, e, ws, map[uuid.UUID]string{ws.Admin.ID: "lead"})
	var ticket domain.Ticket
	if err := e.D.DB.Tx(e.Ctx, func(tx pgx.Tx) error {
		var err error
		ticket, err = domain.CreateTicket(e.Ctx, tx, domain.NewTicket{WorkspaceID: ws.ID, Subject: "Private incident",
			Channel: domain.ChannelAPI, TeamID: &private, RequiredSkillIDs: []uuid.UUID{skill}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	path := "/v1/tickets/" + ticket.ID.String()
	// A member outside the private team gets no Ticket object, and therefore no skill
	// reference, from either the single-ticket or list path.
	e.Do("GET", path, ws.Agent.As(ws), nil).Want(t, 404)
	var list struct{ Data []domain.Ticket }
	e.Do("GET", "/v1/tickets", ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &list)
	if slices.ContainsFunc(list.Data, func(t domain.Ticket) bool { return t.ID == ticket.ID }) {
		t.Fatalf("private ticket leaked in list: %+v", list.Data)
	}
}

func TestPeriodicJobs(t *testing.T) {
	e, ws := newEnv(t)
	agent := ws.Agent.As(ws)
	snoozed := createTicket(t, e, ws, map[string]any{"status": "pending"})
	e.Do("PATCH", "/v1/tickets/"+snoozed.ID.String(), agent, map[string]any{"snoozed_until": time.Now().Add(time.Hour).Format(time.RFC3339)}).Want(t, 200)
	e.Exec(`UPDATE tickets SET snoozed_until = now() - interval '1 second' WHERE id = $1`, snoozed.ID)
	if err := tickets.WakeSnoozed(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if got := getTicket(t, e, ws, snoozed.ID); got.Status != "open" || got.SnoozedUntil != nil {
		t.Fatalf("woken %+v", got)
	}

	old := createTicket(t, e, ws, map[string]any{"status": "solved"})
	recent := createTicket(t, e, ws, map[string]any{"status": "solved"})
	e.Exec(`UPDATE tickets SET solved_at = now() - interval '8 days' WHERE id = $1`, old.ID)
	e.Exec(`UPDATE tickets SET solved_at = now() - interval '2 days' WHERE id = $1`, recent.ID)
	if err := tickets.AutoClose(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if getTicket(t, e, ws, old.ID).Status != "closed" || getTicket(t, e, ws, recent.ID).Status != "solved" {
		t.Fatal("auto-close by default delay")
	}
	e.SetSettings(ws, map[string]any{"auto_close_days": 1})
	if err := tickets.AutoClose(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if getTicket(t, e, ws, recent.ID).Status != "closed" {
		t.Fatal("auto-close with configured delay")
	}
	never := createTicket(t, e, ws, map[string]any{"status": "solved"})
	e.Exec(`UPDATE tickets SET solved_at = now() - interval '90 days' WHERE id = $1`, never.ID)
	e.SetSettings(ws, map[string]any{"auto_close_days": 0})
	if err := tickets.AutoClose(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if getTicket(t, e, ws, never.ID).Status != "solved" {
		t.Fatal("auto-close disabled")
	}

	stale, fresh := ids.New(), ids.New()
	key := "workspaces/" + ws.ID.String() + "/attachments/" + stale.String()
	if err := e.D.Storage.Put(e.Ctx, key, strings.NewReader("abc"), 3, "text/plain"); err != nil {
		t.Fatal(err)
	}
	e.Exec(`INSERT INTO attachments (id, workspace_id, filename, size_bytes, storage_key, created_at) VALUES ($1, $2, 'a', 3, $3, now() - interval '25 hours')`, stale, ws.ID, key)
	e.Exec(`INSERT INTO attachments (id, workspace_id, filename, size_bytes, storage_key) VALUES ($1, $2, 'b', 3, 'x')`, fresh, ws.ID)
	if err := tickets.PurgeAttachments(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if n := countRows(t, e, `SELECT count(*) FROM attachments WHERE id = ANY($1)`, []uuid.UUID{stale, fresh}); n != 1 {
		t.Fatalf("attachments left %d", n)
	}
	// An image an article or changelog entry shows stays, however old its upload.
	inArticle, inEntry := ids.New(), ids.New()
	for _, id := range []uuid.UUID{inArticle, inEntry} {
		e.Exec(`INSERT INTO attachments (id, workspace_id, filename, size_bytes, storage_key, created_at) VALUES ($1, $2, 'i.png', 3, 'x', now() - interval '25 hours')`, id, ws.ID)
	}
	e.Exec(`INSERT INTO kb_articles (workspace_id, title, slug, body_html) VALUES ($1, 'A', 'a', $2)`, ws.ID,
		`<p><img src="http://api.test/v1/attachments/`+inArticle.String()+`?exp=1&amp;sig=x"></p>`)
	e.Exec(`INSERT INTO changelog_entries (workspace_id, title, slug, body_html) VALUES ($1, 'C', 'c', $2)`, ws.ID,
		`<img src="/v1/attachments/`+inEntry.String()+`">`)
	if err := tickets.PurgeAttachments(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if n := countRows(t, e, `SELECT count(*) FROM attachments WHERE id = ANY($1)`, []uuid.UUID{inArticle, inEntry}); n != 2 {
		t.Fatalf("article images left %d", n)
	}
	if _, err := e.D.Storage.Get(e.Ctx, key); err == nil {
		t.Fatal("object not removed")
	}
}

var csatLink = regexp.MustCompile(`/csat#t=([A-Za-z0-9_-]+)&score=$`)

func TestCSAT(t *testing.T) {
	e, ws := newEnv(t)
	e.SetSettings(ws, map[string]any{"csat_enabled": true, "brand_color": "#0A0A0A",
		"status_labels": map[string]any{"solved": map[string]any{"label": "Closed"}, "closed": map[string]any{"hidden": true}}})
	e.Exec(`UPDATE brands SET name = 'Margin Help', color = '#2563EB' WHERE workspace_id = $1`, ws.ID)
	tk := createTicket(t, e, ws, map[string]any{"contact": map[string]any{"email": "rate@example.com"}})
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"status": "solved"}).Want(t, 200)
	mails := e.Jobs(jobs.SendTicketEmailArgs{}.Kind(), ws.ID)
	if len(mails) != 1 {
		t.Fatalf("csat mails %d", len(mails))
	}
	var mail jobs.SendTicketEmailArgs
	_ = json.Unmarshal(mails[0], &mail)
	// The brand's survey email, filled when it goes out (internal/email tests what it reads).
	m := csatLink.FindStringSubmatch(mail.SurveyURL)
	if m == nil || !mail.AutoGenerated || !mail.Template || !strings.HasPrefix(mail.SurveyURL, "http://app.test/csat#t=") ||
		mail.Subject != "How did we do?" || !strings.Contains(mail.HTML, "{{ survey }}") {
		t.Fatalf("mail %+v", mail)
	}
	token := m[1]
	if n := countRows(t, e, `SELECT count(*) FROM tickets WHERE id = $1 AND csat_token_hash IS NOT NULL`, tk.ID); n != 1 {
		t.Fatal("token not stored")
	}
	var stored []byte
	e.Scalar(`SELECT csat_token_hash FROM tickets WHERE id = $1`, &stored, tk.ID)
	if strings.Contains(string(stored), token) {
		t.Fatal("token stored in plain")
	}
	// Re-solving within a day sends nothing new.
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"status": "open"}).Want(t, 200)
	e.Do("PATCH", "/v1/tickets/"+tk.ID.String(), ws.Agent.As(ws), map[string]any{"status": "solved"}).Want(t, 200)
	if n := len(e.Jobs(jobs.SendTicketEmailArgs{}.Kind(), ws.ID)); n != 0 {
		t.Fatalf("duplicate csat mails %d", n)
	}

	var view struct {
		WorkspaceName string `json:"workspace_name"`
		Ticket        struct{ Number int64 }
		Score         *int
		Comment       string
		Locale        string
		LocaleFixed   bool `json:"locale_fixed"`
	}
	e.Do("POST", "/v1/public/csat/survey", hdtest.Auth{}, map[string]any{"token": token}).Want(t, 200).JSON(t, &view)
	if view.Score != nil || view.Ticket.Number != tk.Number || view.LocaleFixed {
		t.Fatalf("view %+v", view)
	}
	// A fixed language without a language set fixes nothing.
	e.Exec(`UPDATE workspaces SET settings = settings || '{"locale_fixed": true}' WHERE id = $1`, ws.ID)
	e.Do("POST", "/v1/public/csat/survey", hdtest.Auth{}, map[string]any{"token": token}).Want(t, 200).JSON(t, &view)
	if view.LocaleFixed {
		t.Fatalf("fixed without a locale %+v", view)
	}
	e.Exec(`UPDATE workspaces SET settings = settings || '{"locale": "tr"}' WHERE id = $1`, ws.ID)
	e.Do("POST", "/v1/public/csat/survey", hdtest.Auth{}, map[string]any{"token": token}).Want(t, 200).JSON(t, &view)
	if view.Locale != "tr" || !view.LocaleFixed {
		t.Fatalf("fixed %+v", view)
	}
	e.Do("POST", "/v1/public/csat/rating", hdtest.Auth{}, map[string]any{"token": token, "score": 6}).Want(t, 422)
	e.Do("POST", "/v1/public/csat/rating", hdtest.Auth{}, map[string]any{"token": token, "score": 4, "comment": "<b>Quick</b> help"}).Want(t, 200).JSON(t, &view)
	if view.Score == nil || *view.Score != 4 || view.Comment != "Quick help" {
		t.Fatalf("answered %+v", view)
	}
	got := getTicket(t, e, ws, tk.ID)
	if got.CSAT == nil || got.CSAT.Score != 4 {
		t.Fatalf("ticket csat %+v", got.CSAT)
	}
	if n := countRows(t, e, `SELECT count(*) FROM activities WHERE ticket_id = $1 AND type = 'csat_received'`, tk.ID); n != 1 {
		t.Fatalf("csat activities %d", n)
	}
	e.Do("POST", "/v1/public/csat/survey", hdtest.Auth{}, map[string]any{"token": strings.Repeat("x", 43)}).Want(t, 404)
	e.Exec(`UPDATE tickets SET csat_requested_at = now() - interval '31 days' WHERE id = $1`, tk.ID)
	e.Do("POST", "/v1/public/csat/survey", hdtest.Auth{}, map[string]any{"token": token}).Want(t, 404)

	// A brand's own survey email is the one that goes out.
	e.Exec(`INSERT INTO email_templates (workspace_id, brand_id, kind, subject, body_html)
		SELECT workspace_id, id, 'csat', 'Rate us', '<p>Rate {{ team.name }}</p>{{ survey }}' FROM brands WHERE workspace_id = $1`, ws.ID)
	tt := createTicket(t, e, ws, map[string]any{"contact": map[string]any{"email": "team@example.com"}})
	e.Do("PATCH", "/v1/tickets/"+tt.ID.String(), ws.Agent.As(ws), map[string]any{"status": "solved"}).Want(t, 200)
	teamMails := e.Jobs(jobs.SendTicketEmailArgs{}.Kind(), ws.ID)
	if len(teamMails) != 1 {
		t.Fatalf("custom csat mails %d", len(teamMails))
	}
	var teamMail jobs.SendTicketEmailArgs
	_ = json.Unmarshal(teamMails[0], &teamMail)
	if teamMail.Subject != "Rate us" || teamMail.HTML != "<p>Rate {{ team.name }}</p>{{ survey }}" {
		t.Fatalf("custom csat %+v", teamMail)
	}

	e.SetSettings(ws, map[string]any{"csat_enabled": false})
	tk2 := createTicket(t, e, ws, map[string]any{"contact": map[string]any{"email": "quiet@example.com"}})
	e.Do("PATCH", "/v1/tickets/"+tk2.ID.String(), ws.Agent.As(ws), map[string]any{"status": "solved"}).Want(t, 200)
	if n := len(e.Jobs(jobs.SendTicketEmailArgs{}.Kind(), ws.ID)); n != 0 {
		t.Fatal("survey sent while disabled")
	}
}

func TestReportsAndSearch(t *testing.T) {
	e, ws := newEnv(t)
	e.SetSettings(ws, map[string]any{"timezone": "Europe/Budapest"})
	mb := addMailbox(t, e, ws)
	a := createTicket(t, e, ws, map[string]any{"subject": "Shipping delay", "assignee_id": ws.Agent.ID.String(), "kind": "note"})
	b := createTicket(t, e, ws, map[string]any{"subject": "Shipping label", "mailbox_id": mb.String(), "contact": map[string]any{"email": "shipper@example.com", "name": "Sam Shipper"}})
	c := createTicket(t, e, ws, map[string]any{"subject": "Old one", "kind": "note"})
	e.Exec(`UPDATE tickets SET created_at = now() - interval '2 hours', first_responded_at = now() - interval '1 hour', solved_at = now(), status = 'solved', csat_score = 5 WHERE id = $1`, a.ID)
	e.Exec(`UPDATE tickets SET created_at = now() - interval '4 hours', first_responded_at = now() - interval '1 hour' WHERE id = $1`, b.ID)
	e.Exec(`UPDATE tickets SET created_at = now() - interval '60 days' WHERE id = $1`, c.ID)
	e.Exec(`INSERT INTO activities (id, workspace_id, ticket_id, actor_type, type, data) VALUES ($1, $2, $3, 'system', 'sla_breached', '{"kind":"resolution"}')`, ids.New(), ws.ID, b.ID)

	var o tickets.ReportOverview
	e.Do("GET", "/v1/reports/overview", ws.Viewer.As(ws), nil).Want(t, 200).JSON(t, &o)
	if o.Created != 2 || o.Solved != 1 || o.OpenNow != 2 || o.CSATCount != 1 || o.CSATAvg == nil || *o.CSATAvg != 5 || o.SLABreached != 1 {
		t.Fatalf("overview %+v", o)
	}
	if o.FirstResponseP50Minutes == nil || *o.FirstResponseP50Minutes != 120 || o.ResolutionP50Minutes == nil || *o.ResolutionP50Minutes != 120 {
		t.Fatalf("p50 %v %v", o.FirstResponseP50Minutes, o.ResolutionP50Minutes)
	}
	if len(o.ByDay) < 30 || o.ByChannel["email"] != 1 || o.ByChannel["api"] != 1 || o.ByChannel["chat"] != 0 {
		t.Fatalf("by_day %d by_channel %v", len(o.ByDay), o.ByChannel)
	}
	total := 0
	for _, d := range o.ByDay {
		total += d.Created
	}
	if total != 2 {
		t.Fatalf("by_day created %d", total)
	}
	// by_agent is personal: the viewer holds no ticket and gets no row, an admin the agent's.
	if len(o.ByAgent) != 0 {
		t.Fatalf("viewer by_agent %+v", o.ByAgent)
	}
	e.Do("GET", "/v1/reports/overview", ws.Admin.As(ws), nil).Want(t, 200).JSON(t, &o)
	if len(o.ByAgent) != 1 || o.ByAgent[0].User.ID != ws.Agent.ID || o.ByAgent[0].Solved != 1 {
		t.Fatalf("by_agent %+v", o.ByAgent)
	}
	today := time.Now().In(mustLoc("Europe/Budapest")).Format("2006-01-02")
	e.Do("GET", "/v1/reports/overview?from="+today+"&to="+today, ws.Viewer.As(ws), nil).Want(t, 200).JSON(t, &o)
	if len(o.ByDay) != 1 || o.ByDay[0].Date != today {
		t.Fatalf("one day %+v", o.ByDay)
	}
	e.Do("GET", "/v1/reports/overview?from=2026-02-01&to=2026-01-01", ws.Viewer.As(ws), nil).Want(t, 422)
	e.Do("GET", "/v1/reports/overview?from=yesterday", ws.Viewer.As(ws), nil).Want(t, 422)

	// Search: five of each kind; another workspace's rows never appear.
	e.Exec(`INSERT INTO kb_articles (id, workspace_id, title, slug, body_html, status) VALUES ($1, $2, 'Shipping times', 'shipping-times', '<p>days</p>', 'published')`, ids.New(), ws.ID)
	e.Exec(`INSERT INTO wiki_pages (id, workspace_id, title, body_html) VALUES ($1, $2, 'Shipping carriers', '<p>Which carrier for what</p>')`, ids.New(), ws.ID)
	other := e.NewWorkspace()
	e.Exec(`INSERT INTO wiki_pages (id, workspace_id, title) VALUES ($1, $2, 'Shipping elsewhere')`, ids.New(), other.ID)
	createTicket(t, e, other, map[string]any{"subject": "Shipping everywhere"})
	var res tickets.SearchResults
	e.Do("GET", "/v1/search?q=shipping", ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &res)
	if len(res.Tickets) != 2 || len(res.Contacts) != 0 || len(res.Articles) != 1 || len(res.WikiPages) != 1 {
		t.Fatalf("search %d %d %d %d", len(res.Tickets), len(res.Contacts), len(res.Articles), len(res.WikiPages))
	}
	e.Do("GET", "/v1/search?q=ship", ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &res)
	if len(res.Tickets) != 2 || len(res.Contacts) != 1 {
		t.Fatalf("prefix search %d %d", len(res.Tickets), len(res.Contacts))
	}
	key := e.APIKey(ws, auth.ScopeKBRead)
	e.Do("GET", "/v1/search?q=shipping", hdtest.Auth{Bearer: key}, nil).Want(t, 200).JSON(t, &res)
	if len(res.Tickets) != 0 || len(res.Contacts) != 0 || len(res.Articles) != 1 || len(res.WikiPages) != 0 {
		t.Fatalf("scoped search %+v", res)
	}
	// Knowledge base scopes don't reach the wiki, nor does an AI client's grant without wiki:read.
	e.Do("GET", "/v1/search?q=shipping", hdtest.Auth{Bearer: e.APIKey(ws, auth.ScopeKBRead, auth.ScopeKBWrite)}, nil).Want(t, 200).JSON(t, &res)
	if len(res.Articles) != 1 || len(res.WikiPages) != 0 {
		t.Fatalf("kb key search %+v", res)
	}
	grant := &auth.Principal{Kind: auth.KindUser, UserID: ws.Viewer.ID, WorkspaceID: ws.ID, Role: auth.RoleViewer,
		GrantID: uuid.New(), Scopes: []string{auth.ScopeTicketsRead, auth.ScopeKBRead}}
	if got, err := tickets.Search(e.Ctx, e.D.DB.Pool, grant, "shipping", nil); err != nil || len(got.Articles) != 1 || len(got.WikiPages) != 0 {
		t.Fatalf("grant search %v %+v", err, got)
	}
	grant.Scopes = append(grant.Scopes, auth.ScopeWikiRead)
	if got, err := tickets.Search(e.Ctx, e.D.DB.Pool, grant, "shipping", nil); err != nil || len(got.WikiPages) != 1 {
		t.Fatalf("grant with wiki:read %v %+v", err, got)
	}
	e.Do("GET", "/v1/search?q=shipping", hdtest.Auth{Bearer: e.APIKey(ws, auth.ScopeWikiRead)}, nil).Want(t, 200).JSON(t, &res)
	if len(res.Articles) != 0 || len(res.WikiPages) != 1 || res.WikiPages[0].Title != "Shipping carriers" {
		t.Fatalf("wiki search %+v", res)
	}
	e.Do("GET", "/v1/search?q=shipping", hdtest.Auth{Bearer: e.APIKey(ws, auth.ScopeRealtime)}, nil).Want(t, 403)
	e.Do("GET", "/v1/search", ws.Agent.As(ws), nil).Want(t, 422)
}

func mustLoc(name string) *time.Location {
	l, err := time.LoadLocation(name)
	if err != nil {
		panic(err)
	}
	return l
}

func TestSkillAssignmentSkipsBusyRemoval(t *testing.T) {
	e, ws := newEnv(t)
	team := addTeam(t, e, ws, ws.Agent.ID)
	skill := ids.New()
	e.Exec(`INSERT INTO skills(id,workspace_id,name) VALUES($1,$2,'French')`, skill, ws.ID)
	e.Exec(`INSERT INTO member_skills(workspace_id,user_id,skill_id) VALUES($1,$2,$3)`, ws.ID, ws.Agent.ID, skill)
	remover, err := e.D.DB.Pool.Begin(e.Ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer remover.Rollback(e.Ctx)
	if _, err := remover.Exec(e.Ctx, `DELETE FROM member_skills WHERE workspace_id=$1 AND user_id=$2 AND skill_id=$3`, ws.ID, ws.Agent.ID, skill); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(e.Ctx, 3*time.Second)
	defer cancel()
	assign, err := e.D.DB.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer assign.Rollback(e.Ctx)
	next, err := tickets.PickAssignee(ctx, assign, ws.ID, &team, tickets.AssignRoundRobin, []uuid.UUID{skill})
	if err != nil || next != nil {
		t.Fatalf("busy removal must not assign or wait: next=%v err=%v", next, err)
	}
	if err := assign.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	remover.Rollback(e.Ctx)
	if err := e.D.DB.Tx(e.Ctx, func(tx pgx.Tx) error {
		next, err := tickets.PickAssignee(e.Ctx, tx, ws.ID, &team, tickets.AssignRoundRobin, []uuid.UUID{skill})
		if err != nil {
			return err
		}
		if next == nil || *next != ws.Agent.ID {
			t.Fatalf("rolled back removal lost eligibility: %v", next)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
