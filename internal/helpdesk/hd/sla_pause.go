package hd

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
)

func init() { domain.SetSLAPause(SyncSLAPause) }

// Waiting reports a status that waits on the customer, which a policy with
// pause_while_waiting does not count.
func Waiting(status string) bool {
	return status == domain.StatusPending || status == domain.StatusOnHold
}

// SyncSLAPause starts the pause of a ticket whose policy pauses while waiting and that waits,
// and ends the pause of any other: its first response and resolution due dates that were still
// running when the pause began move later by the paused time (open business time for a
// policy on business hours), which adds to sla_paused_seconds. A due date that had passed
// before the pause stays: a breach is never undone.
func SyncSLAPause(ctx context.Context, tx pgx.Tx, wid, tid uuid.UUID) (bool, error) {
	var status string
	var team *uuid.UUID
	var now time.Time
	var pausedAt, frDue, resDue, firstResponded, frBreached, resBreached *time.Time
	var pauses, inHours bool
	err := tx.QueryRow(ctx, `SELECT t.status, t.team_id, now(), t.sla_paused_at, t.first_response_due_at, t.resolution_due_at,
		t.first_responded_at, t.sla_first_response_breached_at, t.sla_resolution_breached_at,
		COALESCE(p.pause_while_waiting, false), COALESCE(p.business_hours, false)
		FROM tickets t LEFT JOIN sla_policies p ON p.workspace_id = t.workspace_id AND p.id = t.sla_policy_id
		WHERE t.workspace_id = $1 AND t.id = $2 FOR UPDATE OF t`, wid, tid).Scan(&status, &team, &now, &pausedAt, &frDue, &resDue,
		&firstResponded, &frBreached, &resBreached, &pauses, &inHours)
	if db.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	waiting := pauses && Waiting(status)
	switch {
	case waiting && pausedAt == nil:
		_, err := tx.Exec(ctx, `UPDATE tickets SET sla_paused_at = now() WHERE workspace_id = $1 AND id = $2`, wid, tid)
		return err == nil, err
	case waiting || pausedAt == nil:
		return false, nil
	}
	bh, loc := BusinessHours{}, time.UTC
	if inHours {
		if bh, loc, err = HoursFor(ctx, tx, wid, team); err != nil {
			return false, err
		}
	}
	paused := bh.BusinessDuration(*pausedAt, now, loc).Truncate(time.Second)
	shift := func(due *time.Time, running bool) *time.Time {
		if due == nil || !running || !due.After(*pausedAt) {
			return due
		}
		moved := bh.AddBusiness(*due, paused, loc)
		return &moved
	}
	frDue = shift(frDue, firstResponded == nil && frBreached == nil)
	resDue = shift(resDue, resBreached == nil)
	_, err = tx.Exec(ctx, `UPDATE tickets SET first_response_due_at = $3, resolution_due_at = $4, sla_paused_at = NULL,
		sla_paused_seconds = sla_paused_seconds + $5 WHERE workspace_id = $1 AND id = $2`, wid, tid, frDue, resDue, int(paused/time.Second))
	return err == nil, err
}
