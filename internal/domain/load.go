package domain

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/crypto"
	"github.com/useopendesk/opendesk/internal/db"
)

var (
	apiURL        string
	attachmentKey []byte
)

// Configure sets the public API base and the key that signs attachment links. Call once at boot.
func Configure(publicAPIURL string, secret []byte) {
	apiURL = strings.TrimRight(publicAPIURL, "/")
	attachmentKey = append([]byte("attachment-url:"), secret...)
}

// APIURL is the public API base Configure set, without a trailing slash.
func APIURL() string { return apiURL }

// systemSending: mailboxes with outbound_kind "system" send through the platform mailer
// (MAILBOX_SYSTEM_SEND).
var systemSending = true

// ConfigureSending sets whether mailboxes may send through the platform mailer. Call once at boot.
func ConfigureSending(system bool) { systemSending = system }

// AttachmentURL is a link valid for one to two hours so <img> tags and downloads work
// without a bearer token. The expiry is rounded to the hour, so a body renders with the
// same links for a while (browser cache); loading a message signs its links again.
func AttachmentURL(id uuid.UUID) string {
	return attachmentURL(id, false)
}

// DeletedAttachmentURL is AttachmentURL for a file of a deleted message. It is signed apart,
// so a link handed out before the message was deleted no longer opens the file, and it is
// handed out only to those who may read the deleted message (admins).
func DeletedAttachmentURL(id uuid.UUID) string {
	return attachmentURL(id, true)
}

func attachmentURL(id uuid.UUID, deleted bool) string {
	exp := strconv.FormatInt(time.Now().Add(2*time.Hour).Truncate(time.Hour).Unix(), 10)
	return apiURL + "/v1/attachments/" + id.String() + "?exp=" + exp + "&sig=" + crypto.HMACHex(attachmentKey, attachmentSigned(id, exp, deleted))
}

func attachmentSigned(id uuid.UUID, exp string, deleted bool) string {
	if deleted {
		return id.String() + ":" + exp + ":deleted"
	}
	return id.String() + ":" + exp
}

// VerifyAttachmentSig checks a link made by AttachmentURL, or by DeletedAttachmentURL when
// deleted (the file's message is deleted): each opens only its own kind.
func VerifyAttachmentSig(id uuid.UUID, exp, sig string, deleted bool) bool {
	n, err := strconv.ParseInt(exp, 10, 64)
	if err != nil || time.Now().Unix() > n {
		return false
	}
	if _, err := hex.DecodeString(sig); err != nil {
		return false
	}
	return crypto.EqualHex(crypto.HMACHex(attachmentKey, attachmentSigned(id, exp, deleted)), sig)
}

// TicketSelect is the column list ScanTicket reads. Append WHERE/ORDER clauses using alias t.
var TicketSelect = `SELECT t.id, t.number, t.alias, t.subject, t.status, t.priority, t.severity, t.channel, t.mailbox_id, t.team_id,
	t.sla_policy_id, t.first_response_due_at, t.resolution_due_at, t.sla_paused_at, t.sla_paused_seconds, t.first_responded_at, t.solved_at, t.snoozed_until,
	t.last_message_at, t.last_customer_message_at, t.waiting_since, t.unanswered_count, t.last_message_preview, t.message_count, t.spam,
	t.csat_score, t.csat_comment, t.custom, t.fields, t.created_at, t.updated_at,
	t.brand_id, t.widget_id, t.origin_mailbox_id, t.received_at, t.page_url, t.routed, t.visitor_read_at, t.ai_activity,
	c.id, c.email, c.name, c.avatar_url,
	u.id, u.name, u.email, u.avatar_url,
	` + TagRefsSQL("ticket_tags", "lt.ticket_id = t.id") + `,
	COALESCE((SELECT json_agg(json_build_object('id', s.id, 'name', s.name) ORDER BY lower(s.name), s.id)
		FROM ticket_skills ts JOIN skills s ON s.workspace_id = ts.workspace_id AND s.id = ts.skill_id
		WHERE ts.workspace_id = t.workspace_id AND ts.ticket_id = t.id), '[]'),
	` + LastNoteSQL + `
FROM tickets t
LEFT JOIN contacts c ON c.id = t.contact_id
LEFT JOIN users u ON u.id = t.assignee_id`

// LastNoteSQL is the ticket's newest internal note (Ticket.last_note) as JSON, or NULL: a
// member's or an API key's note on the ticket itself, not deleted or sent as a reply. The
// conditions are messages_ticket_last_note_idx's, so it is one index read per ticket.
const LastNoteSQL = `(SELECT json_build_object('id', n.id,
		'preview', left(regexp_replace(btrim(n.body_text), '\s+', ' ', 'g'), 200),
		'created_at', n.created_at, 'edited_at', n.edited_at, 'author_type', n.author_type,
		'name', COALESCE(nu.name, nb.name, NULLIF(n.from_name, ''), nk.name, ''),
		'user_id', nu.id, 'user_name', nu.name, 'user_email', nu.email, 'user_avatar', nu.avatar_url)
	FROM messages n
	LEFT JOIN users nu ON nu.id = n.author_user_id
	LEFT JOIN bots nb ON nb.id = n.bot_id
	LEFT JOIN api_keys nk ON nk.id = n.api_key_id
	WHERE n.ticket_id = t.id AND n.workspace_id = t.workspace_id AND n.kind = 'note' AND n.thread_id IS NULL
		AND n.deleted_at IS NULL AND n.sent_as_reply_id IS NULL AND n.author_type IN ('user', 'api') AND NOT n.ai
	ORDER BY n.created_at DESC, n.id DESC LIMIT 1)`

type lastNoteRow struct {
	ID         uuid.UUID  `json:"id"`
	Preview    string     `json:"preview"`
	CreatedAt  time.Time  `json:"created_at"`
	EditedAt   *time.Time `json:"edited_at"`
	AuthorType string     `json:"author_type"`
	Name       string     `json:"name"`
	UserID     *uuid.UUID `json:"user_id"`
	UserName   string     `json:"user_name"`
	UserEmail  string     `json:"user_email"`
	UserAvatar string     `json:"user_avatar"`
}

// scanLastNote reads LastNoteSQL's JSON; nil when the ticket has no note.
func scanLastNote(raw []byte) (*LastNote, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var r lastNoteRow
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	n := &LastNote{ID: r.ID, Preview: r.Preview, CreatedAt: r.CreatedAt, EditedAt: r.EditedAt,
		Author: LastNoteAuthor{Type: r.AuthorType, Name: r.Name}}
	if r.UserID != nil {
		n.Author.User = &UserRef{ID: *r.UserID, Name: r.UserName, Email: r.UserEmail, AvatarURL: Avatar(r.UserAvatar)}
	}
	return n, nil
}

// liveAIActivity reads a stored Ticket.ai_activity; nil when none, unreadable or expired.
func liveAIActivity(raw []byte, now time.Time) *AIActivity {
	if len(raw) == 0 {
		return nil
	}
	var a AIActivity
	if json.Unmarshal(raw, &a) != nil || now.Sub(a.StartedAt) >= AIActivityTTL {
		return nil
	}
	return &a
}

// ScanTicket scans one row of TicketSelect.
func ScanTicket(row pgx.Row) (Ticket, error) {
	var t Ticket
	var slaID *uuid.UUID
	var frDue, resDue, pausedAt *time.Time
	var pausedSeconds int
	var csatScore *int16
	var csatComment string
	var cID *uuid.UUID
	var cEmail, cName, cAvatar *string
	var uID *uuid.UUID
	var uName, uEmail, uAvatar *string
	var tags, skills, lastNote, aiActivity []byte
	err := row.Scan(&t.ID, &t.Number, &t.Alias, &t.Subject, &t.Status, &t.Priority, &t.Severity, &t.Channel, &t.MailboxID, &t.TeamID,
		&slaID, &frDue, &resDue, &pausedAt, &pausedSeconds, &t.FirstRespondedAt, &t.SolvedAt, &t.SnoozedUntil,
		&t.LastMessageAt, &t.LastCustomerMessageAt, &t.WaitingSince, &t.UnansweredCount, &t.LastMessagePreview, &t.MessageCount, &t.Spam,
		&csatScore, &csatComment, &t.Custom, &t.Fields, &t.CreatedAt, &t.UpdatedAt,
		&t.BrandID, &t.WidgetID, &t.OriginMailboxID, &t.ReceivedAt, &t.PageURL, &t.Routed, &t.VisitorReadAt, &aiActivity,
		&cID, &cEmail, &cName, &cAvatar, &uID, &uName, &uEmail, &uAvatar, &tags, &skills, &lastNote)
	if err != nil {
		return t, err
	}
	if t.LastNote, err = scanLastNote(lastNote); err != nil {
		return t, err
	}
	t.AIActivity = liveAIActivity(aiActivity, time.Now())
	if cID != nil {
		t.Contact = &ContactRef{ID: *cID, Email: cEmail, Name: deref(cName), AvatarURL: Avatar(deref(cAvatar))}
	}
	if uID != nil {
		t.Assignee = &UserRef{ID: *uID, Name: deref(uName), Email: deref(uEmail), AvatarURL: Avatar(deref(uAvatar))}
	}
	if slaID != nil {
		// A paused clock stands at the moment its pause began.
		now := time.Now()
		if pausedAt != nil {
			now = *pausedAt
		}
		open := t.Status != StatusSolved && t.Status != StatusClosed
		breached := open && ((resDue != nil && now.After(*resDue)) ||
			(t.FirstRespondedAt == nil && frDue != nil && now.After(*frDue)))
		t.SLA = &TicketSLA{PolicyID: *slaID, FirstResponseDueAt: frDue, ResolutionDueAt: resDue, Breached: breached,
			PausedAt: pausedAt, PausedSeconds: pausedSeconds}
	}
	if csatScore != nil {
		t.CSAT = &CSAT{Score: int(*csatScore), Comment: csatComment}
	}
	if t.Custom == nil {
		t.Custom = map[string]any{}
	}
	if t.Fields == nil {
		t.Fields = map[string]any{}
	}
	t.Tags = []TagRef{}
	if err := json.Unmarshal(tags, &t.Tags); err != nil {
		return t, err
	}
	t.RequiredSkills = []TicketSkill{}
	if err := json.Unmarshal(skills, &t.RequiredSkills); err != nil {
		return t, err
	}
	return t, nil
}

// LoadTicket loads one ticket, scoped to the workspace. Deleted tickets are not found.
func LoadTicket(ctx context.Context, q db.Querier, wid, id uuid.UUID) (Ticket, error) {
	return ScanTicket(q.QueryRow(ctx, TicketSelect+` WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`, wid, id))
}

// MessageSelect is the column list scanMessage reads.
const MessageSelect = `SELECT m.id, m.ticket_id, m.kind, m.direction, m.author_type, m.body_html, m.body_text,
	m.full_html <> '', m.subject, m.from_email, m.from_name, m.to_emails, m.cc_emails, m.bcc_emails,
	m.delivery_status, m.delivery_error, m.delivery_meta, m.ai, m.ai_action, m.ai_rating, m.mailbox_id, m.reply_to, m.auth_failed,
	m.form_sender, m.received_at, m.thread_id, m.created_at, m.edited_at, m.deleted_at, m.purged_at, m.sent_as_reply_id,
	m.collab_account_id, m.collab_reply_to,
	du.id, du.name, du.email, du.avatar_url,
	u.id, u.name, u.email, u.avatar_url,
	c.id, c.email, c.name, c.avatar_url,
	bt.id, bt.name, bt.avatar, bt.look, ak.id, ak.name,
	COALESCE((SELECT json_agg(json_build_object('id', a.id, 'filename', a.filename, 'content_type', a.content_type,
		'size_bytes', a.size_bytes, 'inline', a.inline) ORDER BY a.created_at)
		FROM attachments a WHERE a.message_id = m.id), '[]')
FROM messages m
LEFT JOIN users u ON u.id = m.author_user_id
LEFT JOIN contacts c ON c.id = m.author_contact_id
LEFT JOIN bots bt ON bt.id = m.bot_id
LEFT JOIN api_keys ak ON ak.id = m.api_key_id
LEFT JOIN users du ON du.id = m.deleted_by`

func ScanMessage(row pgx.Row) (Message, error) {
	var m Message
	var uID, cID *uuid.UUID
	var uName, uEmail, uAvatar, cEmail, cName, cAvatar *string
	var atts, deliveryMeta []byte
	var bID *uuid.UUID
	var bName, bAvatar *string
	var bLook []byte
	var dID, keyID *uuid.UUID
	var dName, dEmail, dAvatar, keyName *string
	var collabAccount *uuid.UUID
	var collabReplyTo string
	err := row.Scan(&m.ID, &m.TicketID, &m.Kind, &m.Direction, &m.Author.Type, &m.BodyHTML, &m.BodyText,
		&m.HasQuoted, &m.Subject, &m.FromEmail, &m.FromName, &m.To, &m.Cc, &m.Bcc,
		&m.DeliveryStatus, &m.DeliveryError, &deliveryMeta, &m.AI, &m.AIAction, &m.AIRating, &m.MailboxID, &m.ReplyTo, &m.AuthFailed,
		&m.FormSender, &m.ReceivedAt, &m.ThreadID, &m.CreatedAt, &m.EditedAt, &m.DeletedAt, &m.PurgedAt, &m.SentAsReplyID,
		&collabAccount, &collabReplyTo, &dID, &dName, &dEmail, &dAvatar,
		&uID, &uName, &uEmail, &uAvatar, &cID, &cEmail, &cName, &cAvatar, &bID, &bName, &bAvatar, &bLook, &keyID, &keyName, &atts)
	if err != nil {
		return m, err
	}
	if collabAccount != nil {
		m.FromAccount = &FromAccount{AccountID: *collabAccount, Email: m.FromEmail, ReplyTo: collabReplyTo}
	}
	if m.Direction == "inbound" && !m.AuthFailed {
		m.ReplyAddress = ReplyAddress(m.FromEmail, m.ReplyTo)
	}
	if dID != nil {
		m.DeletedBy = &UserRef{ID: *dID, Name: deref(dName), Email: deref(dEmail), AvatarURL: Avatar(deref(dAvatar))}
	}
	if uID != nil {
		m.Author.User = &UserRef{ID: *uID, Name: deref(uName), Email: deref(uEmail), AvatarURL: Avatar(deref(uAvatar))}
	}
	if cID != nil {
		m.Author.Contact = &ContactRef{ID: *cID, Email: cEmail, Name: deref(cName), AvatarURL: Avatar(deref(cAvatar))}
	}
	if bID != nil {
		m.Author.Bot = &BotRef{ID: *bID, Name: deref(bName), AvatarURL: BotAvatarURL(*bID, Avatar(deref(bAvatar)), bLook), Look: bLook}
	}
	if keyID != nil {
		m.Author.APIKey = &APIKeyRef{ID: *keyID, Name: deref(keyName)}
	}
	m.Attachments = []Attachment{}
	if err := json.Unmarshal(atts, &m.Attachments); err != nil {
		return m, err
	}
	m.DeliveryMeta = map[string]any{}
	if len(deliveryMeta) > 0 {
		if err := json.Unmarshal(deliveryMeta, &m.DeliveryMeta); err != nil {
			return m, err
		}
	}
	// A deleted message's files open only with links signed for it (admins read it).
	deleted := m.DeletedAt != nil
	for i := range m.Attachments {
		m.Attachments[i].URL = attachmentURL(m.Attachments[i].ID, deleted)
	}
	m.BodyHTML = resignAttachmentLinks(m.BodyHTML, m.Attachments, deleted)
	for _, s := range []*[]string{&m.To, &m.Cc, &m.Bcc} {
		if *s == nil {
			*s = []string{}
		}
	}
	return m, nil
}

func LoadMessage(ctx context.Context, q db.Querier, wid, id uuid.UUID) (Message, error) {
	return ScanMessage(q.QueryRow(ctx, MessageSelect+` WHERE m.workspace_id = $1 AND m.id = $2`, wid, id))
}

// ListMessages lists a ticket's messages, oldest first, without deleted ones: what a
// customer, a channel or the AI may read.
func ListMessages(ctx context.Context, q db.Querier, wid, ticketID uuid.UUID, publicOnly bool) ([]Message, error) {
	return listMessages(ctx, q, wid, ticketID, publicOnly, false, false)
}

// ListTimeline lists a ticket's messages for the team: deleted ones too, as markers that
// keep what they said only when full (an admin).
func ListTimeline(ctx context.Context, q db.Querier, wid, ticketID uuid.UUID, full bool) ([]Message, error) {
	return listMessages(ctx, q, wid, ticketID, false, true, full)
}

func listMessages(ctx context.Context, q db.Querier, wid, ticketID uuid.UUID, publicOnly, deleted, full bool) ([]Message, error) {
	rows, err := q.Query(ctx, MessageSelect+` WHERE m.workspace_id = $1 AND m.ticket_id = $2 AND (NOT $3 OR m.kind = 'reply')
		AND ($4 OR (m.deleted_at IS NULL AND m.sent_as_reply_id IS NULL))
		ORDER BY m.created_at, m.id`, wid, ticketID, publicOnly, deleted)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Message, error) {
		m, err := ScanMessage(r)
		if !full {
			m = Tombstone(m)
		}
		return m, err
	})
	if out == nil {
		out = []Message{}
	}
	return out, err
}

// Tombstone is a deleted message as everyone but an admin sees it: who wrote it and who
// deleted it, without what it said. A note sent as a reply is one too (its deleted_at is
// when it was sent). A message that is not deleted is returned as it is.
func Tombstone(m Message) Message {
	if m.DeletedAt == nil {
		return m
	}
	m.BodyHTML, m.BodyText, m.HasQuoted, m.Subject = "", "", false, ""
	m.Attachments = []Attachment{}
	m.AIAction = nil
	return m
}

// HiddenMessageSQL is true for a message that only admins read: deleted, or a note sent as a
// reply (alias m). Readers that feed customers, channels or the AI skip it.
const HiddenMessageSQL = `(m.deleted_at IS NOT NULL OR m.sent_as_reply_id IS NOT NULL)`

var ContactSelect = `SELECT ct.id, ct.email, ct.name, ct.phone, ct.avatar_url, ct.avatar_source, ct.external_id, ct.notes, ct.custom,
	ct.blocked, ct.created_at, ct.updated_at, co.id, co.name, co.domain, co.avatar_url,
	(SELECT count(*) FROM tickets tk WHERE tk.contact_id = ct.id AND tk.deleted_at IS NULL),
	ct.fields, ` + TagRefsSQL("contact_tags", "lt.contact_id = ct.id") + `, ` + ChatReachableSQL + `,
	COALESCE((SELECT json_agg(e.email ORDER BY e.created_at, e.email) FROM contact_emails e WHERE e.workspace_id = ct.workspace_id AND e.contact_id = ct.id), '[]'),
	ct.verified_via, ct.verified_email::text, ct.verified_at
FROM contacts ct LEFT JOIN companies co ON co.id = ct.company_id`

func ScanContact(row pgx.Row) (Contact, error) {
	var c Contact
	var coID *uuid.UUID
	var coName, coDomain, coAvatar *string
	var tags, emails []byte
	var proof verifiedProof
	err := row.Scan(&c.ID, &c.Email, &c.Name, &c.Phone, &c.AvatarURL, &c.AvatarSource, &c.ExternalID, &c.Notes, &c.Custom,
		&c.Blocked, &c.CreatedAt, &c.UpdatedAt, &coID, &coName, &coDomain, &coAvatar, &c.TicketCount, &c.Fields, &tags, &c.ChatReachable, &emails,
		&proof.via, &proof.email, &proof.at)
	if err != nil {
		return c, err
	}
	c.Emails = []string{}
	if err := json.Unmarshal(emails, &c.Emails); err != nil {
		return c, err
	}
	if c.Fields == nil {
		c.Fields = map[string]any{}
	}
	c.Tags = []TagRef{}
	if err := json.Unmarshal(tags, &c.Tags); err != nil {
		return c, err
	}
	if coID != nil {
		c.Company = &CompanyRef{ID: *coID, Name: deref(coName), Domain: deref(coDomain), AvatarURL: Avatar(deref(coAvatar))}
	}
	if c.Custom == nil {
		c.Custom = map[string]any{}
	}
	c.Verification = proof.of(c)
	return c, nil
}

func LoadContact(ctx context.Context, q db.Querier, wid, id uuid.UUID) (Contact, error) {
	return ScanContact(q.QueryRow(ctx, ContactSelect+` WHERE ct.workspace_id = $1 AND ct.id = $2`, wid, id))
}

// LoadUserRef loads a user's public fields.
func LoadUserRef(ctx context.Context, q db.Querier, id uuid.UUID) (UserRef, error) {
	u := UserRef{ID: id}
	err := q.QueryRow(ctx, `SELECT name, email, avatar_url FROM users WHERE id = $1`, id).Scan(&u.Name, &u.Email, &u.AvatarURL)
	return u, err
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// PublicMessage is the view of a message a customer may see: no agent emails,
// recipients, delivery internals or sender checks.
func PublicMessage(m Message) Message {
	if m.Author.User != nil {
		u := *m.Author.User
		u.Email = ""
		m.Author.User = &u
	}
	m.Author.APIKey = nil
	m.To, m.Cc, m.Bcc = []string{}, []string{}, []string{}
	m.DeliveryError = ""
	m.MailboxID = nil
	m.ReplyTo, m.ReplyAddress, m.AuthFailed, m.FormSender, m.ReceivedAt = "", "", false, "", ""
	m.ThreadID = nil
	m.FromAccount = nil
	if m.Direction == "outbound" {
		m.FromEmail = ""
	}
	return m
}

// attachmentLink is a signed attachment link with the origin it was stored with, if any
// (sub 1): inline images are stored with the address the instance had at the time.
var attachmentLink = regexp.MustCompile(`(https?://[^\s"'<>/?#]+)?/v1/attachments/([0-9a-f-]{36})\?exp=\d+(&amp;|&)sig=[0-9a-f]+`)

// ResignAttachmentLinks refreshes the signed attachment links inside a message's stored
// HTML (its inline images), so a body keeps rendering after the links it was stored with
// expire, and after the instance moves to another address (API_URL): a link stored with
// an origin gets the current one. Only links to the message's own attachments are signed
// again: a stored body is not a way to sign links to other files.
func ResignAttachmentLinks(html string, own []Attachment) string {
	return resignAttachmentLinks(html, own, false)
}

func resignAttachmentLinks(html string, own []Attachment, deleted bool) string {
	if !strings.Contains(html, "/v1/attachments/") {
		return html
	}
	return attachmentLink.ReplaceAllStringFunc(html, func(m string) string {
		sub := attachmentLink.FindStringSubmatch(m)
		id, err := uuid.Parse(sub[2])
		if err != nil || !slices.ContainsFunc(own, func(a Attachment) bool { return a.ID == id }) {
			return m
		}
		fresh := attachmentURL(id, deleted)
		if sub[1] == "" {
			fresh = strings.TrimPrefix(fresh, apiURL)
		}
		if sub[3] == "&amp;" {
			fresh = strings.Replace(fresh, "&", "&amp;", 1)
		}
		return fresh
	})
}

// WorkspaceSuspended reports whether an instance admin suspended the workspace
// (contracts/admin.md). Background work for it stops while it is.
func WorkspaceSuspended(ctx context.Context, q db.Querier, wid uuid.UUID) (bool, error) {
	var suspended bool
	err := q.QueryRow(ctx, `SELECT suspended_at IS NOT NULL FROM workspaces WHERE id = $1`, wid).Scan(&suspended)
	if db.IsNotFound(err) {
		return false, nil
	}
	return suspended, err
}
