package resources_test

import (
	"testing"

	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/helpdesk/resources"
)

// Duration conditions go on the time trigger alone, and a time automation needs one with gt;
// its conditions all hold (match any is refused); assign_user takes "none" to take the
// assignee off.
func TestTimeAutomationValidation(t *testing.T) {
	e := hdtest.New(t, resources.Register)
	ws := e.NewWorkspace()
	ad := ws.Admin.As(ws)
	actions := []map[string]string{{"type": "set_status", "value": "open"}, {"type": "assign_user", "value": "none"}}
	post := func(trigger string, conds ...map[string]string) *hdtest.Resp {
		return e.Do("POST", "/v1/automations", ad, map[string]any{"name": "Reopen", "trigger": trigger, "conditions": conds, "actions": actions})
	}
	pending := map[string]string{"field": "status", "op": "equals", "value": "pending"}
	for i, c := range []map[string]string{
		{"field": "hours_since_update", "op": "lt", "value": "72"},     // no "more than"
		{"field": "hours_since_update", "op": "gt", "value": "0"},      // under an hour
		{"field": "hours_since_update", "op": "gt", "value": "8761"},   // over a year
		{"field": "hours_since_update", "op": "gt", "value": "1.5"},    // not whole hours
		{"field": "hours_since_update", "op": "equals", "value": "72"}, // not gt or lt
	} {
		if r := post("time", pending, c); r.Status != 422 {
			t.Errorf("bad[%d]: status %d %s", i, r.Status, r.Body)
		}
	}
	post("time", pending).Want(t, 422)
	post("time", pending, map[string]string{"field": "hours_since_update", "op": "gt", "value": "72"},
		map[string]string{"field": "ai_decide", "op": "gt", "value": "0.7", "question": "Is the customer upset?"}).Want(t, 422)
	post("ticket_created", map[string]string{"field": "hours_since_update", "op": "gt", "value": "72"}).Want(t, 422)
	e.Do("POST", "/v1/automations", ad, map[string]any{"name": "Reopen", "trigger": "time", "match": "any", "actions": actions,
		"conditions": []map[string]string{pending, {"field": "hours_since_update", "op": "gt", "value": "72"}}}).Want(t, 422)

	var a automation
	post("time", pending, map[string]string{"field": "hours_since_status", "op": "gt", "value": " 72 "},
		map[string]string{"field": "hours_since_customer_reply", "op": "lt", "value": "720"}).Want(t, 201).JSON(t, &a)
	if len(a.Conditions) != 3 || a.Conditions[1]["value"] != "72" || a.Actions[1]["value"] != "none" {
		t.Fatalf("stored %+v %+v", a.Conditions, a.Actions)
	}
}
