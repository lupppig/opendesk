package core

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
)

// turnOnTOTP sets up and enables TOTP for c's account.
func turnOnTOTP(t *testing.T, c *client) {
	t.Helper()
	r := c.do("POST", "/v1/auth/totp/setup", nil)
	secret := r.str("secret")
	if r.Status != 200 || secret == "" {
		t.Fatalf("totp setup: %d %s", r.Status, r.Raw)
	}
	code, _ := totp.GenerateCode(secret, time.Now())
	if r := c.do("POST", "/v1/auth/totp/enable", map[string]any{"code": code}); r.Status != 200 {
		t.Fatalf("totp enable: %d %s", r.Status, r.Raw)
	}
}

// TestWorkspaceRequireTwoFactor: an owner with 2FA can require it; a member without it
// then gets 403 two_factor_required from the workspace's routes until they turn it on,
// while API keys keep working.
func TestWorkspaceRequireTwoFactor(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	owner, _ := e.signup("owner")
	wid := owner.newWorkspace("Two factor")
	agent, agentEmail := e.signup("agent")
	agent.workspace = wid
	if _, err := e.d.DB.Pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) SELECT $1, id, 'agent' FROM users WHERE email = $2`, wid, agentEmail); err != nil {
		t.Fatal(err)
	}
	key := owner.do("POST", "/v1/api-keys", map[string]any{"name": "Reader", "scopes": []string{"settings:read"}})
	if key.Status != 201 && key.Status != 200 {
		t.Fatalf("create key: %d %s", key.Status, key.Raw)
	}
	keyClient := e.client()
	keyClient.token = key.str("secret")

	// Only the owner changes it.
	if r := agent.do("PATCH", "/v1/workspace/security", map[string]any{"require_two_factor": true}); r.Status != 403 || r.str("code") != "forbidden" {
		t.Fatalf("agent changed the policy: %d %s", r.Status, r.Raw)
	}
	// The owner needs 2FA of their own first.
	if r := owner.do("PATCH", "/v1/workspace/security", map[string]any{"require_two_factor": true}); r.Status != 422 || r.str("code") != "owner_two_factor_required" {
		t.Fatalf("owner without 2FA turned it on: %d %s", r.Status, r.Raw)
	}
	turnOnTOTP(t, owner)
	r := owner.do("PATCH", "/v1/workspace/security", map[string]any{"require_two_factor": true})
	if r.Status != 200 || r.Body["require_two_factor"] != true {
		t.Fatalf("turn on: %d %s", r.Status, r.Raw)
	}
	var audits int
	_ = e.d.DB.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_logs WHERE workspace_id = $1 AND action = 'workspace.security_updated'`, wid).Scan(&audits)
	if audits != 1 {
		t.Fatalf("audit entries: %d", audits)
	}

	// The member without 2FA is refused, with a typed code, on the workspace's routes.
	for _, path := range []string{"/v1/workspace", "/v1/members"} {
		if r := agent.do("GET", path, nil); r.Status != 403 || r.str("code") != "two_factor_required" {
			t.Fatalf("%s without 2FA: %d %s", path, r.Status, r.Raw)
		}
	}
	if r := agent.do("POST", "/v1/realtime/token", nil); r.Status != 403 || r.str("code") != "two_factor_required" {
		t.Fatalf("realtime token without 2FA: %d %s", r.Status, r.Raw)
	}
	// Their account and their memberships still answer, and say why.
	r = agent.do("GET", "/v1/me", nil)
	if r.Status != 200 {
		t.Fatalf("me: %d %s", r.Status, r.Raw)
	}
	var me struct {
		Memberships []struct {
			Workspace         struct{ ID string }
			TwoFactorRequired bool `json:"two_factor_required"`
		}
	}
	_ = json.Unmarshal(r.Raw, &me)
	if len(me.Memberships) != 1 || me.Memberships[0].Workspace.ID != wid || !me.Memberships[0].TwoFactorRequired {
		t.Fatalf("membership does not say 2FA is required: %s", r.Raw)
	}

	// API keys are not affected.
	if r := keyClient.do("GET", "/v1/members", nil); r.Status != 200 {
		t.Fatalf("API key refused: %d %s", r.Status, r.Raw)
	}
	if _, ok := firstMember(t, keyClient)["two_factor"]; ok {
		t.Fatal("API key reads two_factor")
	}

	// Admins and owners see who has 2FA; agents never do.
	byID := map[string]any{}
	var list struct {
		Data []struct {
			User      struct{ Email string }
			TwoFactor *bool `json:"two_factor"`
		}
	}
	_ = json.Unmarshal(owner.do("GET", "/v1/members", nil).Raw, &list)
	for _, m := range list.Data {
		if m.TwoFactor == nil {
			t.Fatalf("owner does not see two_factor for %s", m.User.Email)
		}
		byID[m.User.Email] = *m.TwoFactor
	}
	if byID[agentEmail] != false || len(byID) != 2 {
		t.Fatalf("two_factor: %v", byID)
	}

	// Once the member turns on 2FA, the workspace opens.
	turnOnTOTP(t, agent)
	if r := agent.do("GET", "/v1/workspace", nil); r.Status != 200 {
		t.Fatalf("after enabling 2FA: %d %s", r.Status, r.Raw)
	}
	if m := firstMember(t, agent); m["two_factor"] != nil {
		t.Fatalf("agent reads two_factor: %v", m)
	}

	// Turning it off is the owner's too, and is logged.
	if r := owner.do("PATCH", "/v1/workspace/security", map[string]any{"require_two_factor": false}); r.Status != 200 || r.Body["require_two_factor"] != false {
		t.Fatalf("turn off: %d %s", r.Status, r.Raw)
	}
	_ = e.d.DB.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_logs WHERE workspace_id = $1 AND action = 'workspace.security_updated'`, wid).Scan(&audits)
	if audits != 2 {
		t.Fatalf("audit entries after turning off: %d", audits)
	}
}

// TestWorkspaceRequireTwoFactorStepUp: changing the policy is an owner-level operation:
// a session older than the recent-login window is refused.
func TestWorkspaceRequireTwoFactorStepUp(t *testing.T) {
	e := newEnv(t)
	owner, _ := e.signup("stale")
	wid := owner.newWorkspace("Stale owner")
	turnOnTOTP(t, owner)
	if _, err := e.d.DB.Pool.Exec(context.Background(), `UPDATE sessions SET created_at = now() - interval '13 hours'
		WHERE user_id = (SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner')`, wid); err != nil {
		t.Fatal(err)
	}
	if r := owner.do("PATCH", "/v1/workspace/security", map[string]any{"require_two_factor": true}); r.Status != 403 || r.str("code") != "reauth_required" {
		t.Fatalf("stale session changed the policy: %d %s", r.Status, r.Raw)
	}
}

func firstMember(t *testing.T, c *client) map[string]any {
	t.Helper()
	r := c.do("GET", "/v1/members", nil)
	if r.Status != 200 {
		t.Fatalf("members: %d %s", r.Status, r.Raw)
	}
	data, _ := r.Body["data"].([]any)
	if len(data) == 0 {
		t.Fatalf("no members: %s", r.Raw)
	}
	m, _ := data[0].(map[string]any)
	return m
}
