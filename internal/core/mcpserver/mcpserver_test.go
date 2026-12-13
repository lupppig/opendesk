package mcpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/collab"
	"github.com/useopendesk/opendesk/internal/core"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk"
	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/httpx"
	"github.com/useopendesk/opendesk/internal/idempotency"
	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/integrations"
	"github.com/useopendesk/opendesk/internal/jobs"
	"github.com/useopendesk/opendesk/internal/testdb"
)

const appOrigin = "http://app.test"

type env struct {
	*hdtest.Env
	WS hdtest.WS
}

// newEnv serves the API and /mcp behind the production middleware, on the test
// database (OPENDESK_TEST_DATABASE_URL or TEST_DATABASE_URL).
func newEnv(t *testing.T) *env {
	t.Helper()
	if testdb.URL() == "" {
		t.Skip(testdb.SkipMessage)
	}
	base := hdtest.Deps(t)
	d := *base
	cfg := *base.Cfg
	cfg.CORSOrigins = []string{appOrigin}
	cfg.Collab = true
	d.Cfg = &cfg
	// Rate limits per test, not per process.
	d.Limiter = httpx.NewLimiter()

	httpx.Install(d.Log)
	r := chi.NewRouter()
	r.Use(httpx.RequestID, httpx.Logger(d.Log), httpx.SecurityHeaders(false), httpx.CORS(cfg.CORSOrigins))
	resolver := &auth.Resolver{Pool: d.DB.Pool, Tokens: d.Tokens, ClientIP: httpx.ClientIP(false, 0)}
	r.Use(resolver.Middleware, idempotency.New(d.DB.Pool, d.Box, cfg.AuthSecret, d.Log).Middleware)
	api := humachi.New(r, huma.DefaultConfig("opendesk test", "test"))
	core.Register(&d, api, r)
	helpdesk.Register(&d, api, r)
	collab.Register(&d, api, r)
	integrations.Register(&d, api, r)
	Register(&d, api, r)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	e := &env{Env: &hdtest.Env{T: t, D: &d, Srv: srv, Ctx: context.Background()}}
	e.WS = e.NewWorkspace()
	return e
}

func (e *env) ticket(subject, text string) domain.Ticket {
	e.T.Helper()
	var tk domain.Ticket
	err := e.D.DB.Tx(e.Ctx, func(tx pgx.Tx) error {
		cid, _, err := domain.UpsertContactByEmail(e.Ctx, tx, e.WS.ID, "jane-"+ids.New().String()[:8]+"@example.com", "Jane Doe")
		if err != nil {
			return err
		}
		tk, err = domain.CreateTicket(e.Ctx, tx, domain.NewTicket{WorkspaceID: e.WS.ID, Subject: subject, Channel: domain.ChannelEmail, ContactID: &cid})
		if err != nil {
			return err
		}
		_, err = domain.AddMessage(e.Ctx, tx, e.D.Jobs, domain.NewMessage{WorkspaceID: e.WS.ID, TicketID: tk.ID, Kind: "reply",
			Direction: "inbound", AuthorType: "contact", AuthorContactID: &cid, BodyHTML: "<p>" + text + "</p>", BodyText: text,
			Trigger: jobs.TriggerTicketCreated})
		return err
	})
	if err != nil {
		e.T.Fatal(err)
	}
	return tk
}

// headers adds fixed headers to every request of an MCP client.
type headers struct {
	h    map[string]string
	next http.RoundTripper
}

func (t headers) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	for k, v := range t.h {
		r.Header.Set(k, v)
	}
	return t.next.RoundTrip(r)
}

// connect opens an SDK client session against /mcp with key (and Origin, when set).
func (e *env) connect(key, origin string) (*mcp.ClientSession, error) {
	h := map[string]string{}
	if key != "" {
		h["Authorization"] = "Bearer " + key
	}
	if origin != "" {
		h["Origin"] = origin
	}
	tr := &mcp.StreamableClientTransport{Endpoint: e.Srv.URL + Path, MaxRetries: -1,
		HTTPClient: &http.Client{Transport: headers{h: h, next: http.DefaultTransport}}}
	c := mcp.NewClient(&mcp.Implementation{Name: "opendesk-test", Version: "1"}, nil)
	return c.Connect(e.Ctx, tr, nil)
}

func (e *env) session(key string) *mcp.ClientSession {
	e.T.Helper()
	s, err := e.connect(key, "")
	if err != nil {
		e.T.Fatalf("connect: %v", err)
	}
	e.T.Cleanup(func() { _ = s.Close() })
	return s
}

func toolNames(t *testing.T, s *mcp.ClientSession) []string {
	t.Helper()
	res, err := s.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatalf("list tools: %v", err)
	}
	var names []string
	for _, tl := range res.Tools {
		names = append(names, tl.Name)
	}
	slices.Sort(names)
	return names
}

// call runs a tool and decodes its JSON text into out (when non-nil).
func call(t *testing.T, s *mcp.ClientSession, name string, args map[string]any, out any) *mcp.CallToolResult {
	t.Helper()
	res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("call %s: %v", name, err)
	}
	if out != nil {
		if res.IsError {
			t.Fatalf("%s failed: %s", name, text(res))
		}
		if err := json.Unmarshal([]byte(text(res)), out); err != nil {
			t.Fatalf("%s output %q: %v", name, text(res), err)
		}
	}
	return res
}

func text(res *mcp.CallToolResult) string {
	var b strings.Builder
	for _, c := range res.Content {
		if tc, ok := c.(*mcp.TextContent); ok {
			b.WriteString(tc.Text)
		}
	}
	return b.String()
}

func (e *env) post(hdr map[string]string) *http.Response {
	e.T.Helper()
	body := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`
	req, _ := http.NewRequest(http.MethodPost, e.Srv.URL+Path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.T.Fatal(err)
	}
	res.Body.Close()
	return res
}

func TestAuthRequired(t *testing.T) {
	e := newEnv(t)
	res := e.post(nil)
	if res.StatusCode != http.StatusUnauthorized || !strings.HasPrefix(res.Header.Get("WWW-Authenticate"), "Bearer") {
		t.Fatalf("no key: %d %q", res.StatusCode, res.Header.Get("WWW-Authenticate"))
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" || res.Header.Get("Content-Security-Policy") == "" {
		t.Fatal("security headers missing")
	}
	res = e.post(map[string]string{"Authorization": "Bearer od_live_not-a-real-key"})
	if res.StatusCode != http.StatusUnauthorized || !strings.Contains(res.Header.Get("WWW-Authenticate"), "invalid_token") {
		t.Fatalf("bad key: %d %q", res.StatusCode, res.Header.Get("WWW-Authenticate"))
	}
	// A signed-in user's access token is not an API key.
	res = e.post(map[string]string{"Authorization": "Bearer " + e.WS.Owner.Token, auth.WorkspaceHeader: e.WS.ID.String()})
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("user token: %d", res.StatusCode)
	}
	// The SDK client sees the refusal.
	if _, err := e.connect("", ""); err == nil {
		t.Fatal("connected without a key")
	}
	// A revoked key stops working.
	key := e.APIKey(e.WS, auth.ScopeTicketsRead)
	e.session(key)
	e.Exec(`UPDATE api_keys SET revoked_at = now() WHERE workspace_id = $1`, e.WS.ID)
	if res := e.post(map[string]string{"Authorization": "Bearer " + key}); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked key: %d", res.StatusCode)
	}
}

func TestOrigin(t *testing.T) {
	e := newEnv(t)
	key := e.APIKey(e.WS, auth.ScopeTicketsRead)
	if res := e.post(map[string]string{"Authorization": "Bearer " + key, "Origin": "https://evil.example"}); res.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign origin: %d", res.StatusCode)
	}
	if _, err := e.connect(key, "https://evil.example"); err == nil {
		t.Fatal("connected from a foreign origin")
	}
	s, err := e.connect(key, appOrigin)
	if err != nil {
		t.Fatalf("allowed origin: %v", err)
	}
	defer s.Close()
	if n := toolNames(t, s); len(n) != 7 {
		t.Fatalf("tools: %v", n)
	}
}

func TestInstructionsLead(t *testing.T) {
	// Hosts can show the first paragraph alone, so it stays within 512 characters.
	if lead, _, _ := strings.Cut(instructions, "\n\n"); len(lead) > 512 {
		t.Fatalf("first paragraph is %d characters", len(lead))
	}
}

func TestToolsFollowScopes(t *testing.T) {
	e := newEnv(t)
	got := toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeTicketsRead)))
	if !slices.Equal(got, []string{"api_read", "describe_api", "find_api", "get_attachment", "get_ticket", "list_custom_fields", "search_tickets"}) {
		t.Fatalf("tickets:read tools: %v", got)
	}
	got = toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeKBRead, auth.ScopeContactsRead)))
	if !slices.Equal(got, []string{"api_read", "describe_api", "find_api", "get_company", "get_contact", "search_companies", "search_contacts", "search_knowledge"}) {
		t.Fatalf("kb and contacts tools: %v", got)
	}
	got = toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeWikiRead)))
	if !slices.Equal(got, []string{"api_read", "describe_api", "find_api", "get_wiki_page", "search_wiki"}) {
		t.Fatalf("wiki:read tools: %v", got)
	}
	// Knowledge base scopes don't reach the wiki.
	if got = toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeKBRead, auth.ScopeKBWrite))); slices.Contains(got, "search_wiki") {
		t.Fatalf("kb tools: %v", got)
	}
	// get_report reads tickets through the overview route: settings:read alone is not enough.
	if got = toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeSettingsRead))); !slices.Equal(got, []string{"api_read", "describe_api", "find_api"}) {
		t.Fatalf("settings:read tools: %v", got)
	}
	got = toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeCollabDraft)))
	if !slices.Contains(got, "upload_collab_attachment") || slices.Contains(got, "upload_attachment") || slices.Contains(got, "reply_to_ticket") {
		t.Fatalf("collab:draft tools: %v", got)
	}
	got = toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeTicketsWrite)))
	if !slices.Contains(got, "upload_attachment") || slices.Contains(got, "upload_collab_attachment") {
		t.Fatalf("tickets:write tools: %v", got)
	}

	s := e.session(e.APIKey(e.WS, auth.AllScopes...))
	res, err := s.ListTools(e.Ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"search_tickets", "get_ticket", "get_attachment", "list_custom_fields", "reply_to_ticket", "draft_reply", "add_note", "link_ticket", "update_ticket", "create_ticket",
		"upload_attachment", "search_contacts", "get_contact", "create_contact", "update_contact",
		"search_companies", "get_company", "create_company", "update_company", "search_knowledge", "create_kb_draft",
		"find_api", "describe_api", "api_read", "api_write",
		"search_wiki", "get_wiki_page", "create_wiki_page", "update_wiki_page", "get_report",
		"list_collab_conversations", "get_collab_conversation", "upload_collab_attachment", "draft_collab_reply", "claim_collab_conversation", "release_collab_conversation",
		"add_collab_note", "list_collab_draft_outcomes",
		"list_collab_organization_accounts", "list_collab_destination_folders", "archive_collab_conversation", "move_collab_conversation"}
	var names []string
	for _, tl := range res.Tools {
		names = append(names, tl.Name)
		if tl.Description == "" || tl.InputSchema == nil || tl.Annotations == nil {
			t.Fatalf("%s lacks a description, schema or annotations", tl.Name)
		}
		read := strings.HasPrefix(tl.Name, "search_") || strings.HasPrefix(tl.Name, "get_") || strings.HasPrefix(tl.Name, "list_") ||
			tl.Name == "find_api" || tl.Name == "describe_api" || tl.Name == "api_read"
		if tl.Annotations.ReadOnlyHint != read {
			t.Fatalf("%s readOnlyHint = %v", tl.Name, tl.Annotations.ReadOnlyHint)
		}
		if tl.Name == "update_ticket" && (tl.Annotations.DestructiveHint == nil || !*tl.Annotations.DestructiveHint) {
			t.Fatal("update_ticket should be marked destructive")
		}
		if tl.Name == "update_wiki_page" && (tl.Annotations.DestructiveHint == nil || !*tl.Annotations.DestructiveHint) {
			t.Fatal("update_wiki_page should be marked destructive")
		}
		if (tl.Name == "update_contact" || tl.Name == "update_company" || tl.Name == "api_write") && (tl.Annotations.DestructiveHint == nil || !*tl.Annotations.DestructiveHint) {
			t.Fatalf("%s should be marked destructive", tl.Name)
		}
		if tl.Name == "add_note" && (tl.Annotations.DestructiveHint == nil || *tl.Annotations.DestructiveHint) {
			t.Fatal("add_note should not be marked destructive")
		}
		if tl.Name == "link_ticket" && (tl.Annotations.DestructiveHint == nil || *tl.Annotations.DestructiveHint || !tl.Annotations.IdempotentHint) {
			t.Fatal("link_ticket should be idempotent and not destructive")
		}
	}
	slices.Sort(names)
	slices.Sort(want)
	if !slices.Equal(names, want) {
		t.Fatalf("all tools: %v", names)
	}
}

func TestReadTools(t *testing.T) {
	e := newEnv(t)
	tk := e.ticket("Refund for order 1042", "I was charged twice for order 1042.")
	other := e.ticket("Password reset", "I cannot sign in.")
	s := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead))

	var list struct {
		Tickets []struct {
			ID      string `json:"id"`
			Number  int64  `json:"number"`
			Subject string `json:"subject"`
			Contact struct {
				Email string `json:"email"`
			} `json:"contact"`
		} `json:"tickets"`
		Count int `json:"count"`
	}
	call(t, s, "search_tickets", map[string]any{"query": "charged twice"}, &list)
	if list.Count != 1 || list.Tickets[0].ID != tk.ID.String() || list.Tickets[0].Contact.Email == "" {
		t.Fatalf("search: %+v", list)
	}
	call(t, s, "search_tickets", map[string]any{"status": []string{"open"}, "created_after": "2000-01-01", "limit": 50}, &list)
	if list.Count != 2 {
		t.Fatalf("date search: %+v", list)
	}

	var th struct {
		Ticket struct {
			Number int64  `json:"number"`
			Status string `json:"status"`
		} `json:"ticket"`
		Messages []struct {
			Kind   string `json:"kind"`
			Text   string `json:"text"`
			Author struct {
				Type string `json:"type"`
				Name string `json:"name"`
			} `json:"author"`
		} `json:"messages"`
	}
	call(t, s, "get_ticket", map[string]any{"ticket": fmt.Sprintf("#%d", tk.Number)}, &th)
	if th.Ticket.Number != tk.Number || len(th.Messages) != 1 || th.Messages[0].Text != "I was charged twice for order 1042." ||
		th.Messages[0].Author.Type != "contact" || th.Messages[0].Author.Name != "Jane Doe" {
		t.Fatalf("get_ticket: %+v", th)
	}
	if strings.Contains(text(call(t, s, "get_ticket", map[string]any{"ticket": other.ID.String()}, nil)), "<p>") {
		t.Fatal("thread carries HTML")
	}
	// A deleted message and a note sent as a reply are left out entirely, never an empty entry.
	e.Exec(`INSERT INTO messages (workspace_id, ticket_id, kind, direction, author_type, body_html, body_text, deleted_at)
		VALUES ($1, $2, 'note', 'outbound', 'user', '<p>Deleted secret</p>', 'Deleted secret', now())`, e.WS.ID, tk.ID)
	res0 := call(t, s, "get_ticket", map[string]any{"ticket": fmt.Sprintf("#%d", tk.Number)}, &th)
	if len(th.Messages) != 1 || strings.Contains(text(res0), "Deleted secret") {
		t.Fatalf("get_ticket with a deleted message: %+v", th)
	}

	// Bad arguments and other workspaces' tickets are tool errors, not protocol errors.
	if res := call(t, s, "get_ticket", map[string]any{"ticket": "DROP TABLE"}, nil); !res.IsError {
		t.Fatal("bad ticket reference accepted")
	}
	if res := call(t, s, "search_tickets", map[string]any{"bogus": true}, nil); !res.IsError {
		t.Fatal("unknown argument accepted")
	}
	foreign := e.NewWorkspace()
	fs := e.session(e.APIKey(foreign, auth.ScopeTicketsRead))
	res := call(t, fs, "get_ticket", map[string]any{"ticket": tk.ID.String()}, nil)
	if !res.IsError || !strings.Contains(text(res), "404") {
		t.Fatalf("foreign ticket: %s", text(res))
	}
}

func TestWritesRunAsTheKey(t *testing.T) {
	e := newEnv(t)
	tk := e.ticket("Broken invoice", "The invoice PDF is empty.")
	s := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead, auth.ScopeTicketsWrite))
	_, seq := e.Events(e.WS.ID, 0)

	var note struct {
		MessageID string `json:"message_id"`
		Kind      string `json:"kind"`
	}
	call(t, s, "add_note", map[string]any{"ticket": fmt.Sprintf("#%d", tk.Number), "body": "Checked the **billing** logs:\n\n- PDF job failed"}, &note)
	if note.MessageID == "" || note.Kind != "note" {
		t.Fatalf("add_note: %+v", note)
	}
	var authorType, kind, html string
	e.Scalar(`SELECT author_type FROM messages WHERE id = $1 AND workspace_id = $2`, &authorType, note.MessageID, e.WS.ID)
	e.Scalar(`SELECT kind FROM messages WHERE id = $1`, &kind, note.MessageID)
	e.Scalar(`SELECT body_html FROM messages WHERE id = $1`, &html, note.MessageID)
	if authorType != "api" || kind != "note" || !strings.Contains(html, "<strong>billing</strong>") || !strings.Contains(html, "<li>") {
		t.Fatalf("note stored as %s %s %q", authorType, kind, html)
	}
	types, seq := e.Events(e.WS.ID, seq)
	if !slices.Contains(types, "message.created") {
		t.Fatalf("events after add_note: %v", types)
	}
	// The write carried an Idempotency-Key, claimed for the key.
	var claimed int
	e.Scalar(`SELECT count(*) FROM idempotency_keys k JOIN api_keys a ON a.id = k.api_key_id
		WHERE k.workspace_id = $1 AND k.key LIKE 'mcp-%' AND k.path = $2`, &claimed, e.WS.ID, fmt.Sprintf("/v1/tickets/#%d/messages", tk.Number))
	if claimed != 1 {
		t.Fatalf("idempotency keys: %d", claimed)
	}

	// A drafted reply is staged on the ticket for the team, as HTML, and nothing is sent.
	var draft struct {
		TicketID string `json:"ticket_id"`
		By       string `json:"by"`
	}
	call(t, s, "draft_reply", map[string]any{"ticket": fmt.Sprintf("#%d", tk.Number), "body": "Hi, we are **on it**."}, &draft)
	var staged, replies int
	e.Scalar(`SELECT count(*) FROM ticket_drafts WHERE ticket_id = $1 AND body_html LIKE '%<strong>on it</strong>%' AND api_key_id IS NOT NULL`, &staged, tk.ID)
	e.Scalar(`SELECT count(*) FROM messages WHERE ticket_id = $1 AND kind = 'reply' AND direction = 'outbound'`, &replies, tk.ID)
	if draft.TicketID != tk.ID.String() || draft.By == "" || staged != 1 || replies != 0 {
		t.Fatalf("draft_reply: %+v staged=%d replies=%d", draft, staged, replies)
	}

	var upd struct {
		Status   string   `json:"status"`
		Priority string   `json:"priority"`
		Labels   []string `json:"labels"`
	}
	call(t, s, "update_ticket", map[string]any{"ticket": tk.ID.String(), "status": "pending", "priority": "high", "add_labels": []string{"billing"}}, &upd)
	if upd.Status != "pending" || upd.Priority != "high" || !slices.Contains(upd.Labels, "billing") {
		t.Fatalf("update_ticket: %+v", upd)
	}
	var acts int
	e.Scalar(`SELECT count(*) FROM activities WHERE workspace_id = $1 AND ticket_id = $2 AND actor_type = 'api'`, &acts, e.WS.ID, tk.ID)
	if acts == 0 {
		t.Fatal("no activity attributed to the key")
	}
	if types, _ = e.Events(e.WS.ID, seq); !slices.Contains(types, "ticket.updated") || !slices.Contains(types, "activity.created") {
		t.Fatalf("events after update_ticket: %v", types)
	}

	var created struct {
		Number  int64 `json:"number"`
		Contact struct {
			Email string `json:"email"`
		} `json:"contact"`
		Channel string `json:"channel"`
	}
	call(t, s, "create_ticket", map[string]any{"email": "sam@example.com", "name": "Sam", "subject": "Follow up", "body": "Calling back tomorrow.", "kind": "note"}, &created)
	if created.Number == 0 || created.Contact.Email != "sam@example.com" || created.Channel != "api" {
		t.Fatalf("create_ticket: %+v", created)
	}
}

func TestLinkTicket(t *testing.T) {
	e := newEnv(t)
	tk := e.ticket("Broken export", "The export fails.")
	number := fmt.Sprintf("#%d", tk.Number)

	// The tool needs tickets:write; a key that only reads is not offered it.
	if names := toolNames(t, e.session(e.APIKey(e.WS, auth.ScopeTicketsRead))); slices.Contains(names, "link_ticket") {
		t.Fatalf("tickets:read tools: %v", names)
	}
	s := e.session(e.APIKey(e.WS, auth.ScopeTicketsWrite))
	if names := toolNames(t, s); !slices.Contains(names, "link_ticket") {
		t.Fatalf("tickets:write tools: %v", names)
	}

	var link struct {
		ID       string `json:"id"`
		URL      string `json:"url"`
		Title    string `json:"title"`
		Provider string `json:"provider"`
	}
	call(t, s, "link_ticket", map[string]any{"ticket": number, "url": "https://linear.app/a/issue/A-1", "title": "Export fails"}, &link)
	if link.ID == "" || link.URL != "https://linear.app/a/issue/A-1" || link.Title != "Export fails" || link.Provider != "linear" {
		t.Fatalf("link_ticket: %+v", link)
	}
	var actor string
	e.Scalar(`SELECT actor_type FROM ticket_links WHERE id = $1 AND workspace_id = $2`, &actor, link.ID, e.WS.ID)
	if actor != "api" {
		t.Fatalf("link attributed to %q", actor)
	}

	// The same URL again answers the link that is there.
	var again struct {
		ID string `json:"id"`
	}
	call(t, s, "link_ticket", map[string]any{"ticket": tk.ID.String(), "url": "https://linear.app/a/issue/A-1"}, &again)
	var n int
	e.Scalar(`SELECT count(*) FROM ticket_links WHERE ticket_id = $1`, &n, tk.ID)
	if again.ID != link.ID || n != 1 {
		t.Fatalf("second link_ticket: %+v, %d links", again, n)
	}

	// Only a full https link is accepted, and nothing is stored for a refusal.
	if res := call(t, s, "link_ticket", map[string]any{"ticket": number, "url": "ftp://linear.app/x"}, nil); !res.IsError {
		t.Fatal("link_ticket accepted a non-https url")
	}
	if res := call(t, s, "link_ticket", map[string]any{"ticket": "#999999", "url": "https://linear.app/a/issue/A-2"}, nil); !res.IsError {
		t.Fatal("link_ticket linked a ticket that does not exist")
	}
	e.Scalar(`SELECT count(*) FROM ticket_links WHERE workspace_id = $1`, &n, e.WS.ID)
	if n != 1 {
		t.Fatalf("%d links after the refusals", n)
	}

	// get_ticket shows the links, for a key that may only read.
	var got struct {
		Links []struct {
			ID       string `json:"id"`
			URL      string `json:"url"`
			Title    string `json:"title"`
			Provider string `json:"provider"`
		} `json:"links"`
	}
	call(t, e.session(e.APIKey(e.WS, auth.ScopeTicketsRead)), "get_ticket", map[string]any{"ticket": number}, &got)
	if len(got.Links) != 1 || got.Links[0].ID != link.ID || got.Links[0].URL != link.URL || got.Links[0].Provider != "linear" {
		t.Fatalf("get_ticket links: %+v", got.Links)
	}
	other := e.ticket("No links here", "Nothing linked.")
	var bare map[string]any
	call(t, e.session(e.APIKey(e.WS, auth.ScopeTicketsRead)), "get_ticket", map[string]any{"ticket": fmt.Sprintf("#%d", other.Number)}, &bare)
	if _, has := bare["links"]; has {
		t.Fatalf("a ticket without links shows %v", bare["links"])
	}
}

func TestLinkTicketToAnotherTicket(t *testing.T) {
	e := newEnv(t)
	mail := e.ticket("Invoice question", "Where is my invoice?")
	call2 := e.ticket("Call about the invoice", "Customer phoned.")
	s := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead, auth.ScopeTicketsWrite))

	var rel struct {
		ID      string `json:"id"`
		Related struct {
			ID      string `json:"id"`
			Number  int64  `json:"number"`
			Subject string `json:"subject"`
			Status  string `json:"status"`
		} `json:"related"`
	}
	call(t, s, "link_ticket", map[string]any{"ticket": fmt.Sprintf("#%d", mail.Number), "to_ticket": fmt.Sprintf("#%d", call2.Number)}, &rel)
	if rel.ID == "" || rel.Related.ID != call2.ID.String() || rel.Related.Number != call2.Number || rel.Related.Subject != "Call about the invoice" {
		t.Fatalf("link_ticket to a ticket: %+v", rel)
	}
	var actor string
	e.Scalar(`SELECT actor_type FROM ticket_relations WHERE id = $1 AND workspace_id = $2`, &actor, rel.ID, e.WS.ID)
	if actor != "api" {
		t.Fatalf("relation attributed to %q", actor)
	}

	// The same pair again, named from the other side, answers the link that is there.
	var again struct {
		ID string `json:"id"`
	}
	call(t, s, "link_ticket", map[string]any{"ticket": call2.ID.String(), "to_ticket": mail.ID.String()}, &again)
	var n int
	e.Scalar(`SELECT count(*) FROM ticket_relations WHERE workspace_id = $1`, &n, e.WS.ID)
	if again.ID != rel.ID || n != 1 {
		t.Fatalf("second link_ticket: %+v, %d relations", again, n)
	}

	// One target, not two, and not none.
	for name, args := range map[string]map[string]any{
		"both":    {"ticket": mail.ID.String(), "to_ticket": call2.ID.String(), "url": "https://linear.app/a/issue/A-1"},
		"neither": {"ticket": mail.ID.String()},
		"itself":  {"ticket": mail.ID.String(), "to_ticket": mail.ID.String()},
	} {
		if res := call(t, s, "link_ticket", args, nil); !res.IsError {
			t.Fatalf("link_ticket accepted %s", name)
		}
	}

	// get_ticket shows the linked tickets from either side.
	var got struct {
		RelatedTickets []struct {
			ID      string `json:"id"`
			Number  int64  `json:"number"`
			Subject string `json:"subject"`
			Status  string `json:"status"`
		} `json:"related_tickets"`
	}
	call(t, s, "get_ticket", map[string]any{"ticket": fmt.Sprintf("#%d", call2.Number)}, &got)
	if len(got.RelatedTickets) != 1 || got.RelatedTickets[0].ID != mail.ID.String() || got.RelatedTickets[0].Subject != "Invoice question" {
		t.Fatalf("get_ticket related_tickets: %+v", got.RelatedTickets)
	}
}

func TestScopeRefusals(t *testing.T) {
	e := newEnv(t)
	tk := e.ticket("Hello", "Hi there")
	ro := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead))
	// A tool outside the key's scopes is not offered and cannot be called.
	res, err := ro.CallTool(e.Ctx, &mcp.CallToolParams{Name: "add_note", Arguments: map[string]any{"ticket": tk.ID.String(), "body": "x"}})
	if err == nil && !res.IsError {
		t.Fatal("add_note ran without tickets:write")
	}
	var n int
	e.Scalar(`SELECT count(*) FROM messages WHERE ticket_id = $1 AND kind = 'note'`, &n, tk.ID)
	if n != 0 {
		t.Fatal("a note was written")
	}
	// The API's own checks apply inside a tool: members need settings:read.
	rw := e.session(e.APIKey(e.WS, auth.ScopeTicketsWrite))
	res = call(t, rw, "update_ticket", map[string]any{"ticket": tk.ID.String(), "assignee": e.WS.Agent.Email}, nil)
	if !res.IsError || !strings.Contains(text(res), "settings:read") {
		t.Fatalf("assignee by email without settings:read: %s", text(res))
	}
	// With settings:read the same call resolves the teammate.
	rws := e.session(e.APIKey(e.WS, auth.ScopeTicketsWrite, auth.ScopeSettingsRead))
	var upd struct {
		Assignee struct {
			ID string `json:"id"`
		} `json:"assignee"`
	}
	call(t, rws, "update_ticket", map[string]any{"ticket": tk.ID.String(), "assignee": e.WS.Agent.Email}, &upd)
	if upd.Assignee.ID != e.WS.Agent.ID.String() {
		t.Fatalf("assignee: %+v", upd)
	}
}

func TestKnowledgeAndContacts(t *testing.T) {
	e := newEnv(t)
	e.ticket("Shipping question", "Where is my parcel?")
	s := e.session(e.APIKey(e.WS, auth.ScopeKBRead, auth.ScopeKBWrite, auth.ScopeContactsRead))

	var draft struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	call(t, s, "create_kb_draft", map[string]any{"title": "Tracking a parcel", "body": "Open **Orders** and pick the parcel to see where it is."}, &draft)
	if draft.ID == "" || draft.Status != "draft" {
		t.Fatalf("create_kb_draft: %+v", draft)
	}
	var found struct {
		Articles []struct {
			ID   string `json:"id"`
			Text string `json:"text"`
		} `json:"articles"`
	}
	call(t, s, "search_knowledge", map[string]any{"query": "parcel", "status": "any"}, &found)
	if len(found.Articles) != 1 || found.Articles[0].ID != draft.ID || !strings.Contains(found.Articles[0].Text, "Orders") {
		t.Fatalf("search_knowledge: %+v", found)
	}
	call(t, s, "search_knowledge", map[string]any{"query": "parcel"}, &found)
	if len(found.Articles) != 0 {
		t.Fatalf("drafts returned by default: %+v", found)
	}

	var cs struct {
		Contacts []struct {
			ID    string `json:"id"`
			Email string `json:"email"`
		} `json:"contacts"`
	}
	call(t, s, "search_contacts", map[string]any{"query": "jane"}, &cs)
	if len(cs.Contacts) != 1 {
		t.Fatalf("search_contacts: %+v", cs)
	}
	var one struct {
		Contact struct {
			ID string `json:"id"`
		} `json:"contact"`
		Tickets []any `json:"recent_tickets"`
	}
	call(t, s, "get_contact", map[string]any{"contact": cs.Contacts[0].Email}, &one)
	if one.Contact.ID != cs.Contacts[0].ID || one.Tickets != nil {
		t.Fatalf("get_contact without tickets:read: %+v", one)
	}
}

func TestWikiTools(t *testing.T) {
	e := newEnv(t)
	s := e.session(e.APIKey(e.WS, auth.ScopeWikiRead, auth.ScopeWikiWrite))

	type out struct {
		ID       string `json:"id"`
		Title    string `json:"title"`
		Icon     string `json:"icon"`
		Path     string `json:"path"`
		Text     string `json:"text"`
		Version  int    `json:"version"`
		Subpages []struct {
			ID string `json:"id"`
		} `json:"subpages"`
	}
	var parent, child out
	call(t, s, "create_wiki_page", map[string]any{"title": "Policies"}, &parent)
	call(t, s, "create_wiki_page", map[string]any{"title": "Refund escalation", "parent": parent.ID, "icon": "🧪",
		"body": "Refunds over **100 euros** go to the team lead."}, &child)
	if child.Path != "Policies" || child.Version != 1 || child.Icon != "🧪" {
		t.Fatalf("create_wiki_page: %+v", child)
	}
	var found struct {
		Pages []struct {
			ID      string `json:"id"`
			Path    string `json:"path"`
			Snippet string `json:"snippet"`
		} `json:"pages"`
	}
	call(t, s, "search_wiki", map[string]any{"query": "refund lead"}, &found)
	if len(found.Pages) != 1 || found.Pages[0].ID != child.ID || !strings.Contains(found.Pages[0].Snippet, "100 euros") {
		t.Fatalf("search_wiki: %+v", found)
	}
	var got out
	call(t, s, "get_wiki_page", map[string]any{"page": parent.ID}, &got)
	if len(got.Subpages) != 1 || got.Subpages[0].ID != child.ID {
		t.Fatalf("get_wiki_page: %+v", got)
	}
	// The text is Markdown, as update_wiki_page takes it.
	call(t, s, "get_wiki_page", map[string]any{"page": child.ID}, &got)
	if got.Text != "Refunds over **100 euros** go to the team lead." {
		t.Fatalf("get_wiki_page text: %q", got.Text)
	}
	call(t, s, "update_wiki_page", map[string]any{"page": child.ID, "body": "Refunds over 50 euros go to the lead.", "version": 1}, &got)
	if got.Version != 2 {
		t.Fatalf("update_wiki_page: %+v", got)
	}
	// A stale version is refused with the API's own answer.
	res := call(t, s, "update_wiki_page", map[string]any{"page": child.ID, "body": "Old", "version": 1}, nil)
	if !res.IsError || !strings.Contains(text(res), "page_changed") {
		t.Fatalf("stale update: %s", text(res))
	}
	call(t, s, "get_wiki_page", map[string]any{"page": child.ID}, &got)
	if !strings.Contains(got.Text, "50 euros") || got.Icon != "🧪" {
		t.Fatalf("after update: %+v", got)
	}

	// The icon changes alone, clears with "", and the API refuses what is not one emoji.
	call(t, s, "update_wiki_page", map[string]any{"page": child.ID, "icon": "📘"}, &got)
	if got.Icon != "📘" || got.Version != 3 {
		t.Fatalf("update icon: %+v", got)
	}
	call(t, s, "get_wiki_page", map[string]any{"page": child.ID}, &got)
	if got.Icon != "📘" || !strings.Contains(got.Text, "50 euros") {
		t.Fatalf("after icon: %+v", got)
	}
	var cleared, reread out
	call(t, s, "update_wiki_page", map[string]any{"page": child.ID, "icon": ""}, &cleared)
	if cleared.Icon != "" || cleared.Version != 4 {
		t.Fatalf("clear icon: %+v", cleared)
	}
	call(t, s, "get_wiki_page", map[string]any{"page": child.ID}, &reread)
	if reread.Icon != "" || reread.Version != 4 {
		t.Fatalf("after clearing: %+v", reread)
	}
	res = call(t, s, "update_wiki_page", map[string]any{"page": child.ID, "icon": "book"}, nil)
	if !res.IsError || !strings.Contains(text(res), "icon must be one emoji") {
		t.Fatalf("bad icon on update: %s", text(res))
	}
	res = call(t, s, "create_wiki_page", map[string]any{"title": "Bad icon", "icon": "📘📘"}, nil)
	if !res.IsError || !strings.Contains(text(res), "icon must be one emoji") {
		t.Fatalf("bad icon on create: %s", text(res))
	}

	// Read only: the write tools are not offered and do not run.
	ro := e.session(e.APIKey(e.WS, auth.ScopeWikiRead))
	res, err := ro.CallTool(e.Ctx, &mcp.CallToolParams{Name: "create_wiki_page", Arguments: map[string]any{"title": "Nope"}})
	if err == nil && !res.IsError {
		t.Fatal("create_wiki_page ran without wiki:write")
	}
	var n int
	e.Scalar(`SELECT count(*) FROM wiki_pages WHERE workspace_id = $1`, &n, e.WS.ID)
	if n != 2 {
		t.Fatalf("pages %d", n)
	}
	// Another workspace's key reads nothing of it.
	other := e.NewWorkspace()
	os := e.session(e.APIKey(other, auth.ScopeWikiRead))
	if res := call(t, os, "get_wiki_page", map[string]any{"page": child.ID}, nil); !res.IsError {
		t.Fatalf("other workspace read the page: %s", text(res))
	}
}

func TestWikiToolsKeepTheFormattingOfAPage(t *testing.T) {
	e := newEnv(t)
	s := e.session(e.APIKey(e.WS, auth.ScopeWikiRead, auth.ScopeWikiWrite))
	type out struct {
		ID      string `json:"id"`
		Text    string `json:"text"`
		Version int    `json:"version"`
	}
	src := "## Refunds\n\nOver *100 euros* goes to the **lead**.\\\nA second line.\n\n" +
		"| Plan | Limit |\n| --- | --- |\n| Free | 50 |\n\n---\n\n- [x] done\n- [ ] open\n"
	var page, got out
	call(t, s, "create_wiki_page", map[string]any{"title": "Refund policy", "body": src}, &page)
	call(t, s, "get_wiki_page", map[string]any{"page": page.ID}, &got)
	for _, want := range []string{"## Refunds", "*100 euros*", "**lead**", "| Plan | Limit |", "---", "- [x] done"} {
		if !strings.Contains(got.Text, want) {
			t.Fatalf("after create, the text lacks %q:\n%s", want, got.Text)
		}
	}
	// Reading a page and writing its text back changes nothing.
	read := got.Text
	call(t, s, "update_wiki_page", map[string]any{"page": page.ID, "body": read, "version": got.Version}, nil)
	call(t, s, "get_wiki_page", map[string]any{"page": page.ID}, &got)
	if got.Text != read {
		t.Fatalf("a read and write back changed the page:\n--- before\n%s\n--- after\n%s", read, got.Text)
	}
}

func TestWikiToolsKeepBlockIDsAndLinksToPages(t *testing.T) {
	e := newEnv(t)
	s := e.session(e.APIKey(e.WS, auth.ScopeWikiRead, auth.ScopeWikiWrite))
	type out struct {
		ID      string `json:"id"`
		Text    string `json:"text"`
		Version int    `json:"version"`
	}
	var target, page, got out
	call(t, s, "create_wiki_page", map[string]any{"title": "Escalation", "body": "Steps."}, &target)
	call(t, s, "create_wiki_page", map[string]any{"title": "Refunds"}, &page)
	const heading, para = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	e.Exec(`UPDATE wiki_pages SET body_html = $3 WHERE workspace_id = $1 AND id = $2`, e.WS.ID, page.ID,
		`<h2 data-block-id="`+heading+`">Steps</h2><p data-block-id="`+para+`">See <a data-type="page" data-id="`+target.ID+`" data-block="`+heading+`" href="/wiki/`+target.ID+`#`+heading+`" rel="nofollow noreferrer">Escalation</a>.</p>`)

	call(t, s, "get_wiki_page", map[string]any{"page": page.ID}, &got)
	if !strings.Contains(got.Text, "[Escalation](/wiki/"+target.ID+"#"+heading+")") {
		t.Fatalf("the link to a page is lost when it is read:\n%s", got.Text)
	}
	edited := strings.Replace(got.Text, "See", "Also see", 1)
	call(t, s, "update_wiki_page", map[string]any{"page": page.ID, "body": edited, "version": 1}, nil)

	var body string
	e.Scalar(`SELECT body_html FROM wiki_pages WHERE workspace_id = $1 AND id = $2`, &body, e.WS.ID, page.ID)
	for _, want := range []string{
		`<h2 data-block-id="` + heading + `">Steps</h2>`,
		`data-block-id="` + para + `"`,
		`data-type="page"`,
		`data-id="` + target.ID + `"`,
		`data-block="` + heading + `"`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("after an update the page lacks %s:\n%s", want, body)
		}
	}
}

func TestWikiToolsTakeAndGiveHTMLForEveryBlock(t *testing.T) {
	e := newEnv(t)
	s := e.session(e.APIKey(e.WS, auth.ScopeWikiRead, auth.ScopeWikiWrite))
	type out struct {
		ID      string `json:"id"`
		Text    string `json:"text"`
		HTML    string `json:"html"`
		Version int    `json:"version"`
	}
	const blocks = `<div data-type="toc"></div>` +
		`<p data-color="red" style="text-align: center">Centered</p>` +
		`<div data-type="columns"><div data-type="column"><p>a</p></div><div data-type="column"><p>b</p></div></div>` +
		`<details data-heading="2"><summary>Fold</summary><div data-type="detailsContent"><p>inside</p></div></details>` +
		`<p><time data-type="date" datetime="2026-12-11">Dec 11</time><script>alert(1)</script></p>`
	var page, got out
	call(t, s, "create_wiki_page", map[string]any{"title": "Blocks", "format": "html", "body": blocks}, &page)
	call(t, s, "get_wiki_page", map[string]any{"page": page.ID, "format": "html"}, &got)
	for _, want := range []string{`data-type="toc"`, `data-color="red"`, `text-align: center`, `data-type="column"`, `data-heading="2"`, `data-type="date"`} {
		if !strings.Contains(got.HTML, want) {
			t.Fatalf("after create the html lacks %s:\n%s", want, got.HTML)
		}
	}
	if strings.Contains(got.HTML, "<script") || got.Text != "" {
		t.Fatalf("html must be sanitized and the markdown text left out:\n%+v", got)
	}
	call(t, s, "update_wiki_page", map[string]any{"page": page.ID, "format": "html", "body": got.HTML + `<p>More</p>`, "version": got.Version}, nil)
	call(t, s, "get_wiki_page", map[string]any{"page": page.ID, "format": "html"}, &got)
	if !strings.Contains(got.HTML, `data-type="toc"`) || !strings.Contains(got.HTML, "More") {
		t.Fatalf("after update:\n%s", got.HTML)
	}
}

func TestCustomFieldTools(t *testing.T) {
	e := newEnv(t)
	tk := e.ticket("Order missing", "My order never arrived.")
	e.Exec(`INSERT INTO custom_fields (workspace_id, entity, key, name, type, options, required_on_solve, position) VALUES
		($1, 'ticket', 'customer', 'Customer', 'text', '[]', false, 0),
		($1, 'ticket', 'plan', 'Plan', 'select', '[{"id":"pro","label":"Pro","color":"blue"},{"id":"free","label":"Free","color":"gray"}]', true, 1),
		($1, 'contact', 'tier', 'Tier', 'text', '[]', false, 0)`, e.WS.ID)
	e.Exec(`INSERT INTO custom_fields (workspace_id, entity, key, name, type, options, position, archived)
		VALUES ($1, 'ticket', 'old', 'Old', 'text', '[]', 2, true)`, e.WS.ID)

	// tickets:read lists the definitions, archived ones only when asked.
	ro := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead))
	var defs struct {
		Fields []struct {
			Key             string `json:"key"`
			Type            string `json:"type"`
			RequiredOnSolve bool   `json:"required_on_solve"`
			Options         []struct {
				ID string `json:"id"`
			} `json:"options"`
		} `json:"fields"`
		Count int `json:"count"`
	}
	keys := func() []string {
		var k []string
		for _, f := range defs.Fields {
			k = append(k, f.Key)
		}
		return k
	}
	call(t, ro, "list_custom_fields", map[string]any{"entity": "ticket"}, &defs)
	if !slices.Equal(keys(), []string{"customer", "plan"}) || defs.Count != 2 {
		t.Fatalf("ticket fields: %+v", defs)
	}
	if p := defs.Fields[1]; p.Type != "select" || !p.RequiredOnSolve || len(p.Options) != 2 || p.Options[0].ID != "pro" {
		t.Fatalf("plan: %+v", p)
	}
	call(t, ro, "list_custom_fields", map[string]any{"entity": "ticket", "include_archived": true}, &defs)
	if !slices.Equal(keys(), []string{"customer", "plan", "old"}) {
		t.Fatalf("with archived: %v", keys())
	}
	call(t, ro, "list_custom_fields", nil, &defs)
	if !slices.Equal(keys(), []string{"customer", "plan", "tier"}) {
		t.Fatalf("all entities: %v", keys())
	}
	if res := call(t, ro, "list_custom_fields", map[string]any{"entity": "order"}, nil); !res.IsError {
		t.Fatal("unknown entity accepted")
	}

	rw := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead, auth.ScopeTicketsWrite))
	type written struct {
		ID     string         `json:"id"`
		Fields map[string]any `json:"fields"`
	}
	stored := func(id string) map[string]any {
		var raw []byte
		e.Scalar(`SELECT fields FROM tickets WHERE id = $1 AND workspace_id = $2`, &raw, id, e.WS.ID)
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		return m
	}

	// Created with values, which the result carries.
	var created written
	call(t, rw, "create_ticket", map[string]any{"email": "ana@example.com", "subject": "Upgrade",
		"fields": map[string]any{"customer": "Acme", "plan": "pro"}}, &created)
	if created.Fields["customer"] != "Acme" || created.Fields["plan"] != "pro" {
		t.Fatalf("create_ticket fields: %+v", created)
	}
	if f := stored(created.ID); f["customer"] != "Acme" || f["plan"] != "pro" {
		t.Fatalf("stored on create: %v", f)
	}

	// Fields alone are a change; they merge, and null clears one.
	var upd written
	call(t, rw, "update_ticket", map[string]any{"ticket": tk.ID.String(), "fields": map[string]any{"customer": "Globex"}}, &upd)
	call(t, rw, "update_ticket", map[string]any{"ticket": tk.ID.String(), "fields": map[string]any{"plan": "free"}}, &upd)
	if f := stored(tk.ID.String()); f["customer"] != "Globex" || f["plan"] != "free" || upd.Fields["customer"] != "Globex" {
		t.Fatalf("after merge: %v, result %+v", f, upd)
	}
	call(t, rw, "update_ticket", map[string]any{"ticket": tk.ID.String(), "fields": map[string]any{"customer": nil}}, &upd)
	if f := stored(tk.ID.String()); f["customer"] != nil || f["plan"] != "free" {
		t.Fatalf("after clear: %v", f)
	}

	// The API validates: a value that is not an option, or an unknown key, is refused with its answer.
	res := call(t, rw, "update_ticket", map[string]any{"ticket": tk.ID.String(), "fields": map[string]any{"plan": "gold"}}, nil)
	if !res.IsError || !strings.Contains(text(res), "Plan") {
		t.Fatalf("bad option: %s", text(res))
	}
	if res := call(t, rw, "create_ticket", map[string]any{"email": "bo@example.com", "subject": "X", "fields": map[string]any{"nope": "1"}}, nil); !res.IsError {
		t.Fatalf("unknown key: %s", text(res))
	}
	if f := stored(tk.ID.String()); f["plan"] != "free" {
		t.Fatalf("refused change stored: %v", f)
	}
	// Empty fields are no change.
	res = call(t, rw, "update_ticket", map[string]any{"ticket": tk.ID.String(), "fields": map[string]any{}}, nil)
	if !res.IsError || !strings.Contains(text(res), "nothing to change") {
		t.Fatalf("empty fields: %s", text(res))
	}
}
