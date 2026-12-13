package ai

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/events"
	"github.com/useopendesk/opendesk/internal/ids"
)

// What a bot does on a ticket while a run lasts (domain.AIActivity.Kind).
const (
	workTriage    = "triage"
	workReply     = "reply"
	workAction    = "action"
	workProcedure = "procedure"
	workSummary   = "summary"
)

// startWork shows the team that a bot works on the ticket (contracts/agent.md "Working on a
// ticket"): it stores Ticket.ai_activity and publishes ai_activity.started. The returned
// func ends it, with ai_activity.finished saying whether the run failed. bot is nil for
// Ollie. The marker never stops a run: when it cannot be written the run goes on without it.
func (s *Service) startWork(ctx context.Context, wid, tid uuid.UUID, kind, label string, bot *domain.BotRef) func(failed bool) {
	act := domain.AIActivity{RunID: ids.New(), Kind: kind, Label: label, Bot: bot, StartedAt: time.Now().UTC()}
	err := s.d.DB.Tx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE tickets SET ai_activity = $3 WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, wid, tid, act)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		_, err = events.Publish(ctx, tx, events.Event{WorkspaceID: wid, Type: "ai_activity.started", TicketID: &tid,
			Data: map[string]any{"ticket_id": tid, "ai_activity": act}})
		return err
	})
	if err != nil {
		s.d.Log.Warn("ai activity start", "ticket_id", tid, "err", err)
		return func(bool) {}
	}
	return func(failed bool) {
		ctx := context.WithoutCancel(ctx)
		outcome := "done"
		if failed {
			outcome = "failed"
		}
		err := s.d.DB.Tx(ctx, func(tx pgx.Tx) error {
			// A newer run on the ticket keeps its own marker.
			if _, err := tx.Exec(ctx, `UPDATE tickets SET ai_activity = NULL WHERE workspace_id = $1 AND id = $2 AND ai_activity->>'run_id' = $3`,
				wid, tid, act.RunID.String()); err != nil {
				return err
			}
			_, err := events.Publish(ctx, tx, events.Event{WorkspaceID: wid, Type: "ai_activity.finished", TicketID: &tid,
				Data: map[string]any{"ticket_id": tid, "run_id": act.RunID, "kind": kind, "outcome": outcome}})
			return err
		})
		if err != nil {
			s.d.Log.Warn("ai activity finish", "ticket_id", tid, "err", err)
		}
	}
}
