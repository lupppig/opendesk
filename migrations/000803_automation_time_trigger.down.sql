DROP INDEX IF EXISTS tickets_time_automation_idx;
DROP TABLE IF EXISTS automation_time_runs;
DELETE FROM automations WHERE trigger = 'time';
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_trigger_check;
ALTER TABLE automations ADD CONSTRAINT automations_trigger_check
    CHECK (trigger IN ('ticket_created', 'customer_replied', 'agent_replied', 'ticket_updated', 'call_ended'));
