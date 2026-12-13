-- A new reply on the mailbox's tickets starts as Reply all (contracts/api.md "Mailboxes").
ALTER TABLE mailboxes ADD COLUMN reply_all boolean NOT NULL DEFAULT false;
