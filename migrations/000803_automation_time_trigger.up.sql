-- Automations can run on time (trigger 'time', contracts/api.md "Time automations"): a scan
-- every few minutes runs them on tickets whose durations match.
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_trigger_check;
ALTER TABLE automations ADD CONSTRAINT automations_trigger_check
    CHECK (trigger IN ('ticket_created', 'customer_replied', 'agent_replied', 'ticket_updated', 'call_ended', 'time'));

-- The ticket version (its updated_at) a time automation last checked: a ticket is checked,
-- and acted on, once per version, so a quiet ticket is not acted on again every scan.
CREATE TABLE automation_time_runs (
    automation_id     uuid NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    ticket_id         uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    workspace_id      uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    ticket_updated_at timestamptz NOT NULL,
    checked_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (automation_id, ticket_id)
);
CREATE INDEX automation_time_runs_ticket_idx ON automation_time_runs(ticket_id);
CREATE INDEX automation_time_runs_workspace_idx ON automation_time_runs(workspace_id);

-- The scan reads a workspace's tickets that are not closed by status, oldest change first.
CREATE INDEX IF NOT EXISTS tickets_time_automation_idx ON tickets(workspace_id, status, updated_at)
    WHERE deleted_at IS NULL AND status <> 'closed';
