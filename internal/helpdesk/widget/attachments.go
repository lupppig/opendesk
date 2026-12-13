package widget

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/helpdesk/wiki"
	"github.com/useopendesk/opendesk/internal/httpx"
	"github.com/useopendesk/opendesk/internal/storage"
)

func (h *handler) registerAttachments(api huma.API, r chi.Router) {
	huma.Register(api, huma.Operation{OperationID: "upload-attachment", Method: http.MethodPost, Path: "/v1/attachments",
		Summary: "Upload an attachment", Description: "Stores a file (max 25 MB) as an unattached upload. Send its id in attachment_ids to attach it.",
		Tags: []string{"Attachments"}, DefaultStatus: http.StatusCreated, MaxBodyBytes: hd.MaxAttachmentUploadBody,
		Middlewares: huma.Middlewares{hd.LimitAttachmentUploadBody(api)}},
		func(ctx context.Context, in *hd.AttachmentUploadInput) (*hd.AttachmentUploadOutput, error) {
			defer in.Close()
			p, err := auth.RequireWorkspace(ctx, auth.RoleAgent, auth.ScopeTicketsWrite)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			a, err := in.Save(ctx, h.d.Storage, h.d.DB.Pool, hd.Upload{
				WorkspaceID: p.WorkspaceID, UploadedBy: p.ActorUserID(), UploadedByAPIKey: p.ActorAPIKeyID()})
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			return &hd.AttachmentUploadOutput{Body: a}, nil
		})

	huma.Register(api, huma.Operation{OperationID: "widget-upload-attachment", Method: http.MethodPost, Path: "/v1/widget/attachments",
		Summary: "Upload a file from the chat widget", Tags: []string{"Widget"}, DefaultStatus: http.StatusCreated,
		MaxBodyBytes: hd.MaxAttachmentUploadBody, Middlewares: huma.Middlewares{hd.LimitAttachmentUploadBody(api)}},
		func(ctx context.Context, in *struct {
			hd.AttachmentUploadInput
			Origin string `header:"Origin"`
		}) (*hd.AttachmentUploadOutput, error) {
			defer in.Close()
			p, g, err := h.visitorWidget(ctx, in.Origin)
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			if !takesUploads(g.Settings) {
				return nil, errAttachmentsOff
			}
			if err := h.allowWrite(p, "upload", uploadLimit); err != nil {
				return nil, err
			}
			// A file for the first message makes the contact, as the message would.
			if err := h.visitorContactNow(ctx, p); err != nil {
				return nil, httpx.Wrap(err)
			}
			a, err := in.Save(ctx, h.d.Storage, h.d.DB.Pool, hd.Upload{WorkspaceID: p.WorkspaceID, UploadedByContact: &p.ContactID,
				Accept: visitorAccept(g.Settings)})
			if err != nil {
				return nil, httpx.Wrap(err)
			}
			return &hd.AttachmentUploadOutput{Body: a}, nil
		})

	r.Get("/v1/attachments/{id}", h.download)
}

type storedAttachment struct {
	WorkspaceID      uuid.UUID
	Filename         string
	ContentType      string
	Size             int64
	Key              string
	UploaderContact  *uuid.UUID
	UploaderUser     *uuid.UUID
	UploaderKey      *uuid.UUID
	TicketContact    *uuid.UUID
	MessageKind      *string
	TicketDeleted    bool
	MessageDeleted   bool
	TicketIsAttached bool
	TicketTeam       *uuid.UUID
	TicketAssignee   *uuid.UUID
	WikiPage         *uuid.UUID
	KbArticle        *uuid.UUID
	ChangelogEntry   *uuid.UUID
	// The ticket whose shared draft holds an upload not yet sent, if one does.
	DraftHeld     bool
	DraftTeam     *uuid.UUID
	DraftAssignee *uuid.UUID
}

func loadStored(ctx context.Context, q db.Querier, id uuid.UUID) (storedAttachment, error) {
	var a storedAttachment
	err := q.QueryRow(ctx, `SELECT a.workspace_id, a.filename, a.content_type, a.size_bytes, a.storage_key,
		a.uploaded_by_contact_id, a.uploaded_by, a.uploaded_by_api_key_id, t.contact_id, m.kind,
		COALESCE(t.deleted_at IS NOT NULL, false), COALESCE(m.deleted_at IS NOT NULL, false), m.id IS NOT NULL, t.team_id, t.assignee_id, a.wiki_page_id,
		a.kb_article_id, a.changelog_entry_id, dt.id IS NOT NULL, dt.team_id, dt.assignee_id
		FROM attachments a LEFT JOIN messages m ON m.id = a.message_id LEFT JOIN tickets t ON t.id = m.ticket_id
		LEFT JOIN LATERAL (SELECT x.id, x.team_id, x.assignee_id FROM ticket_drafts td JOIN tickets x ON x.id = td.ticket_id
			WHERE a.message_id IS NULL AND td.workspace_id = a.workspace_id AND a.id = ANY(td.attachment_ids) AND x.deleted_at IS NULL
			LIMIT 1) dt ON true
		WHERE a.id = $1`, id).Scan(&a.WorkspaceID, &a.Filename, &a.ContentType, &a.Size, &a.Key,
		&a.UploaderContact, &a.UploaderUser, &a.UploaderKey, &a.TicketContact, &a.MessageKind, &a.TicketDeleted,
		&a.MessageDeleted, &a.TicketIsAttached, &a.TicketTeam, &a.TicketAssignee, &a.WikiPage,
		&a.KbArticle, &a.ChangelogEntry, &a.DraftHeld, &a.DraftTeam, &a.DraftAssignee)
	return a, err
}

// mayRead decides access: a signed link, a member or key of the owning workspace who may
// see the ticket carrying it (contracts/teams.md "Visibility"), who may see the wiki page
// holding it (contracts/wiki.md "Files"), any member (or a key that reads the knowledge base
// or changelog) for a file a knowledge base article or changelog entry holds, or who uploaded
// it (or who may see the ticket whose shared draft holds it) while it is not sent yet, or the visitor who uploaded the file or whose conversation carries it
// in a public reply. A deleted message's files are an admin's alone, as its text is: only
// links signed for the deleted message (handed to admins with it) open them, and a link
// handed out before it was deleted no longer does.
func mayRead(r *http.Request, q db.Querier, id uuid.UUID, a storedAttachment) (bool, error) {
	query := r.URL.Query()
	if exp, sig := query.Get("exp"), query.Get("sig"); exp != "" && sig != "" && domain.VerifyAttachmentSig(id, exp, sig, a.MessageDeleted) {
		return true, nil
	}
	p := auth.FromContext(r.Context())
	if p == nil || p.WorkspaceID != a.WorkspaceID {
		return false, nil
	}
	switch p.Kind {
	case auth.KindUser, auth.KindAPIKey:
		if a.WikiPage != nil && !a.TicketIsAttached {
			if p.Kind == auth.KindUser && !p.Role.Valid() || p.Kind == auth.KindAPIKey && !p.HasScope(auth.ScopeWikiRead) {
				return false, nil
			}
			return wiki.SeesPage(r.Context(), q, p, *a.WikiPage)
		}
		if (a.KbArticle != nil || a.ChangelogEntry != nil) && !a.TicketIsAttached {
			scope := auth.ScopeKBRead
			if a.KbArticle == nil {
				scope = auth.ScopeChangelogRead
			}
			return p.Kind == auth.KindUser && p.Role.Valid() || p.Kind == auth.KindAPIKey && p.HasScope(scope), nil
		}
		if p.Kind == auth.KindUser && !p.Role.Valid() || p.Kind == auth.KindAPIKey && !p.HasScope(auth.ScopeTicketsRead) {
			return false, nil
		}
		if a.MessageDeleted && (p.Kind != auth.KindUser || !p.Role.AtLeast(auth.RoleAdmin)) {
			return false, nil
		}
		if !a.TicketIsAttached {
			// An upload not yet sent is its uploader's alone (a private Collab draft's
			// pictures included), as attaching it is, unless a ticket's shared draft holds
			// it: then everyone who sees that ticket may open it, as they may send it.
			if p.Kind == auth.KindUser && a.UploaderUser != nil && *a.UploaderUser == p.UserID ||
				p.Kind == auth.KindAPIKey && a.UploaderKey != nil && *a.UploaderKey == p.APIKeyID {
				return true, nil
			}
			if a.DraftHeld {
				return domain.CanSee(r.Context(), q, p, a.DraftTeam, a.DraftAssignee)
			}
			return false, nil
		}
		return domain.CanSee(r.Context(), q, p, a.TicketTeam, a.TicketAssignee)
	case auth.KindVisitor:
		if a.UploaderContact != nil && *a.UploaderContact == p.ContactID {
			return true, nil
		}
		return a.TicketContact != nil && *a.TicketContact == p.ContactID && !a.TicketDeleted && !a.MessageDeleted &&
			a.MessageKind != nil && *a.MessageKind == "reply", nil
	}
	return false, nil
}

func (h *handler) download(w http.ResponseWriter, r *http.Request) {
	id, ok := parseUUID(chi.URLParam(r, "id"))
	if !ok {
		writeProblem(w, r, http.StatusNotFound, "not_found", "Attachment not found")
		return
	}
	ctx := r.Context()
	a, err := loadStored(ctx, h.d.DB.Pool, id)
	if err != nil {
		if !db.IsNotFound(err) {
			h.d.Log.Error("load attachment", "err", err, "request_id", httpx.RequestIDFrom(ctx))
			writeProblem(w, r, http.StatusInternalServerError, "internal", "Something went wrong on our side.")
			return
		}
		writeProblem(w, r, http.StatusNotFound, "not_found", "Attachment not found")
		return
	}
	ok, err = mayRead(r, h.d.DB.Pool, id, a)
	if err != nil {
		h.d.Log.Error("attachment access", "err", err, "request_id", httpx.RequestIDFrom(ctx))
		writeProblem(w, r, http.StatusInternalServerError, "internal", "Something went wrong on our side.")
		return
	}
	if !ok {
		writeProblem(w, r, http.StatusNotFound, "not_found", "Attachment not found")
		return
	}
	// stream=1 sends the bytes from here instead of redirecting to the store, for the app's
	// preview: a script cannot follow a redirect to another origin. The file is served alike.
	if r.URL.Query().Get("stream") != "1" {
		if signed, err := h.d.Storage.SignedURL(ctx, a.Key, a.Filename, 5*time.Minute); err == nil && signed != "" {
			w.Header().Set("Cache-Control", "private, no-store")
			http.Redirect(w, r, signed, http.StatusFound)
			return
		} else if err != nil {
			h.d.Log.Warn("sign attachment url", "err", err)
		}
	}
	body, err := h.d.Storage.Get(ctx, a.Key)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			writeProblem(w, r, http.StatusNotFound, "not_found", "Attachment not found")
			return
		}
		h.d.Log.Error("read attachment", "err", err, "request_id", httpx.RequestIDFrom(ctx))
		writeProblem(w, r, http.StatusInternalServerError, "internal", "Something went wrong on our side.")
		return
	}
	defer body.Close()
	hdr := w.Header()
	ct := a.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	hdr.Set("Content-Type", ct)
	hdr.Set("Content-Length", strconv.FormatInt(a.Size, 10))
	hdr.Set("Content-Disposition", contentDisposition(a.Filename, hd.InlineSafe(ct)))
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Cache-Control", "private, no-store")
	hdr.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	hdr.Set("Cross-Origin-Resource-Policy", "cross-origin")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, body)
}

// contentDisposition builds an RFC 6266 header with an ASCII fallback and the
// RFC 5987 UTF-8 name.
func contentDisposition(filename string, inline bool) string {
	kind := "attachment"
	if inline {
		kind = "inline"
	}
	ascii := strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' || r == ';' {
			return '_'
		}
		return r
	}, filename)
	if ascii == "" {
		ascii = "file"
	}
	return kind + `; filename="` + ascii + `"; filename*=UTF-8''` + url.PathEscape(filename)
}
