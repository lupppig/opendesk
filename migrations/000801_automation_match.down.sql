ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_match_check;
ALTER TABLE automations DROP COLUMN IF EXISTS match;
