-- What an outbound call does (contracts/phone.md "Placement"): new places it as any call,
-- opening a ticket when none fits; existing logs it only on the contact's open ticket or
-- one solved within reuse_days; never puts it on no ticket. Inbound calls are placed as before.
ALTER TABLE phone_connections ADD COLUMN outbound_tickets text NOT NULL DEFAULT 'new'
    CHECK (outbound_tickets IN ('new', 'existing', 'never'));
