-- A rider paying back commission they owe from cash deliveries (they kept the whole fare).
-- Two ways: a payment link (paid through the checkout provider, confirmed by its webhook), or
-- cash handed in at the office and recorded by finance against a receipt number.
-- Dispatch book only: it never touches a loan.
CREATE SEQUENCE rider_settlement_ref_seq;
CREATE TABLE rider_settlement (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference          text NOT NULL UNIQUE DEFAULT ('RS-' || lpad(nextval('rider_settlement_ref_seq')::text, 6, '0')),
  person_id          uuid NOT NULL REFERENCES rider (person_id),
  method             text NOT NULL CHECK (method IN ('link', 'office_cash')),
  amount_kobo        bigint NOT NULL CHECK (amount_kobo > 0),
  status             text NOT NULL CHECK (status IN ('awaiting_payment', 'paid', 'cancelled')),
  payment_reference  text UNIQUE,
  receipt_number     text UNIQUE CHECK (receipt_number IS NULL OR receipt_number ~ '^[A-Za-z0-9/_-]{3,40}$'),
  created_by         uuid NOT NULL REFERENCES person (id),
  paid_entry_id      uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  paid_at            timestamptz,
  cancelled_at       timestamptz,
  CHECK ((method = 'office_cash') = (receipt_number IS NOT NULL)),
  CHECK (method = 'link' OR status = 'paid'),
  CHECK ((status = 'paid') = (paid_entry_id IS NOT NULL AND paid_at IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE INDEX rider_settlement_person_idx ON rider_settlement (person_id, created_at DESC);
-- One open payment link per rider at a time.
CREATE UNIQUE INDEX rider_settlement_one_open_link ON rider_settlement (person_id) WHERE status = 'awaiting_payment';

-- Paid or cancelled is final.
CREATE FUNCTION rider_settlement_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('paid', 'cancelled') THEN
    RAISE EXCEPTION 'rider settlement % is final', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  IF NEW.amount_kobo <> OLD.amount_kobo OR NEW.person_id <> OLD.person_id OR NEW.method <> OLD.method THEN
    RAISE EXCEPTION 'rider settlement % amount, rider and method are fixed', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rider_settlement_final BEFORE UPDATE ON rider_settlement FOR EACH ROW EXECUTE FUNCTION rider_settlement_final();
CREATE TRIGGER rider_settlement_no_delete BEFORE DELETE ON rider_settlement FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
