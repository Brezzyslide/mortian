-- Banking the cash riders hand in at the office (dsp:cash:office). Finance records each bank
-- deposit against its deposit slip: Dr dsp:bank:office_deposits / Cr dsp:cash:office, never more
-- than the cash held. A manager other than the recorder then confirms it against the bank
-- statement; until then it is listed as unconfirmed. Dispatch book only.
CREATE SEQUENCE office_cash_deposit_ref_seq;
CREATE TABLE office_cash_deposit (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference      text NOT NULL UNIQUE DEFAULT ('OD-' || lpad(nextval('office_cash_deposit_ref_seq')::text, 6, '0')),
  amount_kobo    bigint NOT NULL CHECK (amount_kobo > 0),
  deposit_slip   text NOT NULL UNIQUE CHECK (deposit_slip ~ '^[A-Za-z0-9/_-]{3,40}$'),
  bank_name      text NOT NULL CHECK (length(bank_name) BETWEEN 2 AND 80),
  banked_on      date NOT NULL,
  recorded_by    uuid NOT NULL REFERENCES person (id),
  entry_id       uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  confirmed_by   uuid REFERENCES person (id),
  confirmed_at   timestamptz,
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK (confirmed_by IS NULL OR confirmed_by <> recorded_by)
);
CREATE INDEX office_cash_deposit_unconfirmed ON office_cash_deposit (created_at) WHERE confirmed_at IS NULL;

-- Only confirmation may change a deposit, once.
CREATE FUNCTION office_cash_deposit_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'office cash deposit % cannot be deleted', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  IF OLD.confirmed_at IS NOT NULL
     OR NEW.amount_kobo <> OLD.amount_kobo OR NEW.deposit_slip <> OLD.deposit_slip OR NEW.bank_name <> OLD.bank_name
     OR NEW.banked_on <> OLD.banked_on OR NEW.recorded_by <> OLD.recorded_by OR NEW.entry_id <> OLD.entry_id THEN
    RAISE EXCEPTION 'office cash deposit % is fixed', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER office_cash_deposit_fixed BEFORE UPDATE OR DELETE ON office_cash_deposit FOR EACH ROW EXECUTE FUNCTION office_cash_deposit_fixed();
