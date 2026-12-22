-- Defense in depth: reject malformed persisted DTOs even if Express/Zod is bypassed.
ALTER TABLE sender.orders ADD CONSTRAINT orders_id_owner_unique UNIQUE (id, user_id);
ALTER TABLE sender.order_requests
  ADD CONSTRAINT request_order_owner_fk FOREIGN KEY (order_id, user_id) REFERENCES sender.orders(id, user_id),
  ADD CONSTRAINT request_dto_valid CHECK (COALESCE(
    jsonb_typeof(request_normalized) = 'object'
    AND jsonb_typeof(request_normalized->'sku') = 'string'
    AND (request_normalized->>'sku') ~ '^[A-Za-z0-9_-]{1,64}$'
    AND jsonb_typeof(request_normalized->'quantity') = 'number'
    AND (request_normalized->>'quantity') ~ '^(100|[1-9][0-9]?)$'
    AND (request_normalized - 'sku' - 'quantity') = '{}'::jsonb, false)),
  ADD CONSTRAINT response_dto_valid CHECK (COALESCE(
    response_status = 201
    AND jsonb_typeof(response_body->'createdAt') = 'string'
    AND (response_body->>'createdAt')::timestamptz = created_at
    AND response_body = jsonb_build_object('id', order_id::text, 'sku', request_normalized->'sku',
      'quantity', request_normalized->'quantity', 'createdAt', response_body->'createdAt', 'deliveryStatus', 'pending'), false));

ALTER TABLE sender.outbox ADD CONSTRAINT outbox_v1_dto_valid CHECK (COALESCE(
  event_type = 'order.created'
  AND octet_length(payload) <= 16384
  AND jsonb_typeof(payload::jsonb) = 'object'
  AND (payload::jsonb - 'eventId' - 'type' - 'version' - 'occurredAt' - 'data') = '{}'::jsonb
  AND payload::jsonb->'eventId' = to_jsonb(event_id::text)
  AND payload::jsonb->'type' = to_jsonb(event_type)
  AND payload::jsonb->'version' = '1'::jsonb
  AND jsonb_typeof(payload::jsonb->'occurredAt') = 'string'
  AND (payload::jsonb->>'occurredAt')::timestamptz = created_at
  AND jsonb_typeof(payload::jsonb->'data') = 'object'
  AND ((payload::jsonb->'data') - 'orderId' - 'sku' - 'quantity') = '{}'::jsonb
  AND payload::jsonb #> '{data,orderId}' = to_jsonb(order_id::text)
  AND jsonb_typeof(payload::jsonb #> '{data,sku}') = 'string'
  AND (payload::jsonb #>> '{data,sku}') ~ '^[A-Za-z0-9_-]{1,64}$'
  AND jsonb_typeof(payload::jsonb #> '{data,quantity}') = 'number'
  AND (payload::jsonb #>> '{data,quantity}') ~ '^(100|[1-9][0-9]?)$', false));

ALTER TABLE receiver.notifications ADD CONSTRAINT notification_sku_valid CHECK (sku ~ '^[A-Za-z0-9_-]{1,64}$');

-- Caller privileges only, no SECURITY DEFINER escalation.
CREATE FUNCTION sender.check_request_order_dto() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sender.orders o WHERE o.id = NEW.order_id AND o.user_id = NEW.user_id
    AND o.sku = (NEW.request_normalized->>'sku') AND o.quantity = (NEW.request_normalized->>'quantity')::integer
    AND o.created_at = NEW.created_at) THEN
    RAISE EXCEPTION 'request DTO does not match order' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER request_order_dto BEFORE INSERT OR UPDATE ON sender.order_requests
  FOR EACH ROW EXECUTE FUNCTION sender.check_request_order_dto();

CREATE FUNCTION sender.check_outbox_order_dto() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sender.orders o WHERE o.id = NEW.order_id
    AND o.sku = (NEW.payload::jsonb #>> '{data,sku}') AND o.quantity = (NEW.payload::jsonb #>> '{data,quantity}')::integer
    AND o.created_at = NEW.created_at) THEN
    RAISE EXCEPTION 'outbox DTO does not match order' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_order_dto BEFORE INSERT ON sender.outbox
  FOR EACH ROW EXECUTE FUNCTION sender.check_outbox_order_dto();

-- Refuse inconsistent existing data rather than rewriting business records.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM sender.order_requests r JOIN sender.orders o ON o.id=r.order_id
    WHERE o.sku <> (r.request_normalized->>'sku') OR o.quantity <> (r.request_normalized->>'quantity')::integer OR o.created_at <> r.created_at)
    OR EXISTS (SELECT 1 FROM sender.outbox b JOIN sender.orders o ON o.id=b.order_id
    WHERE o.sku <> (b.payload::jsonb #>> '{data,sku}') OR o.quantity <> (b.payload::jsonb #>> '{data,quantity}')::integer OR o.created_at <> b.created_at)
  THEN RAISE EXCEPTION 'existing DTO data does not match orders'; END IF;
END $$;
