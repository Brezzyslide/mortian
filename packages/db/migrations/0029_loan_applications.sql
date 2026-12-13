-- Loan applications (onboarding plan, Plan 2): the applicant gives everything staff need to decide
-- in the app. Answers are validated in packages/finance/src/applications.ts.

-- What every applicant gives, asked once and reused. Each change is a new version; an application
-- keeps the version it was submitted with, so a contract shows the answers it was approved on.
CREATE TABLE applicant_profile (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id   uuid NOT NULL REFERENCES person (id),
  version     integer NOT NULL CHECK (version >= 1),
  answers     jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (person_id, version)
);

CREATE FUNCTION applicant_profile_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'applicant profile versions are immutable' USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER applicant_profile_immutable BEFORE UPDATE OR DELETE ON applicant_profile
  FOR EACH ROW EXECUTE FUNCTION applicant_profile_immutable();

-- One per loan account: the profile version, the product's own details and the declarations.
CREATE TABLE loan_application (
  finance_account_id  uuid PRIMARY KEY REFERENCES finance_account (id),
  person_id           uuid NOT NULL REFERENCES person (id),
  profile_id          uuid NOT NULL REFERENCES applicant_profile (id),
  details             jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
  -- Bumped whenever the applicant changes that part, so a review of an earlier version stops counting.
  details_revision    integer NOT NULL DEFAULT 1,
  guarantors_revision integer NOT NULL DEFAULT 1,
  declarations        jsonb NOT NULL CHECK (jsonb_typeof(declarations) = 'object'),
  submitted_at        timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  -- Set at approval, in the same transaction. Nothing changes after that.
  frozen_at           timestamptz
);
CREATE INDEX loan_application_person ON loan_application (person_id);

CREATE FUNCTION loan_application_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.frozen_at IS NOT NULL THEN
    RAISE EXCEPTION 'application % was approved and cannot change', OLD.finance_account_id USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER loan_application_frozen BEFORE UPDATE OR DELETE ON loan_application
  FOR EACH ROW EXECUTE FUNCTION loan_application_frozen();

-- Staff decisions per part. Append-only; the latest row for the part's current version counts.
CREATE TABLE loan_application_review (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Order of decisions, independent of clocks (two in the same instant still have an order).
  seq                 bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  finance_account_id  uuid NOT NULL REFERENCES loan_application (finance_account_id),
  item                text NOT NULL CHECK (item IN ('profile', 'details', 'guarantors')),
  -- What was reviewed: the profile id, or the details / guarantors revision.
  subject             text NOT NULL,
  decision            text NOT NULL CHECK (decision IN ('accepted', 'rejected')),
  note                text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 5 AND 500),
  reviewed_by         uuid NOT NULL REFERENCES person (id),
  reviewed_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (decision = 'accepted' OR note IS NOT NULL)
);
CREATE INDEX loan_application_review_item ON loan_application_review (finance_account_id, item, seq DESC);
CREATE TRIGGER loan_application_review_immutable BEFORE UPDATE OR DELETE ON loan_application_review
  FOR EACH ROW EXECUTE FUNCTION applicant_profile_immutable();

-- Guarantors are now entered by the applicant (staff can still add and remove). The address is new.
ALTER TABLE guarantor ADD COLUMN address text CHECK (address IS NULL OR length(btrim(address)) BETWEEN 3 AND 200);

-- Product documents belong to one application, not to the person.
ALTER TABLE customer_document ADD COLUMN finance_account_id uuid REFERENCES finance_account (id);
ALTER TABLE customer_document DROP CONSTRAINT customer_document_kind_check;
ALTER TABLE customer_document ADD CONSTRAINT customer_document_kind_check CHECK (kind IN (
  'national_id', 'drivers_licence', 'voters_card', 'passport', 'proof_of_address', 'other',
  'id_back', 'id_selfie',
  'motorcycle_insurance', 'vehicle_licence', 'roadworthiness',
  'bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider',
  'purchase_quote', 'school_invoice', 'cac_certificate'));
ALTER TABLE customer_document ADD CONSTRAINT customer_document_application_check CHECK (
  (kind IN ('purchase_quote', 'school_invoice', 'cac_certificate')) = (finance_account_id IS NOT NULL));

-- One pending upload per type per customer becomes per type per customer per application.
DROP INDEX customer_document_one_pending_per_kind;
CREATE UNIQUE INDEX customer_document_one_pending_per_kind
  ON customer_document (person_id, kind, COALESCE(finance_account_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status = 'submitted' AND kind <> 'other';

-- The school's bank account is entered by the customer and recorded by staff. Money goes to it
-- only after a member of staff has confirmed it with the school, saying how. Re-recording the
-- details clears the confirmation.
ALTER TABLE school_fee_payee
  ADD COLUMN confirmed_by  uuid REFERENCES person (id),
  ADD COLUMN confirmed_at  timestamptz,
  ADD COLUMN confirmed_how text CHECK (confirmed_how IS NULL OR length(btrim(confirmed_how)) BETWEEN 10 AND 300),
  ADD CONSTRAINT school_fee_payee_confirmed CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL) AND (confirmed_by IS NULL) = (confirmed_how IS NULL)),
  -- NOT VALID: schools paid before this change were not confirmed this way; every new payment must be.
  ADD CONSTRAINT school_fee_payee_paid_confirmed CHECK (paid_at IS NULL OR confirmed_at IS NOT NULL) NOT VALID;
