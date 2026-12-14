-- What a procedure run may do besides notes, raising priority and connected tools
-- (contracts/agent.md "Procedures"): reply to the customer, assign, set a status, set the
-- priority up or down, propose tools that ask first. Empty = none of them.
ALTER TABLE ai_procedures ADD COLUMN actions jsonb NOT NULL DEFAULT '{}';
