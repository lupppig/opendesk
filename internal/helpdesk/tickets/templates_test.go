package tickets_test

import (
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
)

func TestRepliesFillTemplates(t *testing.T) {
	e, ws := newEnv(t)
	e.Exec(`UPDATE members SET title = 'Support lead', signature_html = '<p>{{ agent.first_name }} from {{ team.name }}</p>' WHERE workspace_id = $1 AND user_id = $2`,
		ws.ID, ws.Agent.ID)
	var agentName string
	e.Scalar(`SELECT name FROM users WHERE id = $1`, &agentName, ws.Agent.ID)
	first, _, _ := strings.Cut(agentName, " ")
	tk := createTicket(t, e, ws, map[string]any{"contact": map[string]any{"email": "rita@example.com", "name": "Rita Moreno"}, "kind": "note"})

	var msg domain.Message
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Agent.As(ws), map[string]any{"kind": "reply",
		"body_html": `<p>Hi {{ contact.first_name }}, {{ agent.first_name }} ({{ agent.title | downcase }}) on #{{ticket.number}}. <a href="{{ brand.help_center_url | default: 'https://help.example.com' }}">Help</a> {{ not.a_variable }}</p>`}).
		Want(t, 201).JSON(t, &msg)
	want := "Hi Rita, " + first + " (support lead) on #"
	if !strings.Contains(msg.BodyHTML, want) || !strings.Contains(msg.BodyHTML, `href="https://help.example.com"`) ||
		!strings.Contains(msg.BodyHTML, "{{ not.a_variable }}") || !strings.Contains(msg.BodyText, want) {
		t.Fatalf("reply %q / %q", msg.BodyHTML, msg.BodyText)
	}
	// Notes are never filled.
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Agent.As(ws), map[string]any{"kind": "note", "body_html": "<p>{{ contact.first_name }}</p>"}).
		Want(t, 201).JSON(t, &msg)
	if !strings.Contains(msg.BodyHTML, "{{ contact.first_name }}") {
		t.Fatalf("note filled: %q", msg.BodyHTML)
	}

	var vars struct {
		Values        map[string]string `json:"values"`
		SignatureHTML string            `json:"signature_html"`
	}
	e.Do("GET", "/v1/tickets/"+tk.ID.String()+"/variables", ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &vars)
	if vars.Values["contact.name"] != "Rita Moreno" || vars.Values["agent.title"] != "Support lead" || vars.SignatureHTML != "<p>"+first+" from "+vars.Values["team.name"]+"</p>" {
		t.Fatalf("variables %+v", vars)
	}
	e.Do("GET", "/v1/tickets/"+tk.ID.String()+"/variables", ws.Viewer.As(ws), nil).Want(t, 403)

	var rendered struct {
		BodyHTML string `json:"body_html"`
	}
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/render", ws.Agent.As(ws),
		map[string]any{"body_html": `<p>{% if contact.phone %}Call?{% else %}Hello {{ contact.first_name | upcase }}{% endif %}</p><script>x</script>`}).
		Want(t, 200).JSON(t, &rendered)
	if rendered.BodyHTML != "<p>Hello RITA</p>" {
		t.Fatalf("rendered %q", rendered.BodyHTML)
	}
}

// A new ticket has no id to ask /variables about: its signature is read from the address
// and team it is written for, by the same order a sent email uses.
func TestSignatureBeforeATicketExists(t *testing.T) {
	e, ws := newEnv(t)
	mb := addMailbox(t, e, ws)
	team := addTeam(t, e, ws, ws.Agent.ID)
	e.Exec(`UPDATE members SET signature_html = '<p>{{ agent.first_name }} personally</p>' WHERE workspace_id = $1 AND user_id = $2`, ws.ID, ws.Agent.ID)
	var agentName string
	e.Scalar(`SELECT name FROM users WHERE id = $1`, &agentName, ws.Agent.ID)
	first, _, _ := strings.Cut(agentName, " ")

	signature := func(query string, u hdtest.User, want int) string {
		t.Helper()
		var out struct {
			Values        map[string]string `json:"values"`
			SignatureHTML string            `json:"signature_html"`
		}
		e.Do("GET", "/v1/tickets/variables"+query, u.As(ws), nil).Want(t, want).JSON(t, &out)
		return out.SignatureHTML
	}
	q := "?mailbox_id=" + mb.String()
	if got := signature(q, ws.Agent, 200); got != "<p>"+first+" personally</p>" {
		t.Fatalf("author's own: %q", got)
	}
	e.Exec(`UPDATE mailboxes SET signature_html = '<p>Sent from {{ mailbox.email }}</p>' WHERE id = $1`, mb)
	var email string
	e.Scalar(`SELECT email FROM mailboxes WHERE id = $1`, &email, mb)
	if got := signature(q, ws.Agent, 200); got != "<p>Sent from "+email+"</p>" {
		t.Fatalf("address's: %q", got)
	}
	e.Exec(`UPDATE teams SET signature_html = '<p>{{ team.name }} team</p>' WHERE id = $1`, team)
	var teamName string
	e.Scalar(`SELECT name FROM teams WHERE id = $1`, &teamName, team)
	if got := signature(q+"&team_id="+team.String(), ws.Agent, 200); got != "<p>"+teamName+" team</p>" {
		t.Fatalf("team's: %q", got)
	}

	// Without a team asked for, the ticket takes the address's team, as creating it will.
	e.Exec(`UPDATE mailboxes SET team_id = $2 WHERE id = $1`, mb, team)
	if got := signature(q, ws.Agent, 200); got != "<p>"+teamName+" team</p>" {
		t.Fatalf("address's team: %q", got)
	}
	e.Exec(`UPDATE mailboxes SET team_id = NULL WHERE id = $1`, mb)

	// A private team's address, and a private team, are for its members.
	priv := addPrivateTeam(t, e, ws, map[uuid.UUID]string{ws.Admin.ID: hd.TeamLead})
	e.Exec(`UPDATE mailboxes SET team_id = $2 WHERE id = $1`, mb, priv)
	signature(q, ws.Agent, 404)
	signature("?team_id="+priv.String(), ws.Agent, 404)
	signature(q+"&team_id="+priv.String(), ws.Admin, 200)
	signature(q, ws.Viewer, 403)
}
