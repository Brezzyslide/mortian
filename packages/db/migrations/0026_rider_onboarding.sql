-- Rider onboarding (docs plan, Plan 1): who the rider is, their bike, and documents that expire.
--
-- Documents stay in customer_document, which gains the rider document types, an optional
-- encrypted number, an expiry date and, for photos, where and when they were taken. Plans 2 and 3
-- (loan applications, customer ID) reuse the same columns.

ALTER TABLE customer_document DROP CONSTRAINT customer_document_kind_check;
ALTER TABLE customer_document ADD CONSTRAINT customer_document_kind_check CHECK (kind IN (
  'national_id', 'drivers_licence', 'voters_card', 'passport', 'proof_of_address', 'other',
  -- Own-bike riders: the bike's papers.
  'motorcycle_insurance', 'vehicle_licence', 'roadworthiness',
  -- Own-bike riders: the guided photo check.
  'bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider'));

ALTER TABLE customer_document
  -- The document's own number (licence, policy), sealed with the field key; staff see the last 4.
  ADD COLUMN number_enc    text,
  ADD COLUMN number_last4  text CHECK (number_last4 IS NULL OR length(number_last4) BETWEEN 1 AND 4),
  ADD COLUMN expires_on    date,
  -- Photos: taken in the app's camera step, with when and where the phone says it was taken.
  ADD COLUMN captured_at   timestamptz,
  ADD COLUMN capture_lat   double precision CHECK (capture_lat IS NULL OR capture_lat BETWEEN -90 AND 90),
  ADD COLUMN capture_lng   double precision CHECK (capture_lng IS NULL OR capture_lng BETWEEN -180 AND 180),
  ADD CONSTRAINT customer_document_number_check CHECK ((number_enc IS NULL) = (number_last4 IS NULL)),
  ADD CONSTRAINT customer_document_capture_check CHECK (
    (captured_at IS NULL AND capture_lat IS NULL AND capture_lng IS NULL)
    OR (captured_at IS NOT NULL AND capture_lat IS NOT NULL AND capture_lng IS NOT NULL)),
  -- Bike photos are only ever taken in the camera step.
  ADD CONSTRAINT customer_document_photo_check CHECK (
    kind NOT IN ('bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider') OR captured_at IS NOT NULL);

-- What was reviewed cannot change afterwards: the new columns join the immutable set.
CREATE OR REPLACE FUNCTION customer_document_review_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'submitted' THEN
    RAISE EXCEPTION 'document already reviewed' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.person_id IS DISTINCT FROM OLD.person_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
     OR NEW.content_type IS DISTINCT FROM OLD.content_type OR NEW.uploaded_at IS DISTINCT FROM OLD.uploaded_at
     OR NEW.number_enc IS DISTINCT FROM OLD.number_enc OR NEW.expires_on IS DISTINCT FROM OLD.expires_on
     OR NEW.captured_at IS DISTINCT FROM OLD.captured_at OR NEW.capture_lat IS DISTINCT FROM OLD.capture_lat
     OR NEW.capture_lng IS DISTINCT FROM OLD.capture_lng THEN
    RAISE EXCEPTION 'document content is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END
$$;

-- About the rider. Typed in by the rider (no contacts access); one row, updated in place.
CREATE TABLE rider_profile (
  person_id              uuid PRIMARY KEY REFERENCES rider (person_id),
  address_line           text NOT NULL CHECK (length(btrim(address_line)) BETWEEN 3 AND 200),
  area                   text NOT NULL CHECK (length(btrim(area)) BETWEEN 2 AND 100),
  landmark               text NOT NULL CHECK (length(btrim(landmark)) BETWEEN 2 AND 200),
  lga                    text NOT NULL CHECK (length(btrim(lga)) BETWEEN 2 AND 100),
  state                  text NOT NULL CHECK (length(btrim(state)) BETWEEN 2 AND 60),
  years_riding           int  NOT NULL CHECK (years_riding BETWEEN 0 AND 60),
  dispatch_before        boolean NOT NULL,
  dispatch_with          text CHECK (dispatch_with IS NULL OR length(btrim(dispatch_with)) BETWEEN 2 AND 120),
  android_phone          boolean NOT NULL,
  guarantor_name         text NOT NULL CHECK (length(btrim(guarantor_name)) BETWEEN 3 AND 120),
  guarantor_phone        text NOT NULL CHECK (guarantor_phone ~ '^\+234[0-9]{10}$'),
  guarantor_relationship text NOT NULL CHECK (length(btrim(guarantor_relationship)) BETWEEN 2 AND 60),
  guarantor_address      text NOT NULL CHECK (length(btrim(guarantor_address)) BETWEEN 3 AND 200),
  emergency_name         text NOT NULL CHECK (length(btrim(emergency_name)) BETWEEN 3 AND 120),
  emergency_phone        text NOT NULL CHECK (emergency_phone ~ '^\+234[0-9]{10}$'),
  emergency_relationship text NOT NULL CHECK (length(btrim(emergency_relationship)) BETWEEN 2 AND 60),
  -- Agreements: which wording, and when it was accepted.
  terms_version          text NOT NULL,
  terms_accepted_at      timestamptz NOT NULL,
  location_consent_version text NOT NULL,
  location_consent_at    timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL,
  CHECK (dispatch_before OR dispatch_with IS NULL),
  -- A guarantor or emergency contact is someone else.
  CHECK (guarantor_phone <> emergency_phone OR guarantor_name <> emergency_name)
);

-- An own-bike rider's bike. A new bike retires the old row; history is kept.
CREATE TABLE rider_vehicle (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id   uuid NOT NULL REFERENCES rider (person_id),
  plate       text NOT NULL CHECK (plate ~ '^[A-Z0-9-]{5,12}$'),
  make        text NOT NULL CHECK (length(btrim(make)) BETWEEN 2 AND 40),
  model       text NOT NULL CHECK (length(btrim(model)) BETWEEN 1 AND 40),
  year        int  NOT NULL CHECK (year BETWEEN 1980 AND 2100),
  colour      text NOT NULL CHECK (length(btrim(colour)) BETWEEN 3 AND 30),
  has_box     boolean NOT NULL,
  created_at  timestamptz NOT NULL,
  retired_at  timestamptz,
  CHECK (retired_at IS NULL OR retired_at >= created_at)
);
CREATE UNIQUE INDEX rider_vehicle_one_current ON rider_vehicle (person_id) WHERE retired_at IS NULL;
-- One bike, one rider at a time.
CREATE UNIQUE INDEX rider_vehicle_plate_current ON rider_vehicle (plate) WHERE retired_at IS NULL;

ALTER TABLE rider
  -- Set when the nightly check suspends a rider; cleared when they are active again.
  ADD COLUMN auto_suspended_for text,
  -- Riders approved before these checks existed keep riding until this date.
  ADD COLUMN onboarding_grace_until timestamptz,
  ADD CONSTRAINT rider_auto_suspended_check CHECK (auto_suspended_for IS NULL OR status = 'suspended');

-- Every rider already active keeps working for 14 days while they complete the new steps.
UPDATE rider SET onboarding_grace_until = now() + interval '14 days' WHERE status = 'active';

-- Reminders sent before a document expires, so each is sent once.
CREATE TABLE document_expiry_reminder (
  document_id uuid NOT NULL REFERENCES customer_document (id),
  days_before int  NOT NULL CHECK (days_before IN (30, 7, 1)),
  sent_at     timestamptz NOT NULL,
  PRIMARY KEY (document_id, days_before)
);
