-- ====================================================================================================
-- Orders, idempotency receipts (order_requests) and the transactional outbox queue.
-- CHECK constraints make illegal states impossible (e.g. 'leased' without a lease token, 'failed' without a reason),
-- and a trigger makes the stored event payload immutable once written.
-- ====================================================================================================
CREATE TABLE sender.orders (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES sender.users (id),
  sku        text NOT NULL CHECK (sku ~ '^[A-Za-z0-9_-]{1,64}$'),
  quantity   integer NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL
);
CREATE INDEX orders_user_id_idx ON sender.orders (user_id);

-- Idempotency receipts: scoped to (user, key). Stores the normalized request and the original response.
CREATE TABLE sender.order_requests (
  user_id            uuid NOT NULL REFERENCES sender.users (id),
  idempotency_key    text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{1,128}$'),
  request_normalized jsonb NOT NULL,
  response_status    integer NOT NULL,
  response_body      jsonb NOT NULL,
  order_id           uuid NOT NULL UNIQUE REFERENCES sender.orders (id),
  created_at         timestamptz NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);

-- Transactional outbox. payload holds the exact event bytes, written once and never changed.
CREATE TABLE sender.outbox (
  event_id         uuid PRIMARY KEY,
  order_id         uuid NOT NULL UNIQUE REFERENCES sender.orders (id),
  event_type       text NOT NULL,
  payload          text NOT NULL,
  status           text NOT NULL CHECK (status IN ('pending', 'leased', 'delivered', 'failed')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  next_attempt_at  timestamptz NOT NULL,
  lease_token      uuid,
  lease_expires_at timestamptz,
  failure_category text CHECK (failure_category IN ('retries_exhausted', 'permanent_rejection', 'redirect_rejected', 'lease_expired_final')),
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  CHECK ((status = 'leased') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_category IS NOT NULL))
);

-- Payload bytes are immutable once written.
CREATE FUNCTION sender.outbox_payload_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payload IS DISTINCT FROM OLD.payload OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.event_type IS DISTINCT FROM OLD.event_type THEN
    RAISE EXCEPTION 'outbox event content is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_payload_immutable BEFORE UPDATE ON sender.outbox
  FOR EACH ROW EXECUTE FUNCTION sender.outbox_payload_immutable();

CREATE INDEX outbox_due_idx ON sender.outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX outbox_lease_idx ON sender.outbox (lease_expires_at) WHERE status = 'leased';
