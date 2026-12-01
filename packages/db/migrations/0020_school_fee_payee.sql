-- School fees: the school the money goes to, for which pupil and term. The fee itself is the
-- approved price on the account's term snapshot. Recorded by an underwriter before the agreement
-- is issued (the agreement names the school and account); fixed once an agreement exists.
-- At handover the fee becomes a debt to the school (fin:payable:school:<ref>); finance records
-- the bank transfer that pays it. The person who recorded the school's bank details may not
-- record the payment.
CREATE TABLE school_fee_payee (
  finance_account_id  uuid PRIMARY KEY REFERENCES finance_account (id),
  school_name         text NOT NULL CHECK (length(school_name) BETWEEN 3 AND 120),
  student_name        text NOT NULL CHECK (length(student_name) BETWEEN 3 AND 120),
  term_label          text NOT NULL CHECK (length(term_label) BETWEEN 3 AND 60),
  bank_name           text NOT NULL CHECK (length(bank_name) BETWEEN 2 AND 80),
  account_number      text NOT NULL CHECK (account_number ~ '^\d{10}$'),
  account_name        text NOT NULL CHECK (length(account_name) BETWEEN 3 AND 120),
  recorded_by         uuid NOT NULL REFERENCES person (id),
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  paid_by             uuid REFERENCES person (id),
  transfer_reference  text UNIQUE CHECK (transfer_reference IS NULL OR transfer_reference ~ '^[A-Za-z0-9/_-]{4,60}$'),
  paid_entry_id       uuid,
  CHECK ((paid_at IS NULL) = (paid_by IS NULL) AND (paid_at IS NULL) = (transfer_reference IS NULL) AND (paid_at IS NULL) = (paid_entry_id IS NULL)),
  CHECK (paid_by IS NULL OR paid_by <> recorded_by)
);

-- Paid is final.
CREATE FUNCTION school_fee_payee_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.paid_at IS NOT NULL THEN
    RAISE EXCEPTION 'school fee payment for % is final', OLD.finance_account_id USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER school_fee_payee_final BEFORE UPDATE OR DELETE ON school_fee_payee FOR EACH ROW EXECUTE FUNCTION school_fee_payee_final();
