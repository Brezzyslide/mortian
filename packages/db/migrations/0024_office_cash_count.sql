-- Counting the office cash. Finance records what is physically there against what the books say
-- (dsp:cash:office at the moment of the count). A match is closed at once. A difference needs a
-- reason and a manager other than the counter: approving posts it (shortage: Dr
-- dsp:expense:cash_shortage / Cr dsp:cash:office; overage: Dr dsp:cash:office / Cr
-- dsp:income:cash_overage); rejecting posts nothing and asks for a recount. One open count at a time.
CREATE SEQUENCE office_cash_count_ref_seq;
CREATE TABLE office_cash_count (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference      text NOT NULL UNIQUE DEFAULT ('OC-' || lpad(nextval('office_cash_count_ref_seq')::text, 6, '0')),
  counted_kobo   bigint NOT NULL CHECK (counted_kobo >= 0),
  book_kobo      bigint NOT NULL,
  reason         text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 5 AND 500),
  status         text NOT NULL CHECK (status IN ('matched', 'pending', 'approved', 'rejected')),
  counted_by     uuid NOT NULL REFERENCES person (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid REFERENCES person (id),
  decided_at     timestamptz,
  decision_note  text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  entry_id       uuid,
  CHECK ((status = 'matched') = (counted_kobo = book_kobo)),
  CHECK (counted_kobo = book_kobo OR reason IS NOT NULL),
  CHECK ((status IN ('approved', 'rejected')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK ((status = 'approved') = (entry_id IS NOT NULL)),
  CHECK (decided_by IS NULL OR decided_by <> counted_by)
);
CREATE UNIQUE INDEX office_cash_count_one_open ON office_cash_count ((true)) WHERE status = 'pending';

-- Only a pending count may change, once, to approved or rejected.
CREATE FUNCTION office_cash_count_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'office cash count % cannot be deleted', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'pending' OR NEW.status NOT IN ('approved', 'rejected')
     OR NEW.counted_kobo <> OLD.counted_kobo OR NEW.book_kobo <> OLD.book_kobo OR NEW.counted_by <> OLD.counted_by
     OR NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'office cash count % is final', OLD.reference USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER office_cash_count_final BEFORE UPDATE OR DELETE ON office_cash_count FOR EACH ROW EXECUTE FUNCTION office_cash_count_final();
