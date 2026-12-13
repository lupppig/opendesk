package ai

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/ids"
)

// written counts the rows a real email answer would leave: tickets, messages, contacts,
// suggested replies, handled messages, activities and queued sends.
func (e *env) written() int {
	e.T.Helper()
	return e.count(`SELECT (SELECT count(*) FROM tickets WHERE workspace_id = $1) + (SELECT count(*) FROM messages WHERE workspace_id = $1)
		+ (SELECT count(*) FROM contacts WHERE workspace_id = $1) + (SELECT count(*) FROM ai_suggested_replies WHERE workspace_id = $1)
		+ (SELECT count(*) FROM ai_widget_answers WHERE workspace_id = $1) + (SELECT count(*) FROM activities WHERE workspace_id = $1)
		+ (SELECT count(*) FROM river_job WHERE args->>'workspace_id' = $1::text)`, e.WS.ID)
}

func TestPlaygroundEmail(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	art := e.article("Reset your password", "<p>To reset your password, open the sign-in page and choose Forgot password.</p>", "published")
	if err := e.S.Index(e.Ctx, e.WS.ID, "article", art); err != nil {
		t.Fatal(err)
	}
	send := e.emailMailbox("send")
	email := func(mailbox uuid.UUID, from string) map[string]any {
		return map[string]any{"mailbox_id": mailbox.String(), "from_name": "Jane Doe", "from_email": from,
			"subject": "Password", "body": "How do I reset my password?"}
	}
	path := "/v1/ai/agent/playground/email"
	e.Do("POST", path, e.agent(), email(send, customerEmail())).Want(t, 403)
	e.Do("POST", path, e.admin(), email(ids.New(), customerEmail())).Want(t, 404)
	e.Do("POST", path, e.admin(), email(send, "not an address")).Want(t, 422)

	// The reply as it would be sent: the mailbox's bot, its From name and the brand layout.
	// Nothing is sent and nothing but the usage is written.
	before := e.written()
	from := customerEmail()
	var out PlaygroundEmailOutput
	e.Do("POST", path, e.admin(), email(send, from)).Want(t, 200).JSON(t, &out)
	if out.Outcome != "send" || out.Mode != "send" || !out.MailboxOn || out.Reason != "" || out.Email == nil || len(out.Sources) != 1 || out.USD <= 0 {
		t.Fatalf("%+v", out)
	}
	m := out.Email
	if !strings.Contains(m.HTML, "sign-in page") || strings.Contains(m.HTML, "[1]") || !strings.Contains(m.HTML, "<html") ||
		m.FromName != "Ollie at Acme Support" || m.To != from || m.Subject != "Re: Password" || !strings.HasPrefix(m.FromEmail, "support-") {
		t.Fatalf("email %+v", m)
	}
	if sys, _ := json.Marshal(e.F.last()["system"]); !strings.Contains(string(sys), "support email") {
		t.Fatal("email prompt not used")
	}
	if !strings.Contains(userText(e.F.last()), "verified: false") {
		t.Fatal("sender treated as verified")
	}
	if n := e.written(); n != before {
		t.Fatalf("the dry run wrote %d rows", n-before)
	}
	if n := e.count(`SELECT count(*) FROM ai_usage WHERE workspace_id = $1 AND feature = 'playground' AND ticket_id IS NULL`, e.WS.ID); n != 1 {
		t.Fatalf("usage %d", n)
	}

	// Draft mode leaves it for a teammate; a mailbox with email answers off answers the same
	// way, saying so.
	e.Do("POST", path, e.admin(), email(e.emailMailbox("draft"), customerEmail())).Want(t, 200).JSON(t, &out)
	if out.Outcome != "draft" || out.Email == nil || !out.MailboxOn {
		t.Fatalf("draft %+v", out)
	}
	e.Do("POST", path, e.admin(), email(e.emailMailbox(""), customerEmail())).Want(t, 200).JSON(t, &out)
	if out.Outcome != "draft" || out.MailboxOn {
		t.Fatalf("off %+v", out)
	}

	// A handoff sends nothing, with the agent's reason.
	e.F.queue("email", `@tool handoff_to_human {"reason":"Needs a refund decision"}`)
	e.Do("POST", path, e.admin(), email(send, customerEmail())).Want(t, 200).JSON(t, &out)
	if out.Outcome != "handoff" || out.Reason != "agent" || out.HandoffReason != "Needs a refund decision" || out.Email != nil {
		t.Fatalf("handoff %+v", out)
	}

	// Silent, with the reason, and without a model call.
	silent := func(body map[string]any, reason string) {
		t.Helper()
		calls := e.F.calls()
		var got PlaygroundEmailOutput
		e.Do("POST", path, e.admin(), body).Want(t, 200).JSON(t, &got)
		if got.Outcome != "silent" || got.Reason != reason || got.Email != nil || e.F.calls() != calls {
			t.Fatalf("want silent %s, got %+v", reason, got)
		}
	}
	silent(email(send, "no-reply@shop.test"), "automatic")
	ooo := email(send, customerEmail())
	ooo["subject"] = "Out of office: back Monday"
	silent(ooo, "automatic")
	silent(email(send, e.WS.Agent.Email), "own_address")
	e.settings(map[string]any{"enabled": false})
	silent(email(send, customerEmail()), "ai_off")
	if n := e.written(); n != before {
		t.Fatalf("the dry runs wrote %d rows", n-before)
	}
}

// actionToolbox is a shop with a read-only lookup, a confirm action, an action that runs
// without asking, and opendesk's own reply tool, which can write to customers.
type actionToolbox struct {
	server uuid.UUID
	mu     sync.Mutex
	calls  []string
}

func (f *actionToolbox) Tools(context.Context, uuid.UUID, bool) ([]AgentTool, error) {
	obj := map[string]any{"type": "object", "properties": map[string]any{"id": map[string]any{"type": "string"}}, "required": []any{"id"}}
	return []AgentTool{
		{ServerID: f.server, ServerSlug: "shop", Name: "get_order", Title: "Get order", Schema: obj, ReadOnly: true},
		{ServerID: f.server, ServerSlug: "shop", Name: "cancel_order", Title: "Cancel order", Schema: obj, Confirm: true},
		{ServerID: f.server, ServerSlug: "shop", Name: "refund_order", Title: "Refund order", Schema: obj},
		{ServerID: f.server, ServerSlug: "opendesk", Name: "reply_to_ticket", Title: "Reply to a ticket", Schema: obj, MessagesCustomer: true},
	}, nil
}

func (f *actionToolbox) Call(_ context.Context, _, _ uuid.UUID, tool string, _ json.RawMessage, _ AgentVisitor) (string, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, tool)
	return "done", false, nil
}

func (f *actionToolbox) called() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

func TestPlaygroundRunActions(t *testing.T) {
	e := newEnv(t, opts{billing: true})
	tb := &actionToolbox{server: uuid.New()}
	e.S.SetToolbox(tb)
	t.Cleanup(func() { e.S.SetToolbox(nil) })
	path := "/v1/ai/agent/playground"
	msgs := []any{map[string]any{"role": "visitor", "text": "Refund order 9"}}
	audits := func() int {
		return e.count(`SELECT count(*) FROM audit_logs WHERE workspace_id = $1 AND action = 'ai.playground_action' AND actor_user_id = $2`, e.WS.ID, e.WS.Admin.ID)
	}

	// Off (the default): an action is shown, never run.
	var out PlaygroundOutput
	e.F.queue("widget", `@tool shop__refund_order {"id":"9"}`)
	e.Do("POST", path, e.admin(), map[string]any{"messages": msgs}).Want(t, 200).JSON(t, &out)
	if out.Action == nil || out.Action.Tool != "Refund order" || out.Action.Key != "" || len(tb.called()) != 0 || len(out.RanForReal) != 0 {
		t.Fatalf("%+v calls %v", out, tb.called())
	}

	// Only an admin signed in as a person may switch it on; confirm needs the switch.
	on := map[string]any{"messages": msgs, "run_actions": true}
	e.Do("POST", path, e.agent(), on).Want(t, 403)
	key := e.APIKey(e.WS, "settings:read", "settings:write")
	e.Do("POST", path, hdtest.Auth{Bearer: key}, on).Want(t, 403)
	e.Do("POST", path, e.admin(), map[string]any{"messages": msgs,
		"confirm": map[string]any{"tool": "shop__cancel_order", "args": map[string]any{"id": "9"}, "decision": "confirm"}}).Want(t, 422)
	if len(tb.called()) != 0 || audits() != 0 {
		t.Fatal("ran without the switch")
	}

	// On: a tool set to run without asking runs, audit-logged.
	e.F.queue("widget", `@tool shop__refund_order {"id":"9"}`, "Refunded.")
	e.Do("POST", path, e.admin(), on).Want(t, 200).JSON(t, &out)
	if c := tb.called(); len(c) != 1 || c[0] != "refund_order" || out.Action != nil || len(out.RanForReal) != 1 || out.RanForReal[0] != "Refund order" {
		t.Fatalf("%+v calls %v", out, c)
	}
	if audits() != 1 {
		t.Fatalf("audits %d", audits())
	}

	// A confirm tool stops at its card, with what the tester needs to confirm it; confirming
	// runs it and the agent continues with the result.
	e.F.queue("widget", `Confirm below.
@tool shop__cancel_order {"id":"9","_summary":"Cancel order 9"}`)
	e.Do("POST", path, e.admin(), on).Want(t, 200).JSON(t, &out)
	if a := out.Action; a == nil || a.Key != "shop__cancel_order" || string(a.Args) != `{"id":"9"}` || a.Customer || len(tb.called()) != 1 {
		t.Fatalf("%+v", out.Action)
	}
	e.F.queue("widget", "Your order is cancelled.")
	e.Do("POST", path, e.admin(), map[string]any{"messages": msgs, "run_actions": true,
		"confirm": map[string]any{"tool": out.Action.Key, "args": map[string]any{"id": "9"}, "decision": "confirm"}}).Want(t, 200).JSON(t, &out)
	if c := tb.called(); len(c) != 2 || c[1] != "cancel_order" || !strings.Contains(out.TextHTML, "cancelled") || len(out.RanForReal) != 1 {
		t.Fatalf("%+v calls %v", out, c)
	}
	if !strings.Contains(userText(e.F.last()), `status="confirmed"`) {
		t.Fatal("the result did not reach the agent")
	}
	if audits() != 2 {
		t.Fatalf("audits %d", audits())
	}
	// Declining runs nothing.
	e.Do("POST", path, e.admin(), map[string]any{"messages": msgs, "run_actions": true,
		"confirm": map[string]any{"tool": "shop__cancel_order", "args": map[string]any{"id": "9"}, "decision": "decline"}}).Want(t, 200)
	if len(tb.called()) != 2 || !strings.Contains(userText(e.F.last()), `status="declined"`) {
		t.Fatal("declined action ran")
	}

	// Anything that can write to a customer stays a preview with the switch on, and cannot
	// be confirmed.
	e.F.queue("widget", `@tool opendesk__reply_to_ticket {"id":"9"}`)
	e.Do("POST", path, e.admin(), on).Want(t, 200).JSON(t, &out)
	if a := out.Action; a == nil || !a.Customer || a.Key != "" || len(a.Args) != 0 || len(tb.called()) != 2 {
		t.Fatalf("%+v calls %v", out.Action, tb.called())
	}
	e.Do("POST", path, e.admin(), map[string]any{"messages": msgs, "run_actions": true,
		"confirm": map[string]any{"tool": "opendesk__reply_to_ticket", "args": map[string]any{"id": "9"}, "decision": "confirm"}}).Want(t, 422)
	if len(tb.called()) != 2 || audits() != 2 {
		t.Fatal("a customer-facing tool ran")
	}
}
