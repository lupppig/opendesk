package tickets

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"

	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/deps"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/jobs"
)

// TimeAutomationsArgs runs the time automations (contracts/api.md "Time automations").
type TimeAutomationsArgs struct{}

func (TimeAutomationsArgs) Kind() string { return "helpdesk.time_automations" }

// TimeAutomationsWorker runs the enabled time automations on the tickets they match.
type TimeAutomationsWorker struct {
	river.WorkerDefaults[TimeAutomationsArgs]
	D *deps.Deps
}

func (w *TimeAutomationsWorker) Work(ctx context.Context, _ *river.Job[TimeAutomationsArgs]) error {
	return RunTimeAutomations(ctx, w.D)
}

// timeBatch bounds the tickets one time automation checks per scan; the rest wait for the next.
const timeBatch = 200

// durationSince is the moment each duration field counts from, as SQL over tickets t. NULL
// (no customer or agent reply yet) holds no duration condition.
var durationSince = map[string]string{
	"hours_since_update": `t.updated_at`,
	// The last status change that changed it, else the ticket's creation.
	"hours_since_status": `COALESCE((SELECT max(a.created_at) FROM activities a WHERE a.ticket_id = t.id AND a.workspace_id = t.workspace_id
		AND a.type = 'status_changed' AND a.data->>'from' IS DISTINCT FROM a.data->>'to'), t.created_at)`,
	"hours_since_customer_reply": `t.last_customer_message_at`,
	// The team's last reply to the customer: an agent's, the API's, Ollie's or an automation's.
	"hours_since_agent_reply": `(SELECT max(m.created_at) FROM messages m WHERE m.ticket_id = t.id AND m.workspace_id = t.workspace_id
		AND m.kind = 'reply' AND m.direction = 'outbound' AND m.deleted_at IS NULL)`,
}

// ticketHours reads the duration fields of a ticket, in hours, leaving out those with no
// moment to count from.
func ticketHours(ctx context.Context, q db.Querier, wid, tid uuid.UUID) (map[string]float64, error) {
	cols := make([]string, len(hd.DurationFields))
	for i, f := range hd.DurationFields {
		cols[i] = `extract(epoch FROM now() - ` + durationSince[f] + `)::float8 / 3600`
	}
	vals := make([]*float64, len(cols))
	dest := make([]any, len(cols))
	for i := range vals {
		dest[i] = &vals[i]
	}
	if err := q.QueryRow(ctx, `SELECT `+strings.Join(cols, ", ")+` FROM tickets t WHERE t.workspace_id = $1 AND t.id = $2`, wid, tid).Scan(dest...); err != nil {
		return nil, err
	}
	out := map[string]float64{}
	for i, f := range hd.DurationFields {
		if vals[i] != nil {
			out[f] = *vals[i]
		}
	}
	return out, nil
}

type timeAutomation struct {
	automation
	wid uuid.UUID
}

// RunTimeAutomations runs every enabled time automation, in its workspace's order, on up to
// timeBatch tickets that are not closed, spam or deleted, whose durations match and that
// it has not checked since they last changed. Each ticket runs in its own transaction, as
// a trigger does, and is recorded at the version it was left at, matched or not, so it is
// checked again only after it changes.
func RunTimeAutomations(ctx context.Context, d *deps.Deps) error {
	rows, err := d.DB.Pool.Query(ctx, `SELECT a.id, a.name, a.conditions, a.actions, a.workspace_id FROM automations a
		JOIN workspaces w ON w.id = a.workspace_id
		WHERE a.trigger = $1 AND a.enabled AND w.suspended_at IS NULL AND `+ticketsOn+`
		ORDER BY a.workspace_id, a.position, a.created_at`, jobs.TriggerTime)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (timeAutomation, error) {
		var a timeAutomation
		var conds, acts []byte
		if err := row.Scan(&a.ID, &a.Name, &conds, &acts, &a.wid); err != nil {
			return a, err
		}
		a.decode(conds, acts)
		a.Match = hd.MatchAll // a scan selects on every duration condition at once
		return a, nil
	})
	if err != nil {
		return err
	}
	for _, a := range list {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := runTimeAutomation(ctx, d, a); err != nil {
			return fmt.Errorf("time automation %s: %w", a.ID, err)
		}
	}
	return nil
}

// candidates are the tickets one time automation checks this scan: the ones its durations
// and statuses allow (so the scan reads tickets_time_automation_idx), not checked at their
// current version, oldest change first.
func (a timeAutomation) candidates(ctx context.Context, q db.Querier) ([]uuid.UUID, error) {
	where := []string{`t.workspace_id = $1`, `t.deleted_at IS NULL`, `t.status <> 'closed'`, `NOT t.spam`, `t.status = ANY($3)`,
		`NOT EXISTS (SELECT 1 FROM automation_time_runs r WHERE r.automation_id = $2 AND r.ticket_id = t.id AND r.ticket_updated_at = t.updated_at)`}
	args := []any{a.wid, a.ID, a.statuses()}
	for _, c := range a.Conditions {
		since, ok := durationSince[c.Field]
		if !ok {
			continue
		}
		args = append(args, c.DurationHours())
		cmp := "<" // more than N hours ago
		if c.Op == "lt" {
			cmp = ">"
		}
		where = append(where, fmt.Sprintf(`%s %s now() - make_interval(hours => $%d)`, since, cmp, len(args)))
	}
	args = append(args, timeBatch)
	rows, err := q.Query(ctx, `SELECT t.id FROM tickets t WHERE `+strings.Join(where, " AND ")+
		fmt.Sprintf(` ORDER BY t.updated_at LIMIT $%d`, len(args)), args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}

// statuses are the ticket statuses the automation's status conditions allow, closed never.
func (a timeAutomation) statuses() []string {
	out := slices.DeleteFunc(slices.Clone(domain.Statuses), func(s string) bool { return s == domain.StatusClosed })
	for _, c := range a.Conditions {
		if c.Field != "status" {
			continue
		}
		v := strings.ToLower(strings.TrimSpace(c.Value))
		switch c.Op {
		case "equals":
			out = slices.DeleteFunc(out, func(s string) bool { return s != v })
		case "not_equals":
			out = slices.DeleteFunc(out, func(s string) bool { return s == v })
		}
	}
	return out
}

func runTimeAutomation(ctx context.Context, d *deps.Deps, a timeAutomation) error {
	tids, err := a.candidates(ctx, d.DB.Pool)
	if err != nil {
		return err
	}
	// One ticket that fails is left for the next scan; the others still run.
	for _, tid := range tids {
		if err := d.DB.Tx(ctx, func(tx pgx.Tx) error { return runTimeOnTicket(ctx, tx, d, a, tid) }); err != nil {
			if ctx.Err() != nil {
				return err
			}
			d.Log.Warn("time automation skipped a ticket", "automation_id", a.ID, "ticket_id", tid, "err", err)
		}
	}
	return nil
}

// runTimeOnTicket checks one ticket under the trigger's per-ticket lock, runs the
// automation when it still matches, as a trigger runs it, and records the version of the
// ticket it left.
func runTimeOnTicket(ctx context.Context, tx pgx.Tx, d *deps.Deps, a timeAutomation, tid uuid.UUID) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('ticket_trigger:' || $1::text, 0))`, tid); err != nil {
		return err
	}
	var updated time.Time
	var status string
	var spam, checked bool
	err := tx.QueryRow(ctx, `SELECT t.updated_at, t.status, t.spam, EXISTS (SELECT 1 FROM automation_time_runs r
			WHERE r.automation_id = $3 AND r.ticket_id = t.id AND r.ticket_updated_at = t.updated_at)
		FROM tickets t WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`, a.wid, tid, a.ID).Scan(&updated, &status, &spam, &checked)
	if db.IsNotFound(err) {
		return nil // deleted since
	}
	if err != nil || checked || spam || status == domain.StatusClosed {
		return err // another scan checked it, or it left the scan
	}
	run := &triggerRun{d: d, tx: tx, wid: a.wid, tid: tid, fired: map[uuid.UUID]bool{}, key: "time:" + ids.New().String(), timed: true}
	if err := run.run(ctx, []automation{a.automation}, jobs.TriggerTime, nil, 0); err != nil {
		return err
	}
	if run.gone {
		return nil // deleted or merged: nothing to check again
	}
	if run.teamMoved {
		if err := autoAssign(ctx, tx, d, a.wid, tid, jobs.TriggerTime); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO automation_time_runs (automation_id, ticket_id, workspace_id, ticket_updated_at)
		SELECT $3, t.id, t.workspace_id, t.updated_at FROM tickets t WHERE t.workspace_id = $1 AND t.id = $2
		ON CONFLICT (automation_id, ticket_id) DO UPDATE SET ticket_updated_at = EXCLUDED.ticket_updated_at, checked_at = now()`, a.wid, tid, a.ID)
	return err
}
