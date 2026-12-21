-- ====================================================================================================
-- Receiver side: inbox (one row per unique producer+event, for dedupe) and notifications (the business effect).
-- ====================================================================================================
-- Receiver-owned. One inbox receipt per (producer, event); one notification per receipt.
CREATE TABLE receiver.inbox (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  producer_id    text NOT NULL CHECK (producer_id ~ '^[a-z0-9-]{1,64}$'),
  event_id       uuid NOT NULL,
  content_digest bytea NOT NULL CHECK (length(content_digest) = 32),
  received_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (producer_id, event_id)
);

CREATE TABLE receiver.notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inbox_id   uuid NOT NULL UNIQUE REFERENCES receiver.inbox (id),
  order_id   uuid NOT NULL,
  sku        text NOT NULL,
  quantity   integer NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now()
);
