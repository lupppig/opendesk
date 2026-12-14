package integrations

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
)

// fakeLinear is Linear's OAuth, GraphQL API and MCP server on one origin.
type fakeLinear struct {
	t      *testing.T
	origin string
	mu     sync.Mutex
	inputs map[string]map[string]any // mutation → its input
	token  url.Values
}

func (f *fakeLinear) handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/mcp", &fakeMCP{bearer: "lin-app-token"})
	// The MCP server's own sign-in, for connections that act as whoever signs in.
	mux.HandleFunc("/.well-known/oauth-protected-resource/mcp", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"resource": f.origin + "/mcp", "authorization_servers": []string{f.origin}})
	})
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"issuer": f.origin, "authorization_endpoint": f.origin + "/authorize",
			"token_endpoint": f.origin + "/token", "registration_endpoint": f.origin + "/register", "code_challenge_methods_supported": []string{"S256"}})
	})
	mux.HandleFunc("/register", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"client_id": "mcp-dynamic"})
	})
	// Linear's OAuth for registered apps.
	mux.HandleFunc("/oauth/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		f.mu.Lock()
		f.token = r.PostForm
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "lin-app-token", "refresh_token": "lin-refresh",
			"expires_in": 86399, "token_type": "Bearer", "scope": "read write"})
	})
	mux.HandleFunc("/graphql", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer lin-app-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req struct {
			Query     string                    `json:"query"`
			Variables map[string]map[string]any `json:"variables"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case strings.Contains(req.Query, "issueCreate"):
			f.inputs["issueCreate"] = req.Variables["input"]
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"issueCreate": map[string]any{"success": true,
				"issue": map[string]any{"identifier": "ENG-7", "title": req.Variables["input"]["title"], "url": "https://linear.app/acme/issue/ENG-7/login-fails"}}}})
		case strings.Contains(req.Query, "commentCreate"):
			f.inputs["commentCreate"] = req.Variables["input"]
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"commentCreate": map[string]any{"success": true,
				"comment": map[string]any{"url": "https://linear.app/acme/issue/ENG-7#comment-1"}}}})
		case strings.Contains(req.Query, "teams"):
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"teams": map[string]any{"nodes": []any{
				map[string]any{"id": "7f4a9c1e-0000-4000-8000-000000000001", "key": "ENG", "name": "Engineering"}}}}})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"errors": []any{map[string]any{"message": "unknown query"}}})
		}
	})
	return mux
}

// useFakeLinear points the Linear catalog entry and its sign-in at f for one test.
func useFakeLinear(t *testing.T, f *fakeLinear) {
	srv := httptest.NewServer(f.handler())
	t.Cleanup(srv.Close)
	f.origin, f.t, f.inputs = srv.URL, t, map[string]map[string]any{}
	i := slices.IndexFunc(Catalog, func(p Provider) bool { return p.Key == "linear" })
	prevURL, prevSignIn := Catalog[i].URL, *linearSignIn
	Catalog[i].URL = srv.URL + "/mcp"
	*linearSignIn = appSignIn{Issuer: srv.URL, AuthorizeURL: srv.URL + "/oauth/authorize", TokenURL: srv.URL + "/oauth/token",
		Scope: prevSignIn.Scope, GraphQL: srv.URL + "/graphql"}
	t.Cleanup(func() { Catalog[i].URL, *linearSignIn = prevURL, prevSignIn })
}

// TestLinearAppActorNeedsARegisteredApp: without MCP_LINEAR_CLIENT_ID Linear signs in as
// it always has, and a registered app is never offered to the MCP server's own sign-in.
func TestLinearAppActorNeedsARegisteredApp(t *testing.T) {
	t.Setenv("MCP_LINEAR_CLIENT_ID", "")
	s := testService(t)
	if p, _ := provider("linear"); p.AppActor || s.appClient("linear") != nil {
		t.Fatalf("linear without an app = %+v", p)
	}
	if _, err := chooseActor("linear", "app"); err == nil {
		t.Fatal("acting as the app without an app")
	}
	if a, err := chooseActor("linear", ""); err != nil || a != "user" {
		t.Fatalf("default without an app = %q %v", a, err)
	}

	t.Setenv("MCP_LINEAR_CLIENT_ID", "lin-app")
	t.Setenv("MCP_LINEAR_CLIENT_SECRET", "lin-secret")
	if p, _ := provider("linear"); !p.AppActor {
		t.Fatalf("linear with an app = %+v", p)
	}
	if a, _ := chooseActor("linear", ""); a != "app" {
		t.Fatalf("default with an app = %q", a)
	}
	if a, _ := chooseActor("linear", "user"); a != "user" {
		t.Fatalf("act as me = %q", a)
	}
	if _, err := chooseActor("notion", "app"); err == nil {
		t.Fatal("a product without an app actor accepted one")
	}
	asm := &serverMetadata{Issuer: "https://mcp.linear.app", AuthorizationEndpoint: "https://mcp.linear.app/authorize",
		TokenEndpoint: "https://mcp.linear.app/token", ClientIDMetadataDocSupported: true, CodeChallengeMethods: []string{"S256"}}
	s.d.Cfg.APIURL = "https://api.test"
	if c, err := s.identify(context.Background(), "linear", asm); err != nil || c.ClientID == "lin-app" || c.RegisteredVia != "metadata_document" {
		t.Fatalf("the MCP server's sign-in got the registered app: %+v %v", c, err)
	}

	c := s.appClient("linear")
	au, _ := url.Parse(c.authorizeURL("st", "verifier-verifier-verifier-verifier-verifier"))
	q := au.Query()
	if au.Host != "linear.app" || au.Path != "/oauth/authorize" || q.Get("actor") != "app" || q.Get("client_id") != "lin-app" ||
		q.Get("scope") != "read,write" || q.Get("code_challenge_method") != "S256" || q.Has("resource") {
		t.Fatalf("authorize = %s", au)
	}
}

func TestAttribution(t *testing.T) {
	in := map[string]any{}
	attribution(in, "Ollie", "https://api.opendesk.sh/v1/public/bots/ollie/avatar.png")
	if in["createAsUser"] != "Ollie" || in["displayIconUrl"] != "https://api.opendesk.sh/v1/public/bots/ollie/avatar.png" {
		t.Fatalf("input = %v", in)
	}
	in = map[string]any{}
	attribution(in, "Ollie", "")
	if _, ok := in["displayIconUrl"]; ok || in["createAsUser"] != "Ollie" {
		t.Fatalf("input without a picture = %v", in)
	}
}

// TestLinearActsAsTheApp: connecting Linear with a registered app signs in with actor=app at
// Linear's own OAuth, uses that token on the MCP server, and opendesk's own tools create issues
// and comments that carry the AI agent's name.
func TestLinearActsAsTheApp(t *testing.T) {
	e, ws := apiEnv(t)
	f := &fakeLinear{}
	useFakeLinear(t, f)
	t.Setenv("MCP_LINEAR_CLIENT_ID", "lin-app")
	t.Setenv("MCP_LINEAR_CLIENT_SECRET", "lin-secret")
	admin := ws.Admin.As(ws)

	var cat struct {
		Data []Provider `json:"data"`
	}
	e.Do("GET", "/v1/integrations/catalog", ws.Viewer.As(ws), nil).Want(t, 200).JSON(t, &cat)
	if i := slices.IndexFunc(cat.Data, func(p Provider) bool { return p.Key == "linear" }); i < 0 || !cat.Data[i].AppActor {
		t.Fatalf("catalog = %+v", cat.Data)
	}

	r := e.Do("POST", "/v1/integrations", admin, map[string]any{"provider": "linear"}).Want(t, 201)
	var out struct {
		Integration  Integration `json:"integration"`
		AuthorizeURL string      `json:"authorize_url"`
	}
	r.JSON(t, &out)
	au, _ := url.Parse(out.AuthorizeURL)
	q := au.Query()
	if !strings.HasPrefix(out.AuthorizeURL, f.origin+"/oauth/authorize?") || q.Get("actor") != "app" || q.Get("client_id") != "lin-app" ||
		q.Get("scope") != "read,write" || q.Get("code_challenge") == "" || q.Has("resource") {
		t.Fatalf("authorize = %s", out.AuthorizeURL)
	}
	if out.Integration.Actor != "app" || out.Integration.Status != "pending" {
		t.Fatalf("integration = %+v", out.Integration)
	}

	// Linear sends the browser back; the code is exchanged at Linear's token endpoint.
	var nonce string
	for _, ck := range (&http.Response{Header: r.Header}).Cookies() {
		if ck.Name == oauthCookie {
			nonce = ck.Value
		}
	}
	req, _ := http.NewRequest("GET", e.Srv.URL+"/v1/integrations/oauth/callback?code=lin-code&state="+url.QueryEscape(q.Get("state")), nil)
	req.AddCookie(&http.Cookie{Name: oauthCookie, Value: nonce})
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if loc := resp.Header.Get("Location"); resp.StatusCode != 302 || !strings.Contains(loc, "connected=") {
		t.Fatalf("callback = %d %s", resp.StatusCode, loc)
	}
	if f.token.Get("grant_type") != "authorization_code" || f.token.Get("code") != "lin-code" || f.token.Get("client_id") != "lin-app" ||
		f.token.Get("client_secret") != "lin-secret" || f.token.Get("code_verifier") == "" || f.token.Has("resource") {
		t.Fatalf("token request = %v", f.token)
	}

	var list struct {
		Data []Integration `json:"data"`
	}
	e.Do("GET", "/v1/integrations", admin, nil).Want(t, 200).JSON(t, &list)
	x := list.Data[0]
	names := []string{}
	for _, tl := range x.Tools {
		names = append(names, tl.Name)
	}
	if x.Status != "connected" || x.Actor != "app" || !slices.Contains(names, "search_issues") ||
		!slices.Contains(names, linearCreateIssue) || !slices.Contains(names, linearComment) {
		t.Fatalf("connected = %+v (%v)", x, names)
	}
	var sealed string
	e.Scalar(`SELECT encode(oauth_enc, 'escape') FROM integrations WHERE id = $1`, &sealed, x.ID)
	if sealed == "" || strings.Contains(sealed, "lin-secret") {
		t.Fatal("the app's client is not stored sealed")
	}

	// The issue and the comment carry the AI agent's name.
	svc := For(e.D)
	res, err := svc.Call(e.Ctx, ws.ID, x.ID, linearCreateIssue, json.RawMessage(`{"team":"eng","title":"Login fails","description":"Customer can't sign in.","priority":2}`), CallApproved)
	if err != nil || res.IsError || !strings.Contains(res.Text(), "https://linear.app/acme/issue/ENG-7") {
		t.Fatalf("create = %+v %v", res, err)
	}
	in := f.inputs["issueCreate"]
	if in["createAsUser"] != "Ollie" || in["teamId"] != "7f4a9c1e-0000-4000-8000-000000000001" || in["title"] != "Login fails" || in["priority"] != float64(2) {
		t.Fatalf("issueCreate input = %v", in)
	}
	if _, ok := in["displayIconUrl"]; ok {
		t.Fatalf("a picture Linear cannot fetch was sent: %v", in)
	}
	if res, err := svc.Call(e.Ctx, ws.ID, x.ID, linearComment, json.RawMessage(`{"issueId":"ENG-7","body":"More details from the customer."}`), CallApproved); err != nil || res.IsError {
		t.Fatalf("comment = %+v %v", res, err)
	}
	if in := f.inputs["commentCreate"]; in["createAsUser"] != "Ollie" || in["issueId"] != "ENG-7" {
		t.Fatalf("commentCreate input = %v", in)
	}
	if _, err := svc.Call(e.Ctx, ws.ID, x.ID, linearCreateIssue, json.RawMessage(`{"team":"ENG","title":"x"}`), CallRead); err != ErrNeedsApproval {
		t.Fatalf("an issue was created without approval: %v", err)
	}
	if res, _ := svc.Call(e.Ctx, ws.ID, x.ID, linearCreateIssue, json.RawMessage(`{"team":"OPS","title":"x"}`), CallApproved); res == nil || !res.IsError ||
		!strings.Contains(res.Text(), "ENG (Engineering)") {
		t.Fatalf("unknown team = %+v", res)
	}

	// Act as me: the MCP server's own sign-in, without actor=app; the connection acts as the app
	// until that sign-in succeeds.
	var again struct {
		Integration  Integration `json:"integration"`
		AuthorizeURL string      `json:"authorize_url"`
	}
	e.Do("POST", "/v1/integrations/"+x.ID.String()+"/authorize", admin, map[string]any{"actor": "user"}).Want(t, 200).JSON(t, &again)
	au, _ = url.Parse(again.AuthorizeURL)
	if !strings.HasPrefix(again.AuthorizeURL, f.origin+"/authorize?") || au.Query().Has("actor") || au.Query().Get("client_id") != "mcp-dynamic" {
		t.Fatalf("authorize as me = %s", again.AuthorizeURL)
	}
	if again.Integration.Actor != "app" {
		t.Fatalf("actor before the sign-in = %s", again.Integration.Actor)
	}

	// Without the app, an app sign-in is refused.
	t.Setenv("MCP_LINEAR_CLIENT_ID", "")
	e.Do("POST", "/v1/integrations/"+x.ID.String()+"/authorize", admin, map[string]any{"actor": "app"}).Want(t, 422)
}
