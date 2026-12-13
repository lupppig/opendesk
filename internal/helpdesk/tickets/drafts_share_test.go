package tickets_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/helpdesk/tickets"
	"github.com/useopendesk/opendesk/internal/helpdesk/widget"
)

// A teammate saves the composer as the ticket's shared draft, with its files; another opens it,
// edits it and saves again; a save started from an older version is refused; the files go out
// with the reply that sends it.
func TestSharedDraftTogether(t *testing.T) {
	// Uploads are served by the widget area.
	e := hdtest.New(t, tickets.Register, widget.Register)
	ws := e.NewWorkspace()
	tk := createTicket(t, e, ws, map[string]any{"subject": "Quote please", "contact": map[string]any{"email": "q@example.com", "name": "Quinn"}})
	path := "/v1/tickets/" + tk.ID.String() + "/draft"
	upload := func(who hdtest.Auth, name string) uuid.UUID {
		var a struct{ ID uuid.UUID }
		e.Upload("/v1/attachments", who, name, []byte("file "+name)).Want(t, 201).JSON(t, &a)
		return a.ID
	}

	// The agent saves a new draft (version 0) with a file of theirs.
	quote := upload(ws.Agent.As(ws), "quote.txt")
	var d tickets.TicketDraft
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>Here is the quote</p>", "attachment_ids": []string{quote.String()},
		"version": 0}).Want(t, 200).JSON(t, &d)
	if d.Version != 1 || len(d.Attachments) != 1 || d.Attachments[0].ID != quote || d.By.User == nil || d.By.User.ID != ws.Agent.ID {
		t.Fatalf("saved draft %+v", d)
	}

	// Another agent loads it, files included, and may open the file they did not upload.
	var got struct{ Draft *tickets.TicketDraft }
	e.Do("GET", path, ws.Admin.As(ws), nil).Want(t, 200).JSON(t, &got)
	if got.Draft == nil || got.Draft.Version != 1 || len(got.Draft.Attachments) != 1 || got.Draft.Attachments[0].ID != quote {
		t.Fatalf("draft for a teammate %+v", got.Draft)
	}
	e.Do("GET", "/v1/attachments/"+quote.String()+"?stream=1", ws.Admin.As(ws), nil).Want(t, 200)

	// Saving a new draft over it, or saving from an older version, is refused and changes nothing.
	r := e.Do("PUT", path, ws.Owner.As(ws), map[string]any{"body_html": "<p>Mine instead</p>", "version": 0}).Want(t, 409)
	if errCode(t, r) != "draft_changed" {
		t.Fatalf("code %s", r.Body)
	}

	// The teammate edits it, keeps the agent's file and adds their own: last edited by them.
	manual := upload(ws.Admin.As(ws), "manual.txt")
	e.Do("PUT", path, ws.Admin.As(ws), map[string]any{"body_html": "<p>Here is the quote and the manual</p>",
		"attachment_ids": []string{quote.String(), manual.String()}, "version": 1}).Want(t, 200).JSON(t, &d)
	if d.Version != 2 || len(d.Attachments) != 2 || d.By.User == nil || d.By.User.ID != ws.Admin.ID {
		t.Fatalf("edited draft %+v", d)
	}

	// The agent, still on version 1, is told someone else saved since.
	r = e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>Old text</p>", "version": 1}).Want(t, 409)
	if errCode(t, r) != "draft_changed" {
		t.Fatalf("code %s", r.Body)
	}
	e.Do("GET", path, ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &got)
	if got.Draft == nil || got.Draft.Version != 2 || got.Draft.BodyText != "Here is the quote and the manual" {
		t.Fatalf("a stale save changed the draft: %+v", got.Draft)
	}
	// A save without a version (an API client) always applies.
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>Here is the quote and the manual.</p>",
		"attachment_ids": []string{quote.String(), manual.String()}}).Want(t, 200).JSON(t, &d)
	if d.Version != 3 {
		t.Fatalf("unversioned save %+v", d)
	}

	// Files the draft holds outlive the purge of stale uploads.
	e.Exec(`UPDATE attachments SET created_at = now() - interval '3 days' WHERE id = ANY($1)`, []uuid.UUID{quote, manual})
	if err := tickets.PurgeAttachments(e.Ctx, e.D); err != nil {
		t.Fatal(err)
	}
	if n := countRows(t, e, `SELECT count(*) FROM attachments WHERE id = ANY($1)`, []uuid.UUID{quote, manual}); n != 2 {
		t.Fatalf("draft files left after purge: %d", n)
	}

	// A third teammate sends it, with both files though neither is their upload: the reply carries
	// them and the draft is gone.
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Owner.As(ws), map[string]any{"kind": "reply",
		"body_html": d.BodyHTML, "attachment_ids": []string{quote.String(), manual.String()}}).Want(t, 201)
	e.Do("GET", path, ws.Agent.As(ws), nil).Want(t, 200).JSON(t, &got)
	if got.Draft != nil {
		t.Fatalf("draft after it was sent: %+v", got.Draft)
	}
	if n := countRows(t, e, `SELECT count(*) FROM attachments WHERE id = ANY($1) AND message_id IS NOT NULL`, []uuid.UUID{quote, manual}); n != 2 {
		t.Fatalf("files on the sent message: %d", n)
	}
}

// Only files the draft holds, or the caller's own uploads, go on the draft or a reply; another
// teammate's loose upload and another workspace's file are refused.
func TestSharedDraftAttachmentChecks(t *testing.T) {
	e := hdtest.New(t, tickets.Register, widget.Register)
	ws := e.NewWorkspace()
	tk := createTicket(t, e, ws, map[string]any{"subject": "Files", "contact": map[string]any{"email": "f@example.com", "name": "Fay"}})
	path := "/v1/tickets/" + tk.ID.String() + "/draft"
	upload := func(who hdtest.Auth, name string) string {
		var a struct{ ID uuid.UUID }
		e.Upload("/v1/attachments", who, name, []byte("x")).Want(t, 201).JSON(t, &a)
		return a.ID.String()
	}

	other := e.NewWorkspace()
	foreign := upload(other.Owner.As(other), "foreign.txt")
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>x</p>", "attachment_ids": []string{foreign}}).Want(t, 422)
	theirs := upload(ws.Admin.As(ws), "theirs.txt")
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>x</p>", "attachment_ids": []string{theirs}}).Want(t, 422)
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>x</p>", "attachment_ids": []string{"not-an-id"}}).Want(t, 422)
	if n := countRows(t, e, `SELECT count(*) FROM ticket_drafts WHERE ticket_id = $1`, tk.ID); n != 0 {
		t.Fatalf("a refused save left a draft: %d", n)
	}

	// A file the draft holds is no pass for another workspace's file, nor for a teammate's loose upload, on a reply.
	mine := upload(ws.Agent.As(ws), "mine.txt")
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>x</p>", "attachment_ids": []string{mine}}).Want(t, 200)
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Admin.As(ws), map[string]any{"kind": "reply", "body_html": "<p>x</p>",
		"attachment_ids": []string{mine, foreign}}).Want(t, 422)
	e.Do("POST", "/v1/tickets/"+tk.ID.String()+"/messages", ws.Owner.As(ws), map[string]any{"kind": "reply", "body_html": "<p>x</p>",
		"attachment_ids": []string{mine, theirs}}).Want(t, 422)
	// Another ticket's reply does not get this draft's file.
	tk2 := createTicket(t, e, ws, map[string]any{"subject": "Elsewhere", "contact": map[string]any{"email": "e@example.com", "name": "Eli"}})
	e.Do("POST", "/v1/tickets/"+tk2.ID.String()+"/messages", ws.Admin.As(ws), map[string]any{"kind": "reply", "body_html": "<p>x</p>",
		"attachment_ids": []string{mine}}).Want(t, 422)
	// A teammate's own reply draft may hold it while they edit the shared draft.
	e.Do("PUT", "/v1/tickets/"+tk.ID.String()+"/reply-draft", ws.Admin.As(ws), map[string]any{"body_html": "<p>x</p>",
		"attachment_ids": []string{mine}}).Want(t, 200)
	// Another workspace reads neither the draft nor its file.
	e.Do("GET", path, other.Owner.As(other), nil).Want(t, 404)
	e.Do("GET", "/v1/attachments/"+mine+"?stream=1", other.Owner.As(other), nil).Want(t, 404)
}

// A ticket of a private team: outsiders get 404 for its draft and its files, and the event goes
// to the team only.
func TestSharedDraftPrivateTeam(t *testing.T) {
	e := hdtest.New(t, tickets.Register, widget.Register)
	ws := e.NewWorkspace()
	lead := e.AddUser(ws, auth.RoleAgent, "Lena Lead")
	priv := addPrivateTeam(t, e, ws, map[uuid.UUID]string{lead.ID: hd.TeamLead})
	var tk struct{ ID uuid.UUID }
	e.Do("POST", "/v1/tickets", lead.As(ws), map[string]any{"subject": "Breach", "body_html": "<p>x</p>", "kind": "note",
		"team_id": priv.String()}).Want(t, 201).JSON(t, &tk)
	path := "/v1/tickets/" + tk.ID.String() + "/draft"

	var a struct{ ID uuid.UUID }
	e.Upload("/v1/attachments", lead.As(ws), "report.txt", []byte("x")).Want(t, 201).JSON(t, &a)
	_, seq := e.Events(ws.ID, 0)
	e.Do("PUT", path, lead.As(ws), map[string]any{"body_html": "<p>Draft</p>", "attachment_ids": []string{a.ID.String()}, "version": 0}).Want(t, 200)
	var team *uuid.UUID
	e.Scalar(`SELECT team_id FROM events WHERE workspace_id = $1 AND seq > $2 AND type = 'ticket_draft.updated' ORDER BY seq DESC LIMIT 1`, &team, ws.ID, seq)
	if team == nil || *team != priv {
		t.Fatalf("draft event scoped to %v, want the private team", team)
	}

	e.Do("GET", path, ws.Agent.As(ws), nil).Want(t, 404)
	e.Do("PUT", path, ws.Agent.As(ws), map[string]any{"body_html": "<p>Mine</p>"}).Want(t, 404)
	e.Do("DELETE", path, ws.Agent.As(ws), nil).Want(t, 404)
	e.Do("GET", "/v1/attachments/"+a.ID.String()+"?stream=1", ws.Agent.As(ws), nil).Want(t, 404)
	e.Do("GET", "/v1/attachments/"+a.ID.String()+"?stream=1", lead.As(ws), nil).Want(t, 200)
	// An outsider cannot send the hidden draft's file on a ticket they see either.
	pub := createTicket(t, e, ws, map[string]any{"subject": "Open", "kind": "note"})
	e.Do("POST", "/v1/tickets/"+pub.ID.String()+"/messages", ws.Agent.As(ws), map[string]any{"kind": "note", "body_html": "<p>x</p>",
		"attachment_ids": []string{a.ID.String()}}).Want(t, 422)
}
