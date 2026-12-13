package tickets

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/httpx"
)

var forwardPrefix = regexp.MustCompile(`(?i)^(fwd?|fw):\s`)

// forwardEmail runs a forward_email action (contracts/api.md "Automations"): a side
// conversation from the ticket's address, as an agent's Forward starts, that forwards the
// customer's email to the action's addresses under its note. The email is the one the run is
// about when that is the customer's, else the ticket's latest. The action is skipped, and the
// skip logged, when the ticket has no customer email, when the run is about a side
// conversation's message, and when no address is left once the workspace's own and the
// email's sender are taken out: a forward never feeds back into a ticket.
func (r *triggerRun) forwardEmail(ctx context.Context, a automation, act hd.Action, actor Actor) error {
	skip := func(reason string) error {
		r.d.Log.Info("automation forward skipped", "ticket_id", r.tid, "automation_id", a.ID, "reason", reason)
		return nil
	}
	if r.messageID != nil {
		var inThread bool
		err := r.tx.QueryRow(ctx, `SELECT thread_id IS NOT NULL FROM messages WHERE workspace_id = $1 AND ticket_id = $2 AND id = $3`,
			r.wid, r.tid, *r.messageID).Scan(&inThread)
		if err != nil && !db.IsNotFound(err) {
			return err
		}
		if inThread {
			return skip("side_conversation")
		}
	}
	var mid uuid.UUID
	var sender, subject string
	err := r.tx.QueryRow(ctx, `SELECT m.id, lower(m.from_email), COALESCE(NULLIF(m.subject, ''), t.subject)
		FROM messages m JOIN tickets t ON t.id = m.ticket_id AND t.workspace_id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.ticket_id = $2 AND t.channel = 'email' AND m.direction = 'inbound' AND m.from_email <> ''
			AND `+domain.CustomerConversationSQL+`
		ORDER BY COALESCE(m.id = $3, false) DESC, m.created_at DESC, m.id DESC LIMIT 1`, r.wid, r.tid, r.messageID).Scan(&mid, &sender, &subject)
	if db.IsNotFound(err) {
		return skip("no_email")
	}
	if err != nil {
		return err
	}
	own, err := hd.OwnAddresses(ctx, r.tx, r.wid)
	if err != nil {
		return err
	}
	inbound := "@" + strings.ToLower(r.d.Cfg.InboundDomain)
	var to []string
	for _, addr := range act.To {
		if slices.Contains(own, addr) || addr == sender || r.d.Cfg.InboundDomain != "" && strings.HasSuffix(addr, inbound) {
			continue
		}
		to = append(to, addr)
	}
	if len(to) == 0 {
		return skip("no_recipient")
	}
	subject = strings.Join(strings.Fields(subject), " ")
	if !forwardPrefix.MatchString(subject) {
		subject = "Fwd: " + subject
	}
	b := threadCreateBody{To: to, Subject: subject, BodyHTML: act.Value, ForwardMessageID: mid.String()}
	if act.ForwardAttachments() {
		if b.ForwardAttachmentIDs, err = r.forwardFiles(ctx, mid); err != nil {
			return err
		}
	}
	// A forward the ticket cannot send (its brand has no address, the address is gone) is
	// skipped without undoing the rest of the run.
	sp, err := r.tx.Begin(ctx)
	if err != nil {
		return err
	}
	_, err = startThread(ctx, sp, r.d, threadSender{wid: r.wid, actor: actor}, r.tid, b)
	var refused *httpx.Error
	if errors.As(err, &refused) && refused.Status < 500 || errors.Is(err, domain.ErrCannotSend) {
		if rbErr := sp.Rollback(ctx); rbErr != nil {
			return rbErr
		}
		return skip("cannot_send")
	}
	if err != nil {
		_ = sp.Rollback(ctx)
		return err
	}
	return sp.Commit(ctx)
}

// forwardFiles is what of the email's own files (not its inline images) fits in one message
// with them: at most 20 files, 25 MB in all, oldest first.
func (r *triggerRun) forwardFiles(ctx context.Context, mid uuid.UUID) ([]string, error) {
	var total int64
	if err := r.tx.QueryRow(ctx, `SELECT COALESCE(sum(size_bytes), 0) FROM attachments WHERE workspace_id = $1 AND message_id = $2 AND inline`,
		r.wid, mid).Scan(&total); err != nil {
		return nil, err
	}
	rows, err := r.tx.Query(ctx, `SELECT id, size_bytes FROM attachments WHERE workspace_id = $1 AND message_id = $2 AND NOT inline
		ORDER BY created_at, id`, r.wid, mid)
	if err != nil {
		return nil, err
	}
	type file struct {
		id   uuid.UUID
		size int64
	}
	files, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (file, error) {
		var f file
		return f, row.Scan(&f.id, &f.size)
	})
	if err != nil {
		return nil, err
	}
	var out []string
	for _, f := range files {
		if len(out) == 20 || total+f.size > hd.MaxAttachmentBytes {
			break
		}
		total += f.size
		out = append(out, f.id.String())
	}
	return out, nil
}
