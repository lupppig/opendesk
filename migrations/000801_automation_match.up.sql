-- An automation runs when all of its conditions hold (all, the default) or when one does (any).
ALTER TABLE automations ADD COLUMN IF NOT EXISTS match text NOT NULL DEFAULT 'all';
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_match_check;
ALTER TABLE automations ADD CONSTRAINT automations_match_check CHECK (match IN ('all', 'any'));
