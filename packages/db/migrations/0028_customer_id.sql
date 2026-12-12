-- Customer ID check (onboarding plan, Plan 3): every borrower proves the ID is theirs, current, and
-- carries the same name as their profile and bank account.
--
-- New document types: the back of an ID card, and a photo of the person holding their ID (taken
-- in the app's camera step). "other" stays readable for old uploads; new uploads must name a type.
ALTER TABLE customer_document DROP CONSTRAINT customer_document_kind_check;
ALTER TABLE customer_document ADD CONSTRAINT customer_document_kind_check CHECK (kind IN (
  'national_id', 'drivers_licence', 'voters_card', 'passport', 'proof_of_address', 'other',
  'id_back', 'id_selfie',
  'motorcycle_insurance', 'vehicle_licence', 'roadworthiness',
  'bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider'));

-- The selfie with the ID is a camera photo, like the bike photos.
ALTER TABLE customer_document DROP CONSTRAINT customer_document_photo_check;
ALTER TABLE customer_document ADD CONSTRAINT customer_document_photo_check CHECK (
  kind NOT IN ('bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider', 'id_selfie') OR captured_at IS NOT NULL);

-- The name exactly as printed on an ID, typed by the customer, compared with their profile and bank.
ALTER TABLE customer_document
  ADD COLUMN name_on_document text CHECK (name_on_document IS NULL OR length(btrim(name_on_document)) BETWEEN 3 AND 120);

-- The review-once trigger also freezes the printed name.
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
     OR NEW.capture_lng IS DISTINCT FROM OLD.capture_lng OR NEW.name_on_document IS DISTINCT FROM OLD.name_on_document THEN
    RAISE EXCEPTION 'document content is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END
$$;

-- Accepting an ID whose name does not match the customer needs a manager and a reason; kept here
-- with the decision so it can be shown and audited.
ALTER TABLE customer_document ADD COLUMN name_override_reason text
  CHECK (name_override_reason IS NULL OR length(btrim(name_override_reason)) >= 10);

-- Is this person's ID out of date? True when their most recent accepted ID has expired. Read by
-- lending (no new applications) and payouts (no new bank account) so both use one rule.
CREATE FUNCTION person_id_expired(p_person uuid, p_today date) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT d.expires_on < p_today
      FROM customer_document d
     WHERE d.person_id = p_person AND d.status = 'accepted'
       AND d.kind IN ('national_id', 'drivers_licence', 'voters_card', 'passport')
     ORDER BY d.reviewed_at DESC
     LIMIT 1), false)
$$;
