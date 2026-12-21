-- ====================================================================================================
-- Schemas `sender` (orders side) and `receiver` (webhook side). Users, sessions (only the token digest
-- is stored) and login rate-limit counters.
-- ====================================================================================================
-- Sender (Orders API) and receiver data live in separate schemas. No service reads the other's schema.
CREATE SCHEMA IF NOT EXISTS sender;
CREATE SCHEMA IF NOT EXISTS receiver;

CREATE TABLE sender.users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Only a SHA-256 digest of the session token is stored, never the token itself.
CREATE TABLE sender.sessions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES sender.users (id) ON DELETE CASCADE,
  token_digest        bytea NOT NULL UNIQUE CHECK (length(token_digest) = 32),
  created_at          timestamptz NOT NULL,
  last_activity_at    timestamptz NOT NULL,
  idle_expires_at     timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  CHECK (idle_expires_at <= absolute_expires_at)
);
CREATE INDEX sessions_user_id_idx ON sender.sessions (user_id);

-- Fixed-window login attempt counters, shared by every API instance (no in-memory limits).
CREATE TABLE sender.login_attempts (
  bucket       text NOT NULL,
  window_start timestamptz NOT NULL,
  attempts     integer NOT NULL CHECK (attempts > 0),
  PRIMARY KEY (bucket, window_start)
);
