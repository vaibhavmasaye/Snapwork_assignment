-- ====================================================================================================
-- Least-privilege roles: orders_app can touch only the sender schema, receiver_app only the receiver schema.
-- Neither can DELETE orders/outbox rows or change table structure.
-- ====================================================================================================
-- Least-privilege roles, one per service. Created NOLOGIN; each environment enables login separately
-- (on Neon: `neon roles reset-password`, then ALTER ROLE ... LOGIN). See scripts/enable-role-login.sh.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orders_app') THEN
    CREATE ROLE orders_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'receiver_app') THEN
    CREATE ROLE receiver_app NOLOGIN;
  END IF;
END $$;

-- Lets the migration owner SET ROLE to verify the grants in tests.
GRANT orders_app, receiver_app TO CURRENT_USER;

REVOKE ALL ON SCHEMA sender, receiver FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO orders_app, receiver_app;
GRANT SELECT ON public.schema_migrations TO orders_app, receiver_app;

-- Orders API and dispatcher (sender side). Users are provisioned by the owner, so the app only reads them.
GRANT USAGE ON SCHEMA sender TO orders_app;
GRANT SELECT ON sender.users TO orders_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sender.sessions, sender.login_attempts TO orders_app;
GRANT SELECT, INSERT ON sender.orders, sender.order_requests TO orders_app;
GRANT SELECT, INSERT, UPDATE ON sender.outbox TO orders_app;

-- Receiver. Append-only from the app's point of view.
GRANT USAGE ON SCHEMA receiver TO receiver_app;
GRANT SELECT, INSERT ON receiver.inbox, receiver.notifications TO receiver_app;
