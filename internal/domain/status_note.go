package domain

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/db"
)

// NoteStatuses are the statuses a workspace can ask a note for: every one but open.
var NoteStatuses = []string{StatusPending, StatusOnHold, StatusSolved, StatusClosed}

// NoteRequiredFor reports whether the workspace asks for a note when a person or an API key
// sets a ticket to status (settings.note_required_statuses).
func NoteRequiredFor(ctx context.Context, q db.Querier, wid uuid.UUID, status string) (bool, error) {
	var raw []byte
	if err := q.QueryRow(ctx, `SELECT settings->'note_required_statuses' FROM workspaces WHERE id = $1`, wid).Scan(&raw); err != nil {
		return false, err
	}
	var statuses []string
	if len(raw) == 0 || json.Unmarshal(raw, &statuses) != nil {
		return false, nil
	}
	return slices.Contains(statuses, status), nil
}
