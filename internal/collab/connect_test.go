package collab

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// fakeGoogleOAuth answers the token and userinfo endpoints for one Google account (its
// profile name with the profile scope, none when profileName is ""), and Gmail's send-as list.
func fakeGoogleOAuth(t *testing.T, w *world, address, profileName string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/token":
			_ = r.ParseForm()
			if r.Form.Get("code") != "good-code" || r.Form.Get("code_verifier") == "" || r.Form.Get("client_secret") != "gsecret" ||
				r.Form.Get("redirect_uri") != "http://api.test/v1/collab/accounts/oauth/google/callback" {
				rw.WriteHeader(400)
				_, _ = rw.Write([]byte(`{"error":"invalid_grant"}`))
				return
			}
			_, _ = rw.Write([]byte(`{"access_token":"at-1","refresh_token":"rt-1","expires_in":3600}`))
		case "/userinfo":
			if r.Header.Get("Authorization") != "Bearer at-1" {
				rw.WriteHeader(401)
				return
			}
			info := map[string]any{"email": address, "email_verified": true}
			if profileName != "" {
				info["name"] = profileName
			}
			_ = json.NewEncoder(rw).Encode(info)
		case "/gmail/v1/users/me/settings/sendAs":
			if r.Header.Get("Authorization") != "Bearer at-1" {
				rw.WriteHeader(401)
				return
			}
			_ = json.NewEncoder(rw).Encode(map[string]any{"sendAs": []map[string]any{
				{"sendAsEmail": "alias@other.test", "displayName": "Not this one"},
				{"sendAsEmail": address, "displayName": "Adam from Gmail", "isPrimary": true}}})
		default:
			rw.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	c := w.s.oauth[ProviderGoogle]
	c.tokenURL, c.userinfoURL, c.revokeURL = srv.URL+"/token", srv.URL+"/userinfo", ""
	w.s.gmailBase = srv.URL
}

func connectGoogle(t *testing.T, _ *world, srvURL string, body map[string]any, code string) *url.URL {
	t.Helper()
	return connectOAuthForTest(t, srvURL, ProviderGoogle, body, code, func(u *url.URL) {
		q := u.Query()
		if q.Get("access_type") != "offline" || q.Get("prompt") != "consent" || !hasScope(strings.Fields(q.Get("scope")), googleModifyScope) {
			t.Fatalf("auth url: %s", u)
		}
	})
}

// connectOAuthForTest runs a complete OAuth flow and returns the redirect target.
func connectOAuthForTest(t *testing.T, srvURL, provider string, body map[string]any, code string, checkAuthURL func(*url.URL)) *url.URL {
	t.Helper()
	endpoint := srvURL + "/v1/collab/accounts/oauth/" + provider
	var start struct {
		URL string `json:"url"`
	}
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", endpoint+"/start", strings.NewReader(string(b)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("start: %d", resp.StatusCode)
	}
	_ = json.NewDecoder(resp.Body).Decode(&start)
	var cookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == oauthCookie {
			cookie = c
		}
	}
	u, err := url.Parse(start.URL)
	if err != nil || cookie == nil || !cookie.HttpOnly || cookie.Path != oauthCookiePath {
		t.Fatalf("start url %v cookie %+v", err, cookie)
	}
	q := u.Query()
	if q.Get("code_challenge_method") != "S256" {
		t.Fatalf("auth url: %s", u)
	}
	checkAuthURL(u)
	cb, _ := http.NewRequest("GET", endpoint+"/callback?"+url.Values{"state": {q.Get("state")}, "code": {code}}.Encode(), nil)
	cb.AddCookie(cookie)
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	cbResp, err := client.Do(cb)
	if err != nil {
		t.Fatal(err)
	}
	cbResp.Body.Close()
	loc, err := url.Parse(cbResp.Header.Get("Location"))
	if err != nil || cbResp.StatusCode != http.StatusFound || !strings.HasPrefix(loc.String(), "http://app.test/settings/mail-accounts?") {
		t.Fatalf("callback: %d %s", cbResp.StatusCode, cbResp.Header.Get("Location"))
	}
	return loc
}

func TestOAuthConnect(t *testing.T) {
	w := newWorld(t)
	address := "adam-" + uuid.NewString()[:6] + "@gmail.test"
	fakeGoogleOAuth(t, w, address, "Adam Agent")
	team := w.team("Support", w.agent2)
	srv := w.api(w.agent)

	loc := connectGoogle(t, w, srv.URL, map[string]any{"visibility": "shared", "shared_with": map[string]any{"everyone": false,
		"team_ids": []uuid.UUID{team}, "user_ids": []uuid.UUID{}}}, "good-code")
	id, err := uuid.Parse(loc.Query().Get("connected"))
	if err != nil {
		t.Fatalf("redirect: %s", loc)
	}
	a := w.reload(&accountRow{ID: id})
	creds, _ := w.s.openCreds(a)
	if a.OwnerID == nil || *a.OwnerID != w.agent.UserID || a.Email != address || a.Name != address || a.DisplayName != "Adam Agent" ||
		a.Visibility != VisibilityShared || a.Status != "syncing" || creds.RefreshToken != "rt-1" {
		t.Fatalf("account: %+v", a)
	}
	aud, _ := loadAudience(w.ctx, w.d.DB.Pool, w.wid, &id, nil)
	if len(aud.TeamIDs) != 1 || aud.TeamIDs[0] != team {
		t.Fatalf("audience: %+v", aud)
	}
	if n := w.count(`SELECT count(*) FROM audit_logs WHERE workspace_id = $1 AND action = 'collab.account_connected' AND entity_id = $2
		AND NOT (data::text LIKE '%' || $3 || '%')`, w.wid, id, address); n != 1 {
		t.Fatal("no audit entry, or it names the address")
	}
	if n := w.count(`SELECT count(*) FROM river_job WHERE kind = 'collab.sync_account' AND args->>'account_id' = $1`, id.String()); n != 1 {
		t.Fatal("first sync not queued")
	}
	if n := w.count(`SELECT count(*) FROM events WHERE workspace_id = $1 AND type = 'collab.accounts' AND $2 = ANY(user_ids)`, w.wid, w.agent2.UserID); n != 1 {
		t.Fatal("the audience was not told")
	}

	// The same address again by its owner is a reconnect of the same account.
	mustExec(t, w.d, `UPDATE collab_accounts SET status = 'error', reconnect = true WHERE id = $1`, id)
	loc = connectGoogle(t, w, srv.URL, map[string]any{}, "good-code")
	if loc.Query().Get("connected") != id.String() {
		t.Fatalf("reconnect: %s", loc)
	}
	if a = w.reload(a); a.Reconnect || a.Status != "syncing" {
		t.Fatalf("after reconnect: %+v", a)
	}
	// By someone else: a conflict.
	loc = connectGoogle(t, w, w.api(w.agent2).URL, map[string]any{}, "good-code")
	if loc.Query().Get("error") != "account_conflict" {
		t.Fatalf("conflict: %s", loc)
	}
	// A refused code is a provider error; viewers cannot start.
	loc = connectGoogle(t, w, srv.URL, map[string]any{}, "bad-code")
	if loc.Query().Get("error") != "provider_error" {
		t.Fatalf("bad code: %s", loc)
	}
	if st := doJSON(t, "POST", w.api(w.viewer).URL+"/v1/collab/accounts/oauth/google/start", map[string]any{}, nil); st != 403 {
		t.Fatalf("viewer start: %d", st)
	}
	// A reconnect of someone else's private account is not found.
	if st := doJSON(t, "POST", w.api(w.agent2).URL+"/v1/collab/accounts/oauth/google/start", map[string]any{"account_id": id}, nil); st != 404 && st != 403 {
		t.Fatalf("foreign reconnect: %d", st)
	}
	// A forged state, or a missing cookie, is refused.
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(srv.URL + "/v1/collab/accounts/oauth/google/callback?state=x&code=good-code")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if !strings.Contains(resp.Header.Get("Location"), "error=oauth_state") {
		t.Fatalf("forged state: %s", resp.Header.Get("Location"))
	}
	// Not configured.
	w.s.oauth[ProviderMicrosoft].clientID = ""
	var e struct {
		Code string `json:"code"`
	}
	if st := doJSON(t, "POST", srv.URL+"/v1/collab/accounts/oauth/microsoft/start", map[string]any{}, &e); st != 422 || e.Code != "provider_not_configured" {
		t.Fatalf("microsoft off: %d %s", st, e.Code)
	}
	if got := w.s.providersOffered(); !got.Google || got.Microsoft || !got.IMAP {
		t.Fatalf("offered: %+v", got)
	}
}

func TestMicrosoftSharedMailboxConnect(t *testing.T) {
	w := newWorld(t)
	const (
		delegateAddress = "agent@example.com"
		delegateUPN     = "agent@example.onmicrosoft.com"
		mailbox         = "support@example.com"
	)
	tokenServer := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/token":
			_ = r.ParseForm()
			requested := strings.Fields(r.Form.Get("scope"))
			if r.Form.Get("grant_type") == "refresh_token" {
				if !hasScope(requested, msSharedReadWriteScope) || !hasScope(requested, msSharedSendScope) || hasScope(requested, msMailboxSettingsScope) {
					t.Errorf("refresh requested the wrong scopes: %v", requested)
				}
			} else if r.Form.Get("code_verifier") == "" {
				t.Error("code exchange did not use PKCE")
			}
			granted := r.Form.Get("scope")
			if r.Form.Get("code") == "missing-permission" {
				granted = msUserScope + " " + msSharedReadWriteScope
			}
			_ = json.NewEncoder(rw).Encode(map[string]any{"access_token": "at", "refresh_token": "rt", "expires_in": 3600, "scope": granted})
		case "/me":
			_ = json.NewEncoder(rw).Encode(map[string]string{"mail": delegateAddress, "userPrincipalName": delegateUPN, "displayName": "The delegate"})
		case "/users/" + mailbox + "/mailFolders/inbox":
			if r.Header.Get("Authorization") != "Bearer at" || r.URL.Query().Get("$select") != "id" {
				t.Error("shared mailbox access was not checked with the delegated token")
			}
			_, _ = rw.Write([]byte(`{"id":"inbox-id"}`))
		case "/users/denied@example.com/mailFolders/inbox":
			rw.WriteHeader(http.StatusForbidden)
		default:
			t.Errorf("unexpected OAuth or Graph request: %s", r.URL.Path)
			rw.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(tokenServer.Close)
	w.s.oauth[ProviderMicrosoft].tokenURL = tokenServer.URL + "/token"
	w.s.graphBase = tokenServer.URL

	checkScopes := func(shared bool, loginHint string) func(*url.URL) {
		return func(u *url.URL) {
			q := u.Query()
			scopes := strings.Fields(q.Get("scope"))
			if hasScope(scopes, msSharedReadWriteScope) != shared || hasScope(scopes, msSharedSendScope) != shared ||
				hasScope(scopes, msMailboxSettingsScope) == shared || q.Get("login_hint") != loginHint {
				t.Fatalf("wrong scopes or login hint on the authorization request: %v, %q", scopes, q.Get("login_hint"))
			}
		}
	}
	srv := w.api(w.agent)
	own := connectOAuthForTest(t, srv.URL, ProviderMicrosoft, map[string]any{}, "good-code", checkScopes(false, ""))
	ownID, err := uuid.Parse(own.Query().Get("connected"))
	if err != nil {
		t.Fatalf("personal connection: %s", own)
	}
	withShared := map[string]any{"shared_mailbox": strings.ToUpper(mailbox), "email": delegateUPN}
	initial := connectOAuthForTest(t, srv.URL, ProviderMicrosoft, withShared, "good-code", checkScopes(true, delegateUPN))
	id, err := uuid.Parse(initial.Query().Get("connected"))
	if err != nil || id == ownID {
		t.Fatalf("shared connection: %s", initial)
	}
	a := w.reload(&accountRow{ID: id})
	if a.Email != mailbox || a.DisplayName != mailbox || a.Config.MicrosoftDelegate != delegateUPN {
		t.Fatalf("shared mailbox and delegate were not stored separately: %+v", a)
	}
	var accounts []MailAccount
	if status := doJSON(t, "GET", srv.URL+"/v1/collab/accounts", nil, &accounts); status != http.StatusOK || len(accounts) != 2 {
		t.Fatalf("mail account list: %d %+v", status, accounts)
	}
	for _, account := range accounts {
		if account.MicrosoftSharedMailbox != (account.ID == id) {
			t.Fatalf("incorrect shared mailbox capability: %+v", account)
		}
	}
	sealed, err := w.s.sealCreds(credentials{RefreshToken: "rt"})
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, w.d, `UPDATE collab_accounts SET credentials_enc = $2 WHERE id = $1`, id, sealed)
	if _, err := w.s.accessToken(w.ctx, w.reload(a)); err != nil {
		t.Fatalf("refresh: %v", err)
	}

	loc := connectOAuthForTest(t, srv.URL, ProviderMicrosoft, map[string]any{"account_id": id}, "good-code", checkScopes(true, delegateUPN))
	if loc.Query().Get("connected") != id.String() {
		t.Fatalf("reconnect: %s", loc)
	}
	for _, existing := range []uuid.UUID{id, ownID} {
		st := doJSON(t, "POST", srv.URL+"/v1/collab/accounts/oauth/microsoft/start", map[string]any{
			"account_id": existing, "shared_mailbox": "other@example.com",
		}, nil)
		if st != http.StatusConflict {
			t.Fatalf("changing a connected mailbox: %d", st)
		}
	}

	loc = connectOAuthForTest(t, srv.URL, ProviderMicrosoft, map[string]any{"shared_mailbox": "denied@example.com"}, "good-code", checkScopes(true, ""))
	if loc.Query().Get("error") != "shared_mailbox_access" {
		t.Fatalf("a refused mailbox was connected: %s", loc)
	}
	loc = connectOAuthForTest(t, srv.URL, ProviderMicrosoft, withShared, "missing-permission", checkScopes(true, delegateUPN))
	if loc.Query().Get("error") != "shared_mailbox_permissions" {
		t.Fatalf("an incomplete grant was accepted: %s", loc)
	}
	if n := w.count(`SELECT count(*) FROM collab_accounts WHERE workspace_id = $1`, w.wid); n != 2 {
		t.Fatalf("expected two accounts, got %d", n)
	}
}

// TestConnectStartsHistory: the older mail chosen while connecting is imported from the
// first sync on; none chosen, none is.
func TestConnectStartsHistory(t *testing.T) {
	w := newWorld(t)
	srv := w.api(w.agent)
	address := "adam-" + uuid.NewString()[:6] + "@gmail.test"
	fakeGoogleOAuth(t, w, address, "Adam Agent")
	since := time.Now().AddDate(-1, 0, 0).UTC().Truncate(time.Second)
	loc := connectGoogle(t, w, srv.URL, map[string]any{"history": map[string]any{"since": since}}, "good-code")
	id, err := uuid.Parse(loc.Query().Get("connected"))
	if err != nil {
		t.Fatalf("redirect: %s", loc)
	}
	h, err := loadHistory(w.ctx, w.d.DB.Pool, id)
	if err != nil || h == nil || h.Status != HistoryRunning || h.Since == nil || !h.Since.Equal(since) || h.RequestedBy == nil || *h.RequestedBy != w.agent.UserID {
		t.Fatalf("history: %+v %v", h, err)
	}
	if n := w.count(`SELECT count(*) FROM audit_logs WHERE workspace_id = $1 AND action = 'collab.history_import' AND entity_id = $2`, w.wid, id); n != 1 {
		t.Fatal("the import was not audited")
	}
	// Connecting it again keeps the import as it is.
	mustExec(t, w.d, `UPDATE collab_history SET status = 'done' WHERE account_id = $1`, id)
	connectGoogle(t, w, srv.URL, map[string]any{"history": map[string]any{}}, "good-code")
	if h, _ = loadHistory(w.ctx, w.d.DB.Pool, id); h.Status != HistoryDone || h.Since == nil {
		t.Fatalf("reconnected: %+v", h)
	}

	// All mail, for an account connected without a range: none.
	other := "bea-" + uuid.NewString()[:6] + "@gmail.test"
	fakeGoogleOAuth(t, w, other, "Bea Agent")
	loc = connectGoogle(t, w, w.api(w.agent2).URL, map[string]any{"history": map[string]any{"since": nil}}, "good-code")
	id2, _ := uuid.Parse(loc.Query().Get("connected"))
	if h, _ := loadHistory(w.ctx, w.d.DB.Pool, id2); h == nil || h.Since != nil {
		t.Fatalf("all mail: %+v", h)
	}
	third := "olive-" + uuid.NewString()[:6] + "@gmail.test"
	fakeGoogleOAuth(t, w, third, "Olive Owner")
	loc = connectGoogle(t, w, w.api(w.owner).URL, map[string]any{}, "good-code")
	id3, _ := uuid.Parse(loc.Query().Get("connected"))
	if h, _ := loadHistory(w.ctx, w.d.DB.Pool, id3); h != nil {
		t.Fatalf("none chosen: %+v", h)
	}
	// A start in the future is refused before the sign-in.
	var e struct {
		Status int `json:"status"`
	}
	if st := doJSON(t, "POST", srv.URL+"/v1/collab/accounts/oauth/google/start", map[string]any{"history": map[string]any{"since": time.Now().Add(time.Hour)}}, &e); st != 422 {
		t.Fatalf("future: %d", st)
	}
}

func TestIMAPConnectRoute(t *testing.T) {
	w := newWorld(t)
	srv := w.api(w.agent)
	body := map[string]any{"email": "me@example.com", "imap_host": "127.0.0.1", "imap_port": 1, "imap_tls": "tls", "password": "pw",
		"smtp_host": "127.0.0.1", "smtp_port": 1, "smtp_tls": "tls", "visibility": "private"}
	var e struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}
	if st := doJSON(t, "POST", srv.URL+"/v1/collab/accounts/imap", body, &e); st != 422 || e.Code != "connection_failed" || e.Detail == "" {
		t.Fatalf("closed port: %d %+v", st, e)
	}
	w.d.Cfg.CollabIMAP = false
	defer func() { w.d.Cfg.CollabIMAP = true }()
	if st := doJSON(t, "POST", srv.URL+"/v1/collab/accounts/imap", body, &e); st != 422 || e.Code != "imap_unavailable" {
		t.Fatalf("imap off: %d %+v", st, e)
	}
}

// TestOAuthConnectNameFromGmail: a Google account without a profile name takes its From
// name from its Gmail send-as address.
func TestOAuthConnectNameFromGmail(t *testing.T) {
	w := newWorld(t)
	address := "adam-" + uuid.NewString()[:6] + "@gmail.test"
	fakeGoogleOAuth(t, w, address, "")
	srv := w.api(w.agent)
	loc := connectGoogle(t, w, srv.URL, map[string]any{"visibility": "private"}, "good-code")
	id, err := uuid.Parse(loc.Query().Get("connected"))
	if err != nil {
		t.Fatalf("redirect: %s", loc)
	}
	if a := w.reload(&accountRow{ID: id}); a.DisplayName != "Adam from Gmail" {
		t.Fatalf("display name %q", a.DisplayName)
	}
}
