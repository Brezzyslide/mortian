-- Refunding a paid delivery cancelled before pickup, through the checkout provider, to the
-- customer's original payment method.
--
--   pending     owed, not yet asked for (the provider was down, or it was just cancelled)
--   requesting  claimed by one request; the provider call is in flight. If it stays here the
--               outcome is unknown: someone must check with the provider before retrying,
--               because providers do not dedupe refunds and a retry could pay twice.
--   processing  the provider accepted it; waiting for its webhook
--   processed   money returned (the ledger moves now): final
--   failed      the provider could not refund; finance retries or handles it
CREATE SEQUENCE dispatch_refund_ref_seq;
CREATE TABLE dispatch_refund (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference           text NOT NULL UNIQUE DEFAULT ('RF-' || lpad(nextval('dispatch_refund_ref_seq')::text, 6, '0')),
  job_id              uuid NOT NULL UNIQUE REFERENCES dispatch_job (id),
  amount_kobo         bigint NOT NULL CHECK (amount_kobo > 0),
  status              text NOT NULL CHECK (status IN ('pending', 'requesting', 'processing', 'processed', 'failed')),
  attempts            int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  provider_refund_id  text UNIQUE,
  last_error          text,
  processed_entry_id  uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  CHECK ((status = 'processed') = (processed_entry_id IS NOT NULL AND processed_at IS NOT NULL)),
  CHECK (status NOT IN ('processing', 'processed') OR provider_refund_id IS NOT NULL)
);
CREATE INDEX dispatch_refund_open_idx ON dispatch_refund (status) WHERE status <> 'processed';

CREATE FUNCTION dispatch_refund_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.amount_kobo <> OLD.amount_kobo OR NEW.job_id <> OLD.job_id OR NEW.reference <> OLD.reference THEN
    RAISE EXCEPTION 'refund % amount and job are fixed', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending'    AND NEW.status = 'requesting')
    OR (OLD.status = 'requesting' AND NEW.status IN ('processing', 'pending'))
    OR (OLD.status = 'processing' AND NEW.status IN ('processed', 'failed'))
    OR (OLD.status = 'failed'     AND NEW.status = 'requesting')
  ) THEN
    RAISE EXCEPTION 'refund % cannot go from % to %', OLD.reference, OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'processed' THEN
    RAISE EXCEPTION 'refund % is final', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dispatch_refund_transition BEFORE UPDATE ON dispatch_refund FOR EACH ROW EXECUTE FUNCTION dispatch_refund_transition();
CREATE TRIGGER dispatch_refund_no_delete BEFORE DELETE ON dispatch_refund FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
