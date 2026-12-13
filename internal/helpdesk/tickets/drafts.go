package tickets

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/deps"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/events"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/httpx"
)

// A ticket's shared draft (contracts/api.md "Drafts"): one pending reply body on the
// ticket, staged by a teammate or an API client (an AI agent over MCP) for whoever opens
// the ticket next. Every teammate who can see the ticket sees the same text in their
// composer, edits it and saves it again or sends it as their own reply through the normal reply
// path, which clears the draft (domain.AddMessage). Staging again replaces it; a save that names
// the version it started from is refused once someone else saved since. The draft is the
// ticket's, never the staging credential's, and so are the files it holds: any teammate who sees
// the ticket may open them and send them with it.

// TicketDraft is a ticket's pending reply body.
type TicketDraft struct {
	TicketID uuid.UUID `json:"ticket_id"`
	BodyHTML string    `json:"body_html"`
	BodyText string    `json:"body_text"`
	// Attachments are the files staged with it, still unsent.
	Attachments []domain.Attachment `json:"attachments"`
	By          TicketDraftBy       `json:"by"`
	UpdatedAt   time.Time           `json:"updated_at"`
	// Version moves on with every save; a save names the one it started from.
	Version int `json:"version"`
}

// TicketDraftBy is who staged the draft: a teammate, or an API key by its name.
type TicketDraftBy struct {
	Type string          `json:"type" enum:"user,api"`
	Name string          `json:"name"`
	User *domain.UserRef `json:"user,omitempty"`
}

// TicketDraftInput is PUT /v1/tickets/{id}/draft.
type TicketDraftInput struct {
	BodyHTML      string   `json:"body_html" minLength:"1" maxLength:"500000"`
	AttachmentIDs []string `json:"attachment_ids,omitempty" maxItems:"20" doc:"Files staged with it: your uploads not on a message yet, or files this draft already holds. Saving replaces the list"`
	Version       *int     `json:"version,omitempty" minimum:"0" doc:"The version this save started from, 0 for a new draft; when someone saved since, it answers 409 draft_changed. Left out, it always applies"`
}

const draftSelect = `SELECT d.ticket_id, d.body_html, d.body_text, d.updated_at, d.version, d.attachment_ids, u.id, u.name, u.email, u.avatar_url, k.name
FROM ticket_drafts d LEFT JOIN users u ON u.id = d.author_id LEFT JOIN api_keys k ON k.id = d.api_key_id
WHERE d.workspace_id = $1 AND d.ticket_id = $2`

func scanDraft(row pgx.Row) (TicketDraft, []uuid.UUID, error) {
	var d TicketDraft
	var ids []uuid.UUID
	var uID *uuid.UUID
	var uName, uEmail, uAvatar, keyName *string
	if err := row.Scan(&d.TicketID, &d.BodyHTML, &d.BodyText, &d.UpdatedAt, &d.Version, &ids, &uID, &uName, &uEmail, &uAvatar, &keyName); err != nil {
		return d, nil, err
	}
	switch {
	case uID != nil:
		d.By = TicketDraftBy{Type: "user", Name: str(uName), User: &domain.UserRef{ID: *uID, Name: str(uName), Email: str(uEmail), AvatarURL: domain.Avatar(str(uAvatar))}}
	case keyName != nil:
		d.By = TicketDraftBy{Type: "api", Name: *keyName}
	default:
		d.By = TicketDraftBy{Type: "api", Name: "API"}
	}
	return d, ids, nil
}

// loadDraft returns the ticket's draft, or nil when it has none.
func loadDraft(ctx context.Context, q db.Querier, wid, tid uuid.UUID) (*TicketDraft, error) {
	d, ids, err := scanDraft(q.QueryRow(ctx, draftSelect, wid, tid))
	if db.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if d.Attachments, err = loadUploads(ctx, q, wid, ids); err != nil {
		return nil, err
	}
	return &d, nil
}

// loadUploads returns the unsent uploads among ids that are still there, oldest first: a purged
// upload, or one a message took, drops out of the draft holding it.
func loadUploads(ctx context.Context, q db.Querier, wid uuid.UUID, ids []uuid.UUID) ([]domain.Attachment, error) {
	if len(ids) == 0 {
		return []domain.Attachment{}, nil
	}
	rows, err := q.Query(ctx, `SELECT id, filename, content_type, size_bytes, inline FROM attachments
		WHERE workspace_id = $1 AND id = ANY($2) AND message_id IS NULL ORDER BY created_at`, wid, ids)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (domain.Attachment, error) {
		var a domain.Attachment
		err := r.Scan(&a.ID, &a.Filename, &a.ContentType, &a.SizeBytes, &a.Inline)
		a.URL = domain.AttachmentURL(a.ID)
		return a, err
	})
}

// checkTicketAttachments confirms attIDs may go on a reply, a note or a draft of the ticket: files
// the ticket's shared draft holds, which every teammate who sees the ticket may send, and for the
// rest the caller's own unsent uploads (hd.CheckAttachments). Every id is checked against the
// workspace.
func checkTicketAttachments(ctx context.Context, q db.Querier, wid, tid uuid.UUID, attIDs []uuid.UUID, by hd.Uploader) error {
	if len(attIDs) == 0 {
		return nil
	}
	var held []uuid.UUID
	if err := q.QueryRow(ctx, `SELECT COALESCE(array_agg(a.id), '{}') FROM attachments a
		JOIN ticket_drafts d ON d.workspace_id = a.workspace_id AND d.ticket_id = $2 AND a.id = ANY(d.attachment_ids)
		WHERE a.workspace_id = $1 AND a.id = ANY($3) AND a.message_id IS NULL
		AND a.kb_article_id IS NULL AND a.changelog_entry_id IS NULL`, wid, tid, attIDs).Scan(&held); err != nil {
		return err
	}
	rest := make([]uuid.UUID, 0, len(attIDs))
	for _, id := range attIDs {
		if !slices.Contains(held, id) {
			rest = append(rest, id)
		}
	}
	return hd.CheckAttachments(ctx, q, wid, rest, by)
}

func draftChanged() error {
	return httpx.E(http.StatusConflict, "draft_changed", "Someone else saved this draft since you opened it. Load their version, or save yours again to replace it.")
}

func publishDraft(ctx context.Context, tx pgx.Tx, wid, tid uuid.UUID, d *TicketDraft) error {
	_, err := events.Publish(ctx, tx, events.Event{WorkspaceID: wid, Type: "ticket_draft.updated", TicketID: &tid,
		Data: map[string]any{"ticket_id": tid, "draft": d}})
	return err
}

func registerDrafts(d *deps.Deps, api huma.API) {
	tags := []string{"Tickets"}
	type input struct {
		ID string `path:"id"`
	}

	huma.Register(api, huma.Operation{OperationID: "get-ticket-draft", Method: http.MethodGet, Path: "/v1/tickets/{id}/draft",
		Summary: "Get the shared draft", Description: "The reply staged on the ticket for a teammate to review and send, or null.", Tags: tags},
		func(ctx context.Context, in *input) (*struct {
			Body struct {
				TicketDraft *TicketDraft `json:"draft"`
			}
		}, error) {
			p, err := auth.RequireWorkspace(ctx, auth.RoleViewer, auth.ScopeTicketsRead)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			tid, err := domain.ResolveVisibleTicket(ctx, d.DB.Pool, p, in.ID)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			out := &struct {
				Body struct {
					TicketDraft *TicketDraft `json:"draft"`
				}
			}{}
			if out.Body.TicketDraft, err = loadDraft(ctx, d.DB.Pool, p.WorkspaceID, tid); err != nil {
				return nil, httpx.Wrap(err)
			}
			return out, nil
		})

	huma.Register(api, huma.Operation{OperationID: "put-ticket-draft", Method: http.MethodPut, Path: "/v1/tickets/{id}/draft",
		Summary: "Save the shared draft", Description: "Stages a reply on the ticket, with its files, without sending it. Every teammate who opens the ticket " +
			"sees it in their composer, edits it and saves it again or sends it as their own reply. Saving replaces it; a reply going out clears it. " +
			"Send the `version` the edit started from (0 for a new draft): when someone saved since, it answers `409 draft_changed` and changes nothing.", Tags: tags},
		func(ctx context.Context, in *struct {
			ID   string `path:"id"`
			Body TicketDraftInput
		}) (*struct{ Body TicketDraft }, error) {
			p, err := auth.RequireWorkspace(ctx, auth.RoleAgent, auth.ScopeTicketsWrite)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			html := hd.SanitizeRich(in.Body.BodyHTML)
			text := hd.HTMLToText(html)
			if text == "" && !strings.Contains(html, "<img") {
				return nil, httpx.Validation("the draft is empty")
			}
			attIDs, err := hd.ParseAttachmentIDs(in.Body.AttachmentIDs)
			if err != nil {
				return nil, err
			}
			var out TicketDraft
			err = d.DB.Tx(ctx, func(tx pgx.Tx) error {
				tid, err := domain.ResolveVisibleTicket(ctx, tx, p, in.ID)
				if err != nil {
					return err
				}
				// The draft as it stands, held until this save is in; 0 when there is none.
				var current int
				if err := tx.QueryRow(ctx, `SELECT version FROM ticket_drafts WHERE workspace_id = $1 AND ticket_id = $2 FOR UPDATE`,
					p.WorkspaceID, tid).Scan(&current); err != nil && !db.IsNotFound(err) {
					return err
				}
				if in.Body.Version != nil && *in.Body.Version != current {
					return draftChanged()
				}
				if err := checkTicketAttachments(ctx, tx, p.WorkspaceID, tid, attIDs, hd.Uploader{User: p.ActorUserID(), APIKey: p.ActorAPIKeyID()}); err != nil {
					return err
				}
				// A draft staged meanwhile by someone else is not replaced by a save meant as a new one.
				tag, err := tx.Exec(ctx, `INSERT INTO ticket_drafts (ticket_id, workspace_id, body_html, body_text, attachment_ids, author_id, api_key_id)
					VALUES ($1, $2, $3, $4, $5, $6, $7)
					ON CONFLICT (ticket_id) DO UPDATE SET body_html = EXCLUDED.body_html, body_text = EXCLUDED.body_text,
						attachment_ids = EXCLUDED.attachment_ids, author_id = EXCLUDED.author_id, api_key_id = EXCLUDED.api_key_id,
						version = ticket_drafts.version + 1, updated_at = now()
					WHERE $8::int IS NULL OR ticket_drafts.version = $8`,
					tid, p.WorkspaceID, html, text, attIDs, p.ActorUserID(), p.ActorAPIKeyID(), in.Body.Version)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					return draftChanged()
				}
				dr, err := loadDraft(ctx, tx, p.WorkspaceID, tid)
				if err != nil {
					return err
				}
				out = *dr
				return publishDraft(ctx, tx, p.WorkspaceID, tid, dr)
			})
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			return &struct{ Body TicketDraft }{out}, nil
		})

	huma.Register(api, huma.Operation{OperationID: "delete-ticket-draft", Method: http.MethodDelete, Path: "/v1/tickets/{id}/draft",
		Summary: "Discard the shared draft", Description: "Nothing is sent. Idempotent.", Tags: tags, DefaultStatus: http.StatusNoContent},
		func(ctx context.Context, in *input) (*struct{}, error) {
			p, err := auth.RequireWorkspace(ctx, auth.RoleAgent, auth.ScopeTicketsWrite)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			err = d.DB.Tx(ctx, func(tx pgx.Tx) error {
				tid, err := domain.ResolveVisibleTicket(ctx, tx, p, in.ID)
				if err != nil {
					return err
				}
				return domain.ClearTicketDraft(ctx, tx, p.WorkspaceID, tid)
			})
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			return nil, nil
		})
}
