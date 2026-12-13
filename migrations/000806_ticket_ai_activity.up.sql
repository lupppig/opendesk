-- What a bot is doing on the ticket right now (domain.AIActivity), cleared when its run ends.
ALTER TABLE tickets ADD COLUMN ai_activity jsonb;
