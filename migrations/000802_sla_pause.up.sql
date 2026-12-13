-- An SLA policy can stop its clock while a ticket waits on the customer (pending or on hold).
-- sla_paused_at is when the current pause began; sla_paused_seconds is the time the ticket's
-- clock has stood still so far, which moved its open due dates later (contracts/api.md "SLA").
ALTER TABLE sla_policies ADD COLUMN pause_while_waiting boolean NOT NULL DEFAULT false;
ALTER TABLE tickets ADD COLUMN sla_paused_at timestamptz;
ALTER TABLE tickets ADD COLUMN sla_paused_seconds integer NOT NULL DEFAULT 0;
-- The SLA scan resumes paused tickets that no longer wait.
CREATE INDEX tickets_sla_paused_idx ON tickets (sla_paused_at) WHERE sla_paused_at IS NOT NULL;
