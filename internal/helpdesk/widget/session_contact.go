package widget

// A widget session is not a contact. The widget starts a session on every page of the host
// site, so a contact per session is one per visitor and per crawler, almost none of whom ever
// write. A session starts without one and remembers what the host page said (sessionIdentity);
// the contact is made, or found for a verified user id, when the visitor starts a conversation:
// their first message, or a file they attach to it.

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/httpx"
)

// sessionIdentity is what a session without a contact remembers for it
// (widget_sessions.identity). UserID is set only when the session verified it (user_hash).
type sessionIdentity struct {
	UserID    string         `json:"user_id,omitempty"`
	Email     string         `json:"email,omitempty"`
	Name      string         `json:"name,omitempty"`
	AvatarURL string         `json:"avatar_url,omitempty"`
	Company   *widgetCompany `json:"company,omitempty"`
	// VouchedCompany is Company's id when a valid company_hash vouched for it, checked as the
	// session saw it: the contact's first message then creates and fills the company too.
	VouchedCompany string         `json:"vouched_company,omitempty"`
	Fields         map[string]any `json:"fields,omitempty"`
	Phone          string         `json:"phone,omitempty"`
}

// merge keeps what the session knew and takes what this request adds; a new verified user id
// replaces the identity, since it is someone else's.
func (s sessionIdentity) merge(userID, email, name string) sessionIdentity {
	if userID != "" && userID != s.UserID {
		s = sessionIdentity{UserID: userID}
	}
	if email != "" {
		s.Email = email
	}
	if name != "" {
		s.Name = name
	}
	return s
}

// verifiedProfile adds what only a verified session may set: the picture, the company (and
// whether company_hash vouched for it), the widget_ fields and the phone number, applied when
// the contact is made (syncProfile, applyVouchedCompany).
func (s sessionIdentity) verifiedProfile(avatar string, company *widgetCompany, fields map[string]any, phone, vouchedCompany string) sessionIdentity {
	if s.UserID == "" {
		return s
	}
	if avatar != "" && storable(avatar) {
		s.AvatarURL = avatar
	}
	if company != nil && storable(company.ID) && storable(company.Name) && storable(company.Domain) && storable(company.Fields) {
		s.Company, s.VouchedCompany = company, vouchedCompany
	}
	if p := cleanPhone(phone); p != "" {
		s.Phone = p
	}
	for k, v := range fields {
		if !storable(k) || !storable(v) {
			continue
		}
		if s.Fields == nil {
			s.Fields = map[string]any{}
		}
		s.Fields[k] = v
	}
	return s
}

// storable reports whether the session's identity can keep v: Postgres's jsonb holds no NUL
// character. A value that cannot is dropped, as syncProfile skips a value that does not fit.
func storable(v any) bool {
	switch x := v.(type) {
	case string:
		return !strings.ContainsRune(x, 0)
	case map[string]any:
		for k, e := range x {
			if !storable(k) || !storable(e) {
				return false
			}
		}
	case []any:
		for _, e := range x {
			if !storable(e) {
				return false
			}
		}
	}
	return true
}

// knownContact is the existing contact of a verified user id, or zero: nothing is made.
func knownContact(ctx context.Context, tx pgx.Tx, wid uuid.UUID, userID string) (uuid.UUID, error) {
	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT id FROM contacts WHERE workspace_id = $1 AND external_id = $2`, wid, userID).Scan(&id)
	if db.IsNotFound(err) {
		return uuid.Nil, nil
	}
	return id, err
}

// visitorContact is the visitor's contact, made when their session has none yet, from what
// the session remembered, and kept on the session from then on. The caller's transaction
// undoes it when the conversation is refused.
func (h *handler) visitorContact(ctx context.Context, tx pgx.Tx, p *auth.Principal) (uuid.UUID, error) {
	if p.ContactID != uuid.Nil {
		return p.ContactID, nil
	}
	var current *uuid.UUID
	var verified bool
	var idn sessionIdentity
	if err := tx.QueryRow(ctx, `SELECT contact_id, verified, identity FROM widget_sessions WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
		p.WorkspaceID, p.VisitorID).Scan(&current, &verified, &idn); err != nil {
		return uuid.Nil, err
	}
	id := uuid.Nil
	if current != nil {
		id = *current // another request of the session made it first
	} else {
		var err error
		if verified && idn.UserID != "" {
			id, err = h.verifiedContact(ctx, tx, p.WorkspaceID, idn.UserID, idn.Email, idn.Name)
		} else {
			id, err = h.newVisitorContact(ctx, tx, p.WorkspaceID, idn.Email, idn.Name)
		}
		if err != nil {
			return uuid.Nil, err
		}
		if verified && idn.UserID != "" {
			if err := widgetPicture(ctx, h.d, tx, p.WorkspaceID, id, idn.AvatarURL); err != nil {
				return uuid.Nil, err
			}
			if err := syncProfile(ctx, tx, p.WorkspaceID, id, idn.Company, idn.Fields, idn.Phone); err != nil {
				return uuid.Nil, err
			}
			// The host product vouched for this person: their contact is verified by identity.
			if err := markIdentityVerified(ctx, tx, p.WorkspaceID, id); err != nil {
				return uuid.Nil, err
			}
			if idn.VouchedCompany != "" {
				if err := applyVouchedCompany(ctx, tx, p.WorkspaceID, id, idn.VouchedCompany, idn.Company); err != nil {
					return uuid.Nil, err
				}
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE widget_sessions SET contact_id = $3, identity = '{}' WHERE workspace_id = $1 AND id = $2`,
			p.WorkspaceID, p.VisitorID, id); err != nil {
			return uuid.Nil, err
		}
	}
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT blocked FROM contacts WHERE workspace_id = $1 AND id = $2`, p.WorkspaceID, id).Scan(&blocked); err != nil {
		return uuid.Nil, err
	}
	if blocked {
		return uuid.Nil, httpx.E(http.StatusForbidden, "blocked", "This conversation is not available.")
	}
	p.ContactID = id
	return id, nil
}

// markIdentityVerified records that the host product vouched for the contact (a verified
// session), and tells the team when that changed their verification.
func markIdentityVerified(ctx context.Context, tx pgx.Tx, wid, cid uuid.UUID) error {
	changed, err := domain.MarkIdentityVerified(ctx, tx, wid, cid)
	if err != nil || !changed {
		return err
	}
	return publishContact(ctx, tx, wid, cid, "contact.updated")
}

// visitorContactNow is visitorContact in a transaction of its own: a file uploaded before the
// first message.
func (h *handler) visitorContactNow(ctx context.Context, p *auth.Principal) error {
	if p.ContactID != uuid.Nil {
		return nil
	}
	return h.d.DB.Tx(ctx, func(tx pgx.Tx) error {
		_, err := h.visitorContact(ctx, tx, p)
		return err
	})
}
