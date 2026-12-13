package core

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/audit"
	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/httpx"
)

// workspaceSecurityInput changes how members must sign in to the workspace.
type workspaceSecurityInput struct {
	RequireTwoFactor *bool `json:"require_two_factor,omitempty" doc:"Members reach the workspace only once their account has TOTP or a passkey"`
}

func (s *svc) registerWorkspaceSecurity(api huma.API) {
	register(s, api, huma.Operation{OperationID: "update-workspace-security", Method: http.MethodPatch, Path: "/v1/workspace/security",
		Summary: "Change how members must sign in", Tags: []string{"Workspace"},
		Description: "Owner only, with the second factor and a sign-in within 12 hours. Requiring two-factor authentication needs the owner's own account to have it. " +
			"While it is on, a member without TOTP or a passkey gets 403 two_factor_required from the workspace's routes; API keys and the widget are not affected."},
		func(ctx context.Context, in *struct{ Body workspaceSecurityInput }) (*struct{ Body CoreWorkspace }, error) {
			p, err := requireUserWorkspace(ctx, auth.RoleOwner)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			if p.GrantID != uuid.Nil || p.Assistant {
				return nil, httpx.Wrap(auth.ErrForbidden)
			}
			if err := s.requireMFA(ctx, p); err != nil {
				return nil, httpx.Wrap(err)
			}
			if err := requireRecentLogin(ctx, s.d.DB.Pool, p); err != nil {
				return nil, httpx.Wrap(err)
			}
			var w CoreWorkspace
			var gated []uuid.UUID
			err = s.tx(ctx, func(tx pgx.Tx) error {
				var was bool
				if err := tx.QueryRow(ctx, `SELECT require_two_factor FROM workspaces WHERE id = $1 FOR UPDATE`, p.WorkspaceID).Scan(&was); err != nil {
					return err
				}
				if v := in.Body.RequireTwoFactor; v != nil && *v != was {
					if *v {
						var has bool
						if err := tx.QueryRow(ctx, `SELECT `+auth.HasTwoFactorSQL("u")+` FROM users u WHERE u.id = $1`, p.UserID).Scan(&has); err != nil {
							return err
						}
						if !has {
							return httpx.E(422, "owner_two_factor_required", "Turn on two-factor authentication for your own account before requiring it for the workspace.")
						}
					}
					if _, err := tx.Exec(ctx, `UPDATE workspaces SET require_two_factor = $2, updated_at = now() WHERE id = $1`, p.WorkspaceID, *v); err != nil {
						return err
					}
					if err := audit.Log(ctx, tx, p, p.WorkspaceID, "workspace.security_updated", "workspace", &p.WorkspaceID,
						map[string]any{"require_two_factor": *v}); err != nil {
						return err
					}
					if *v {
						if gated, err = membersWithoutTwoFactor(ctx, tx, p.WorkspaceID); err != nil {
							return err
						}
					}
					if w, err = s.loadWorkspace(ctx, tx, p.WorkspaceID); err != nil {
						return err
					}
					return s.publishWorkspace(ctx, tx, w)
				}
				w, err = s.loadWorkspace(ctx, tx, p.WorkspaceID)
				return err
			})
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			// Their sockets reconnect with a token that no longer carries this workspace.
			s.disconnectAll(gated)
			return &struct{ Body CoreWorkspace }{w}, nil
		})
}

// membersWithoutTwoFactor lists the members of wid whose accounts have neither TOTP nor a passkey.
func membersWithoutTwoFactor(ctx context.Context, q pgx.Tx, wid uuid.UUID) ([]uuid.UUID, error) {
	rows, err := q.Query(ctx, `SELECT u.id FROM members m JOIN users u ON u.id = m.user_id
		WHERE m.workspace_id = $1 AND NOT `+auth.HasTwoFactorSQL("u"), wid)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}

// disconnectIfGated ends the live sockets of uid after their account lost its last second
// factor, when a workspace they are in requires one: the token they reconnect with leaves
// that workspace out.
func (s *svc) disconnectIfGated(ctx context.Context, uid uuid.UUID) {
	var gated bool
	err := s.d.DB.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM members m JOIN workspaces w ON w.id = m.workspace_id
		JOIN users u ON u.id = m.user_id WHERE m.user_id = $1 AND w.require_two_factor AND NOT `+auth.HasTwoFactorSQL("u")+`)`, uid).Scan(&gated)
	if err != nil {
		s.d.Log.Error("two-factor policy: check workspaces", "err", err)
		return
	}
	if gated {
		s.disconnect(uid, uuid.Nil)
	}
}
