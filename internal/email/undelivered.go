package email

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
)

// reasonReplyNotDelivered is the status_changed reason of a ticket a reply that did not
// reach the customer opened again.
const reasonReplyNotDelivered = "reply_not_delivered"

// replyNotDelivered tells the team that reply mid, now bounced or failed, did not reach the
// customer, in the transaction that marked it: the member who wrote it and the ticket's
// assignee get a reply_not_delivered notification (one written by Ollie, a bot, an API key or
// the system tells only the assignee, and with no assignee nobody), and a pending, on-hold or
// solved ticket is open again, as a customer's reply would open it. A closed ticket stays
// closed (closed is final), and a reply deleted before it went out is not one.
func replyNotDelivered(ctx context.Context, tx pgx.Tx, wid, mid uuid.UUID) error {
	var tid uuid.UUID
	var author, assignee *uuid.UUID
	var byMember bool
	var reason, status string
	var to []string
	// A reply refused before it went out may have no recipients yet: it was for the contact.
	err := tx.QueryRow(ctx, `SELECT m.ticket_id, m.author_user_id, m.author_type = 'user' AND NOT m.ai AND m.bot_id IS NULL,
		m.delivery_error, t.status, t.assignee_id,
		CASE WHEN cardinality(m.to_emails) > 0 THEN m.to_emails
			ELSE array_remove(ARRAY[(SELECT c.email FROM contacts c WHERE c.workspace_id = t.workspace_id AND c.id = t.contact_id)], NULL) END
		FROM messages m JOIN tickets t ON t.workspace_id = m.workspace_id AND t.id = m.ticket_id
		WHERE m.workspace_id = $1 AND m.id = $2 AND m.kind = 'reply' AND m.thread_id IS NULL AND m.direction = 'outbound'
			AND m.delivery_status IN ('bounced', 'failed') AND t.deleted_at IS NULL
		FOR UPDATE OF t`, wid, mid).Scan(&tid, &author, &byMember, &reason, &status, &assignee, &to)
	if db.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if reason == domain.DeletedBeforeSent {
		return nil
	}
	var notify []uuid.UUID
	if byMember && author != nil {
		notify = append(notify, *author)
	}
	if assignee != nil && (len(notify) == 0 || notify[0] != *assignee) {
		notify = append(notify, *assignee)
	}
	if len(notify) == 0 {
		return nil
	}
	for _, uid := range notify {
		data := map[string]any{"message_id": mid.String(), "to": strings.Join(to, ", "), "reason": reason}
		if err := hd.Notify(ctx, tx, wid, uid, hd.NotifyReplyNotDelivered, &tid, data); err != nil {
			return err
		}
	}
	if status != domain.StatusPending && status != domain.StatusOnHold && status != domain.StatusSolved {
		return nil
	}
	if _, err := tx.Exec(ctx, `UPDATE tickets SET status = 'open', solved_at = NULL, snoozed_until = NULL, updated_at = now()
		WHERE workspace_id = $1 AND id = $2`, wid, tid); err != nil {
		return err
	}
	if _, err := domain.LogActivity(ctx, tx, wid, tid, "system", nil, "status_changed",
		map[string]any{"from": status, "to": domain.StatusOpen, "reason": reasonReplyNotDelivered, "message_id": mid.String()}); err != nil {
		return err
	}
	changes := []string{"status"}
	if changed, err := domain.SyncSLAPause(ctx, tx, wid, tid); err != nil {
		return err
	} else if changed {
		changes = append(changes, "sla")
	}
	return domain.PublishTicketUpdated(ctx, tx, wid, tid, changes)
}
