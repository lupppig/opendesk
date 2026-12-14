-- Who a connection acts as in the other product (contracts/integrations.md "Acting as the app"):
-- the person who signed in, or the app itself (Linear's actor=app, with an app the operator
-- registered).
ALTER TABLE integrations ADD COLUMN actor text NOT NULL DEFAULT 'user' CHECK (actor IN ('user', 'app'));
-- AES-GCM (d.Box): the OAuth client of a sign-in again in progress; it replaces oauth_enc once
-- that sign-in succeeds, so the connection keeps working until then.
ALTER TABLE integrations ADD COLUMN oauth_pending_enc bytea;
