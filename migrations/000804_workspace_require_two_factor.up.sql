-- An owner can require two-factor authentication for the workspace's members: while it is
-- on, a member's own sign-in reaches the workspace's routes only once their account has TOTP
-- or a passkey (contracts/api.md "Workspace security").
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS require_two_factor boolean NOT NULL DEFAULT false;
