DROP INDEX IF EXISTS tickets_sla_paused_idx;
ALTER TABLE tickets DROP COLUMN IF EXISTS sla_paused_seconds;
ALTER TABLE tickets DROP COLUMN IF EXISTS sla_paused_at;
ALTER TABLE sla_policies DROP COLUMN IF EXISTS pause_while_waiting;
