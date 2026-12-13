-- The ticket's shared draft carries the files staged with it, as a member's reply draft does
-- (ticket_reply_drafts.attachment_ids), and a version that each save moves on, so a save
-- started from an older version is refused rather than replacing a teammate's.
ALTER TABLE ticket_drafts ADD COLUMN attachment_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE ticket_drafts ADD COLUMN version integer NOT NULL DEFAULT 1;
