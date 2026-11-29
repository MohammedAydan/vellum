-- Operator invitations: the first account claims the owner, every other operator joins by an
-- invitation bound to one email and one role. Only the SHA-256 of the secret is stored.
CREATE TABLE IF NOT EXISTS admin_invitations (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'support_readonly')),
  token_hash TEXT NOT NULL,
  invited_by UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_invitations_email ON admin_invitations (lower(email));
